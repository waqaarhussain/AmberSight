import {createArchiveBrowser} from './archive.js';
import {HOUR, clock, groupRecordingHours, clipAt} from './recording-hours.js';
import {createLiveGrid} from './live-grid.js';
import{NvrClient,RelayNvrClient,addressURL}from'./nvr.js';
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];let client=null,generation=0,player=null,channels=[],recordingRequest=null,liveTimeout=null,zoom=1,pan={x:0,y:0};const diagnostics=[];
const archive = createArchiveBrowser($('#cloud'));
let activeTab = 'connect';
let remoteJumpLoading=false, mediaStart=null, mediaBase=0;
let channelRefresh, hourPlayback=null, hourClip=null, pendingTime=null, previewing=false, hourMessage='', playAfterSeek=true;
const liveGrid = createLiveGrid($('#camera-list'), (tiles, camera, state, message) => {
 const states = tiles.map(tile => tile.card.dataset.state);
 const playing = states.filter(value => value === 'playing').length;
 const errors = states.filter(value => value === 'error').length;
 if (state === 'error') note('Channel ' + (camera.channel + 1) + ' · ' + message);
 const summary = playing + ' of ' + states.length + ' cameras live';
 step('stream', playing ? 'pass' : errors === states.length ? 'fail' : 'busy', summary, false);
});
let relayConfig=null,remoteMode=true;
$('#connect-button').disabled=$('#local').disabled=$('#remote').disabled=true;
const today=new Date();$('#date').value=[today.getFullYear(),String(today.getMonth()+1).padStart(2,'0'),String(today.getDate()).padStart(2,'0')].join('-');
function note(s){diagnostics.push(new Date().toISOString().slice(11,19)+' '+s);if(diagnostics.length>50)diagnostics.shift()}
function toast(s){$('#toast').textContent=s;$('#toast').classList.add('show');clearTimeout(window.toastTimer);window.toastTimer=setTimeout(()=>$('#toast').classList.remove('show'),6500)}
function tab(id){if(activeTab!==id){if(activeTab==='cameras')liveGrid.pause();if(activeTab==='recordings')closeRecording();if(activeTab==='cloud')archive.leave();activeTab=id;document.body.classList.toggle('show-live-grid',id==='cameras');$$('.tab').forEach(x=>x.hidden=x.id!==id);if(id==='cameras')liveGrid.resume();if(id==='cloud')void archive.enter();if(id==='cameras'||id==='recordings')void refreshChannels()}$$('[data-tab]').forEach(x=>x.classList.toggle('active',x.dataset.tab===id));document.title='AmberSight · '+({connect:'Connect',cameras:'Live view',recordings:'Recordings',cloud:'Playback Cloud'})[id];window.scrollTo({top:0,behavior:'smooth'})}$$('[data-tab]').forEach(x=>x.onclick=()=>tab(x.dataset.tab));$$('[data-go]').forEach(x=>x.onclick=()=>tab(x.dataset.go));
function step(name,state,text,log=true){const row=$(`[data-step=${name}]`);row.dataset.state=state;row.querySelector('small').textContent=text;row.querySelector('em').textContent=({pass:'✓',fail:'!',busy:'…',waiting:'○'})[state];if(log)note(name+': '+state+' · '+text)}
function result(text,error=false){$('#result').textContent=text;$('#result').classList.toggle('error',error)}
function chooseMode(remote){remoteMode=remote;$('#remote').classList.toggle('chosen',remote);$('#local').classList.toggle('chosen',!remote);$('#scan').hidden=remote;$('#address').readOnly=remote;$('#protocol').disabled=remote;$('#port').readOnly=remote;if(remote&&relayConfig){$('#address').value=relayConfig.host;$('#protocol').value=relayConfig.protocol;$('#port').value=relayConfig.port;}else if(!remote){$('#address').value='192.168.4.80';$('#protocol').value='http';$('#port').value=1002;}$('#http-note').hidden=true;$('#context-note').textContent=remote?'The hosted relay connects to your NVR through DDNS. Your phone uses this site’s HTTPS connection.':'Direct local mode still depends on browser CORS, network permissions and certificate trust.';}$('#local').onclick=()=>{chooseMode(false);$('#connect-button').disabled=false};$('#remote').onclick=()=>{chooseMode(true);$('#connect-button').disabled=!relayConfig};
$('#protocol').onchange=()=>{$('#port').value=$('#protocol').value==='https'?443:80;$('#http-note').hidden=$('#protocol').value!=='http'};$('#show-password').onclick=()=>{const showing=$('#password').type==='password';$('#password').type=showing?'text':'password';$('#show-password').textContent=showing?'Hide':'Show';$('#show-password').setAttribute('aria-label',showing?'Hide password':'Show password')};$('#scan').onclick=()=>toast('ONVIF discovery needs UDP, which this PWA cannot use. Enter the NVR’s local IP for this test.');$('#about').onclick=()=>toast('Real Reolink connection test. Private hosted relay. Disconnect to clear the saved connection.');
function stopVideo(){
 remoteJumpLoading=false;
 mediaStart=null;
 mediaBase=0;
 clearTimeout(liveTimeout);
 recordingRequest?.abort();
 recordingRequest=null;
 const current=player;
 player=null;
 if(current)current.destroy();
 const video=$('#video');
 video.onplaying=video.onended=video.onerror=video.ontimeupdate=video.onprogress=video.onloadedmetadata=video.ondurationchange=video.onseeked=video.onpause=video.onloadeddata=null;
 video.pause();
 video.removeAttribute('src');
 video.load();
 $('#video-placeholder').hidden=false;
 $('#video-placeholder').textContent='Video stopped.';
}
function clearSession(){generation++;closeRecording();liveGrid.setChannels([], null);if(client){client.close();client=null}channels=[];$('#search-button').disabled=false;$('#record-list').replaceChildren();$('#record-camera').replaceChildren(new Option('Connect NVR first',''));$('#camera-empty').hidden=false;$('#cameras').classList.remove('has-cameras');$('#player-panel').hidden=true;$('#disconnect').hidden=true;$('#restore-connection').hidden=true;$('#side-state').textContent='Not connected';$('#device-description').textContent='Connect your NVR to load its cameras.';$('#password').value='';$('#password').type='password';$('#show-password').textContent='Show';$('#connect-button').disabled=false;$('#overall').textContent='WAITING';$('#record-state').textContent='';$('#video-state').textContent=''}
$('#disconnect').onclick=async()=>{
 const button=$('#disconnect');
 const relay=client?.isRelay?client:(remoteMode&&relayConfig?new RelayNvrClient(relayConfig.origin,'',''):null);
 button.disabled=true;
 try{
  if(relay)await relay.forget();
  clearSession();
  tab('connect');
  ['login','device','channels','stream'].forEach(name=>step(name,'waiting','Not connected'));
  result('Disconnected. Saved connection cleared.');
 }catch(error){
  result(error.message||'Could not clear the saved connection. Try Disconnect again.',true);
 }finally{
  button.disabled=false;
 }
};
$('#login-form').onsubmit=async e=>{e.preventDefault();const user=$('#username').value.trim(),password=$('#password').value;let base;try{base=addressURL($('#address').value,$('#protocol').value,$('#port').value)}catch(err){result(err.message,true);return}connectNvr(remoteMode?new RelayNvrClient(base,user,password):new NvrClient(base,user,password))};

$('#restore-connection').onclick=()=>{if(relayConfig)void connectNvr(new RelayNvrClient(relayConfig.origin,'',''),true)};

async function connectNvr(active,restore=false){
 clearSession();
 const run=generation;
 client=active;
 if(active.isRelay&&relayConfig?.rtmpPort)active.rtmpPort=relayConfig.rtmpPort;
 $('#connect-button').disabled=$('#local').disabled=$('#remote').disabled=true;
 $('#overall').textContent='CONNECTING';
 ['device','channels','stream'].forEach(name=>step(name,'waiting','Waiting for authentication'));
 step('login','busy',restore?'Checking for a saved connection…':'Signing in to the NVR…');
 result(restore?'Checking for a saved connection…':'Contacting your NVR…');
 try{
  const auth=await (restore?active.restore():active.login(active.isRelay));
  if(run!==generation)return;
  if(!auth){
   active.close();
   client=null;
   step('login','waiting','Waiting for your login');
   $('#overall').textContent='WAITING';
   result('No saved NVR connection for this browser. Sign in once to save it.');
   return;
  }
  if(restore&&typeof auth.username==='string')$('#username').value=auth.username;
  $('#disconnect').hidden=false;
  step('login','busy','Checking the NVR session');
  result('Reading the NVR camera list…');
  step('channels','busy','Reading NVR channel status');
  const next=await readChannels(active);
  if(run!==generation)return;
  channels=next;
  step('login','pass',restore?'Saved NVR connection restored':'NVR session confirmed');
  $('#overall').textContent='AUTHENTICATED';
  $('#side-state').textContent='Authenticated';
  step('device','busy','Reading model and firmware');
  try{
   const data=await active.request('GetDevInfo');
   if(run!==generation)return;
   const dev=data.DevInfo||data;
   const model=typeof dev.model==='string'?dev.model:'Reolink device';
   step('device','pass',model);
   $('#device-description').textContent=[model,dev.hardVer,dev.firmVer].filter(value=>typeof value==='string').join(' · ');
  }catch(error){
   if(run!==generation)return;
   step('device','fail',error.message);
  }
  try{
   const ports=await active.request('GetNetPort');
   if(run!==generation)return;
   const port=ports.NetPort?.rtmpPort;
   if(Number.isInteger(port)&&port>0)active.rtmpPort=port;
  }catch{}
  if(run!==generation)return;
  if(!channels.length){step('channels','pass','NVR responded; no online channels reported');result('Authenticated, but the NVR reported no online cameras.');return}step('channels','pass',channels.length+' online camera'+(channels.length===1?'':'s'));renderCameras();$('#overall').textContent='CONNECTED';result('Login and camera detection confirmed.');tab('cameras');
 }catch(err){if(run!==generation)return;$('#restore-connection').hidden=!active.isRelay||err.kind==='saved-login'||(!restore&&!active.token);const message=err.message||'Unexpected connection response.';if(err.kind)note('Connection error type: '+err.kind);if(!active.token){step('login','fail',message);$('#overall').textContent='NOT CONNECTED';$('#side-state').textContent='Connection failed';active.close();client=null;$('#disconnect').hidden=!restore||err.kind==='saved-login';result(message,true)}else{step('login','fail','Could not validate the NVR session');step('channels','fail',message);$('#overall').textContent='NOT CONNECTED';$('#side-state').textContent='Connection failed';result(message,true)}}finally{if(run===generation)$('#connect-button').disabled=$('#local').disabled=$('#remote').disabled=false}}
async function readChannels(active){
 const data=await active.request('GetChannelstatus');
 if(!Array.isArray(data.status))throw Error('NVR did not return a channel list.');
 return data.status.filter(camera=>camera.online===1||camera.online===true)
  .map(camera=>({...camera,channel:Number(camera.channel)}))
  .sort((a,b)=>a.channel-b.channel);
}
async function refreshChannels(){
 const active=client;
 if(!active?.token||channelRefresh===active)return;
 channelRefresh=active;
 try{
  if(active.isRelay&&active.expiresAt-Date.now()<60000&&!(await active.restore()))return;
  if(client!==active)return;
  const next=await readChannels(active);
  if(client!==active)return;
  const changed=next.length!==channels.length||next.some((camera,index)=>camera.channel!==channels[index].channel||camera.name!==channels[index].name);
  if(changed){
   channels=next;
   renderCameras();
  }
 }catch{}finally{
  if(channelRefresh===active)channelRefresh=null;
 }
}
setInterval(()=>{
 if((activeTab==='cameras'||activeTab==='recordings')&&!document.hidden)void refreshChannels();
},45000);
let hiddenAt = document.hidden ? Date.now() : null;
document.addEventListener('visibilitychange',async()=>{
 if(document.hidden){
  hiddenAt=Date.now();
  return;
 }
 const away=hiddenAt===null?0:Date.now()-hiddenAt;
 hiddenAt=null;
 if(activeTab!=='cameras'&&activeTab!=='recordings')return;
 const previousClient=client;
 const previousChannels=channels;
 await refreshChannels();
 if(away>=30000&&!document.hidden&&activeTab==='cameras'&&client===previousClient&&channels===previousChannels&&channels.length){
  liveGrid.resume();
 }
});
function renderCameras(){
 const selector = $('#record-camera');
 const prior=selector.value;
 selector.replaceChildren(...channels.map(cam => new Option(cam.name || 'Camera ' + (cam.channel + 1), cam.channel)));
 if(channels.some(camera=>String(camera.channel)===prior))selector.value=prior;
 $('#camera-empty').hidden = channels.length > 0;
 $('#camera-list').style.setProperty('--camera-rows', Math.max(1, Math.ceil(channels.length / 2)));
 $('#cameras').classList.toggle('has-cameras', channels.length > 0);
 liveGrid.setChannels(channels, client);
 if (activeTab === 'cameras') liveGrid.resume();
}
function closeRecording(){
 stopVideo();
 hourPlayback=hourClip=pendingTime=null;
 previewing=false;
 $('#hour-timeline').hidden=true;
 $('#hour-target').hidden=true;
 $('#video').controls=true;
 ['#hour-play','#hour-audio','#hour-fullscreen'].forEach(id=>$(id).hidden=true);
 $('#recordings').classList.remove('show-recording');
 $('#player-panel').hidden=true;
}
$('#back-recordings').onclick=closeRecording;

const hourSeek=$('#hour-seek');
function timelinePosition(time){
 if(!hourPlayback)return;
 const offset=Math.min(HOUR-1,Math.max(0,Math.floor(time-hourPlayback.hour.start)));
 hourSeek.value=offset;
 const position=clock(hourPlayback.hour.start+offset);

 hourSeek.setAttribute('aria-valuetext',position);
}
function showTarget(time){
 const label=$('#hour-target');
 label.hidden=time===null;
 label.textContent=time===null?'':'Jump to '+clock(time);
}
const hourVideo=$('#video');
$('#hour-play').onclick=()=>{
 if(pendingTime!==null&&remoteJumpLoading){
  closeRecording();
  return;
 }
 if(pendingTime!==null){
  pendingTime=null;
  showTarget(null);
  $('#hour-fullscreen').disabled=false;
  updateHour();
  hourVideo.play().catch(()=>{});
 }else if(hourVideo.paused){
  if(hourVideo.getAttribute('src')||player)hourVideo.play().catch(()=>{});
  else if(hourPlayback)jumpTo(hourPlayback.hour.start+Number(hourSeek.value));
 }else hourVideo.pause();
};
$('#hour-audio').onclick=()=>{
 hourVideo.muted=!hourVideo.muted;
 $('#hour-audio').textContent=hourVideo.muted?'Unmute':'Mute';
};
$('#hour-fullscreen').onclick=()=>{
 if(pendingTime!==null)return;
 if(hourVideo.webkitEnterFullscreen){
  if(hourVideo.readyState)hourVideo.webkitEnterFullscreen();
 }else hourVideo.requestFullscreen?.()?.catch(()=>{});
};
function openHour(cam,stream,hour){
 closeRecording();
 hourPlayback={cam,stream,hour};
 $('#hour-timeline').hidden=false;

 $('#video').controls=false;
 ['#hour-play','#hour-audio','#hour-fullscreen'].forEach(id=>$(id).hidden=false);
 $('#hour-audio').textContent=hourVideo.muted?'Unmute':'Mute';
 playAfterSeek=true;
 $('#hour-fullscreen').disabled=false;
 $('#hour-start').textContent=clock(hour.start).slice(0,5);
 $('#hour-end').textContent=clock(hour.start+HOUR).slice(0,5);
 $('#hour-coverage').replaceChildren(...hour.clips.map(clip=>{
  const segment=document.createElement('span');
  segment.style.left=(clip.from-hour.start)/HOUR*100+'%';
  segment.style.width=(clip.to-clip.from)/HOUR*100+'%';
  return segment;
 }));
 jumpTo(hour.clips[0].from);
}
function jumpTo(time){
 if(!hourPlayback)return;
 showTarget(time);
 const clip=clipAt(hourPlayback.hour,time);
 if(!clip){
  stopVideo();
  hourClip=pendingTime=null;

  $('#video-placeholder').textContent='No recording at '+clock(time);
  $('#video-state').textContent='Choose a marked part of the hour.';
  return;
 }
 if(pendingTime===null&&recordingRequest)playAfterSeek=!$('#video').paused;
 pendingTime=time;
 const video=$('#video');
 const relative=mediaStart===null?NaN:time-mediaStart+mediaBase;
 const canSeekLocally=clip===hourClip&&isAvailable(video,relative);
 const useNvrJump=client?.isRelay&&recordingStamp(clip.file.StartTime)&&time>clip.start&&!canSeekLocally;
 if(clip!==hourClip||!recordingRequest||useNvrJump){
  hourClip=clip;

  void startVideo(hourPlayback.cam,clip.file,hourPlayback.stream,useNvrJump?time:null);
 }else{
  updateHour();
 }
}
function nextHourClip(){
 if(!hourClip||!hourPlayback)return;
 const next=hourPlayback.hour.clips.find(clip=>clip.to>hourClip.to);
 if(next){
  const time=Math.max(hourClip.to,next.from);
  hourClip=null;
  jumpTo(time);
 }else{
  $('#video').pause();
  $('#video-state').textContent='End of recorded footage for this hour.';
 }
}
function isAvailable(video,offset){
 return video.readyState>0&&(offset===0||[video.seekable,video.buffered].some(ranges=>{
  for(let i=0;i<ranges.length;i++){
   if(offset>=ranges.start(i)&&offset<ranges.end(i))return true;
  }
  return false;
 }));
}
function updateHour(){
 if(!hourPlayback||!hourClip||remoteJumpLoading)return;
 const video=$('#video');
 if(pendingTime!==null){
  const offset=pendingTime-(mediaStart??hourClip.start)+mediaBase;
  if(!isAvailable(video,offset)||video.seeking){
   if(video.readyState){

    if(!video.paused)video.pause();
   }
   $('#hour-play').textContent='Cancel jump';
   $('#hour-fullscreen').disabled=true;
   $('#video-state').textContent='Waiting for '+clock(pendingTime)+' to become seekable…';
   return;
  }
  if(Math.abs(video.currentTime-offset)>0.25){
   video.currentTime=offset;
   if(video.seeking)return;
  }
  pendingTime=null;
  showTarget(null);
  $('#hour-fullscreen').disabled=false;
  $('#video-state').textContent=hourMessage;
  if(playAfterSeek&&video.paused)video.play().catch(()=>{});
 }
 $('#hour-play').textContent=video.paused?'Play':'Pause';
 const time=(mediaStart??hourClip.start)+video.currentTime-mediaBase;
 if(!previewing&&!video.seeking&&video.readyState)timelinePosition(time);
 if(time>=hourClip.to&&!video.seeking&&!video.paused)nextHourClip();
}
hourSeek.oninput=()=>{
 if(!hourPlayback)return;
 previewing=true;
 const target=hourPlayback.hour.start+Number(hourSeek.value);
 showTarget(target);
 hourSeek.setAttribute('aria-valuetext',clock(target));
};
hourSeek.onchange=()=>{
 if(!hourPlayback)return;
 previewing=false;
 jumpTo(hourPlayback.hour.start+Number(hourSeek.value));
};
hourSeek.onpointercancel=()=>{previewing=false;showTarget(pendingTime);updateHour()};

async function startVideo(cam,file,stream,jumpTime=null){
 const active=client;
 if(!active)return;
 stopVideo();
 remoteJumpLoading=jumpTime!==null;
 mediaStart=jumpTime??hourClip?.start??null;
 const video=$('#video');
 const placeholder=$('#video-placeholder');
 const state=$('#video-state');
 const quality=stream==='sub'?'Fluent':'Clear';
 $('#player-panel').hidden=false;
 $('#recordings').classList.add('show-recording');
 window.scrollTo(0,0);
 const title=cam.name||'Camera '+(cam.channel+1);
 $('#player-title').textContent=hourPlayback?title+' · '+clock(hourPlayback.hour.start).slice(0,5):title+' · '+fileTime(file.StartTime);
 hourMessage=quality+' · Stored on NVR';
 video.ontimeupdate=video.onprogress=video.onloadedmetadata=video.ondurationchange=video.onseeked=updateHour;
 video.onpause=()=>{if(pendingTime===null)$('#hour-play').textContent='Play'};
 state.textContent=remoteJumpLoading?'Opening '+clock(jumpTime)+' on the NVR…':'Opening '+quality+' recording…';
 placeholder.textContent=state.textContent;
 if(remoteJumpLoading){
  $('#hour-play').textContent='Cancel jump';
  $('#hour-fullscreen').disabled=true;
 }
 zoom=1;
 pan={x:0,y:0};
 updateZoom();
 if(active.isRelay&&(remoteJumpLoading||(typeof file.name==='string'&&file.name))){
  const controller=new AbortController();
  recordingRequest=controller;
  const showError=message=>{
   if(recordingRequest!==controller)return;
   clearTimeout(liveTimeout);
   placeholder.hidden=false;
   placeholder.textContent=message;
   state.textContent=message;
   note(quality+' recording · '+message);
  };
  try{
   const request=jumpTime===null?{source:file.name}:{seek:{
    channel:cam.channel,start:recordingStamp(file.StartTime),stream,
    offset:Math.floor(jumpTime-hourClip.start)
   }};
   const {url}=await active.call('/api/relay/recording',request);
   if(recordingRequest!==controller)return;
   const finishNvrJump=()=>{
    if(!remoteJumpLoading)return;
    mediaBase=video.seekable.length?video.seekable.start(0):video.currentTime;
    remoteJumpLoading=false;
    pendingTime=null;
    showTarget(null);
    $('#hour-fullscreen').disabled=false;
   };
   if(jumpTime!==null){
    video.onloadeddata=()=>{
     if(!playAfterSeek){
      finishNvrJump();
      placeholder.hidden=true;
      state.textContent=hourMessage;
      updateHour();
     }
    };
   }
   video.onplaying=()=>{
    finishNvrJump();
    clearTimeout(liveTimeout);
    placeholder.hidden=true;
    hourMessage=quality+' · '+video.videoWidth+' × '+video.videoHeight+' · Stored on NVR';
    state.textContent=hourMessage;
    updateHour();
   };
   video.onended=()=>{if(hourPlayback&&pendingTime===null)nextHourClip();else state.textContent=pendingTime?'The NVR ended the file before the selected time.':'Recording ended.'};
   async function explainMediaError(message){
    if(recordingRequest!==controller)return;
    showError(message);
    const timer=setTimeout(()=>controller.abort(),22000);
    try{
     const check=await active.fetcher(url,{credentials:'same-origin',cache:'no-store',headers:{Range:'bytes=0-1'},signal:controller.signal});
     if(!check.ok&&check.headers.get('Content-Type')?.startsWith('application/json')){
      const details=await check.json();
      if(typeof details.error==='string')showError(details.error);
     }else{
      await check.body?.cancel();
     }
    }catch{}finally{
     clearTimeout(timer);
    }
   }
   video.onerror=()=>void explainMediaError(
    jumpTime===null?'The browser could not play this MP4 recording.':'The browser could not play video from the selected time.'
   );
   if(jumpTime===null){
    video.src=url;
   }else{
    const engine=window.mpegts;
    if(!engine?.getFeatureList().mseLivePlayback){
     showError('This browser cannot open the NVR’s FLV seek stream.');
     return;
    }
    const current=engine.createPlayer({
     type:'flv',isLive:true,hasVideo:true,hasAudio:true,
     url:new URL(url,location.href).href,cors:false,withCredentials:true,
     referrerPolicy:'same-origin'
    },{enableWorker:false,enableStashBuffer:false,lazyLoad:false,autoCleanupSourceBuffer:true});
    player=current;
    current.on(engine.Events.ERROR,type=>{
     if(player!==current||recordingRequest!==controller)return;
     player=null;
     current.destroy();
     if(type==='NetworkError')void explainMediaError('Could not open the NVR seek stream.');
     else showError('The browser could not decode this seek stream. Try Fluent playback.');
    });
    current.attachMediaElement(video);
    current.load();
    if(player!==current)return;
   }
   liveTimeout=setTimeout(()=>{
    if(recordingRequest!==controller)return;
    placeholder.hidden=true;
    state.textContent='Still loading the recording from your NVR…';
   },25000);
   if(!hourPlayback||(jumpTime!==null&&playAfterSeek))video.play().catch(error=>{
    if(recordingRequest===controller&&error.name==='NotAllowedError'){
     placeholder.hidden=true;
     state.textContent='Tap Play to start the recording.';
    }
   });
  }catch(error){
   showError(error.message||'Could not open the NVR recording.');
  }
  return;
 }
 const engine=window.mpegts;
 if(!engine?.getFeatureList().mseLivePlayback){
  placeholder.textContent='This browser cannot open HTTP-FLV recordings.';
  state.textContent=placeholder.textContent;
  return;
 }
 const start=recordingStamp(file.StartTime);
 const url=new URL(active.flvURL(cam.channel,stream,file.name||null,start),location.href).href;
 const controller=new AbortController();
 recordingRequest=controller;
 let failed=false;
 const present=message=>{
  state.textContent=message;
  placeholder.hidden=false;
  placeholder.textContent='Recording unavailable';
  note(quality+' recording · '+message);
 };
 async function fail(message,network=false){
  if(recordingRequest!==controller||failed)return;
  failed=true;
  clearTimeout(liveTimeout);
  const broken=player;
  player=null;
  broken?.destroy();
  video.onplaying=video.onended=video.onerror=null;
  present(message);
  if(!network||!active.isRelay)return;
  const timer=setTimeout(()=>controller.abort(),32000);
  try{
   const response=await active.fetcher(url,{mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'manual',headers:active.mediaHeaders(),signal:controller.signal});
   if(!response.ok&&response.headers.get('Content-Type')?.startsWith('application/json')){
    const details=await response.json();
    if(recordingRequest===controller&&typeof details.error==='string')present(details.error);
   }else{
    await response.body?.cancel();
   }
  }catch{}finally{
   clearTimeout(timer);
  }
 }
 try{
  player=engine.createPlayer({
   type:'flv',isLive:false,url,hasVideo:true,hasAudio:true,cors:!active.isRelay,
   withCredentials:!!active.isRelay,referrerPolicy:active.isRelay?'same-origin':'no-referrer'
  },{enableWorker:false,lazyLoad:false,headers:active.mediaHeaders?.()||{}});
  const current=player;
  current.on(engine.Events.ERROR,type=>{
   const network=type==='NetworkError';
   void fail(network?'The relay could not open this NVR recording.':'The browser could not decode the '+quality+' recording.',network);
  });
  video.onplaying=()=>{
   clearTimeout(liveTimeout);
   placeholder.hidden=true;
   hourMessage=quality+' · '+video.videoWidth+' × '+video.videoHeight+' · Stored on NVR';
    state.textContent=hourMessage;
    updateHour();
  };
  video.onended=()=>{if(hourPlayback&&pendingTime===null)nextHourClip();else state.textContent=pendingTime?'The NVR ended the file before the selected time.':'Recording ended.'};
  current.attachMediaElement(video);
  liveTimeout=setTimeout(()=>void fail('No recording video arrived within 32 seconds.',true),32000);
  current.load();
  if(player!==current)return;
  if(!hourPlayback)current.play()?.catch(error=>{
   if(recordingRequest===controller&&error.name==='NotAllowedError'){
    clearTimeout(liveTimeout);
    state.textContent='Tap Play to start this recording.';
   }
  });
 }catch{
  void fail('The browser could not initialise the recording player.');
 }
}
$('#stop').onclick=()=>{stopVideo();pendingTime=null;showTarget(null);$('#hour-play').textContent='Play';$('#video-state').textContent='Stopped.'};
function recordingStamp(time){
 if(!time)return null;
 const values=['year','mon','day','hour','min','sec'].map(key=>Number(time[key]));
 if(values.some(value=>!Number.isInteger(value)))return null;
 const stamp=values.map((value,index)=>String(value).padStart(index===0?4:2,'0')).join('');
 return /^\d{14}$/.test(stamp)?stamp:null;
}
function updateZoom(){zoom=Math.max(1,Math.min(6,zoom));const el=$('#video-wrap'),mx=el.clientWidth*(zoom-1)/2,my=el.clientHeight*(zoom-1)/2;pan.x=Math.max(-mx,Math.min(mx,pan.x));pan.y=Math.max(-my,Math.min(my,pan.y));$('#video').style.transform=`translate(${pan.x}px,${pan.y}px) scale(${zoom})`;$('#zoom').textContent=zoom.toFixed(1)+'×'}$('#zoom-in').onclick=()=>{zoom+=.5;updateZoom()};$('#zoom-out').onclick=()=>{zoom-=.5;updateZoom()};$('#reset').onclick=()=>{zoom=1;pan={x:0,y:0};updateZoom()};const pts=new Map();let distance=null;$('#video-wrap').addEventListener('pointerdown',e=>{pts.set(e.pointerId,{x:e.clientX,y:e.clientY});if(zoom>1||pts.size>1)$('#video-wrap').setPointerCapture(e.pointerId);distance=null});$('#video-wrap').addEventListener('pointermove',e=>{if(!pts.has(e.pointerId))return;const old=pts.get(e.pointerId);pts.set(e.pointerId,{x:e.clientX,y:e.clientY});const p=[...pts.values()];if(p.length===2){const d=Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y);if(distance)zoom*=d/distance;distance=d}else if(zoom>1){pan.x+=e.clientX-old.x;pan.y+=e.clientY-old.y}updateZoom()});['pointerup','pointercancel','pointerleave'].forEach(type=>$('#video-wrap').addEventListener(type,e=>{pts.delete(e.pointerId);distance=null}));
function timeObj(date,end=false){const [year,mon,day]=date.split('-').map(Number);return{year,mon,day,hour:end?23:0,min:end?59:0,sec:end?59:0}}function fileTime(t){return t?[t.hour,t.min,t.sec].map(n=>String(n).padStart(2,'0')).join(':'):'Time unavailable'}
$('#search-form').onsubmit=async e=>{e.preventDefault();if(!client?.token){toast('Authenticate with your NVR first.');tab('connect');return}const active=client,run=generation,channel=+$('#record-camera').value,stream=$('#record-stream').value,day=$('#date').value;$('#search-button').disabled=true;$('#record-state').textContent='Searching your NVR…';$('#record-list').replaceChildren();closeRecording();try{const r=await active.request('Search',{Search:{channel,onlyStatus:0,streamType:stream,StartTime:timeObj(day),EndTime:timeObj(day,true)}});if(run!==generation)return;const files=r.SearchResult?.File||[];if(!Array.isArray(files))throw Error('Unrecognised recording list.');const hours=groupRecordingHours(files,day);$('#record-state').textContent=hours.length?hours.length+' recorded hour'+(hours.length===1?'':'s'):'NVR returned no playable hours for this date and stream.';hours.forEach(hour=>{const row=document.createElement('div');row.className='record';const div=document.createElement('div');const b=document.createElement('b');b.textContent=clock(hour.start).slice(0,5)+' – '+clock(hour.start+HOUR).slice(0,5);const p=document.createElement('p');p.textContent=(stream==='sub'?'Fluent':'Clear')+' · Stored on NVR';div.append(b,p);const open=document.createElement('button');open.textContent='Open hour';open.onclick=()=>{const cam=channels.find(camera=>camera.channel===channel);if(cam)openHour(cam,stream,hour)};row.append(div,open);$('#record-list').append(row)});note('Recording search succeeded')}catch(e){if(run===generation){$('#record-state').textContent=e.message;note('Recording search failed')}}finally{if(run===generation)$('#search-button').disabled=false}};
$('#copy').onclick=async()=>{const f=window.mpegts?.getFeatureList?.()||{};const safe=['AmberSight v0.4.0','Secure context: '+window.isSecureContext,'Media Source: '+!!f.mseLivePlayback,'H265 player capability: '+!!f.mseH265Playback,...diagnostics].join('\n');try{await navigator.clipboard.writeText(safe);toast('Diagnostics copied. No password, token or stream URL included.')}catch{toast('Copy unavailable. Screenshot the connection checks instead.')}};
if('serviceWorker'in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});note('App ready');

async function configureRelay(){
 try{
  const response=await fetch('/api/relay/config',{credentials:'same-origin',cache:'no-store'});
  if(!response.ok)throw Error();
  relayConfig=await response.json();
  chooseMode(true);
  note('Hosted relay configured');
 }catch{
  $('#local').disabled=$('#remote').disabled=false;
  result('The hosted relay configuration could not be loaded. Refresh this page and sign in with ChatGPT.',true);
  note('Relay configuration unavailable');
  return;
 }
 await connectNvr(new RelayNvrClient(relayConfig.origin,'',''),true);
}
configureRelay();
