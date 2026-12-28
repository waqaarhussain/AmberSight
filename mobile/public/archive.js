const timeText = new Intl.DateTimeFormat(undefined, {hour:'2-digit', minute:'2-digit', second:'2-digit'});
const mediaURL = (route, values) => '/api/archive/' + route + '?' + new URLSearchParams(values);

export function createArchiveBrowser(section, getNvr = () => ({})) {
  const element = id => section.querySelector('#archive-' + id);
  const video = element('video');
  const day = element('date');
  const camera = element('camera');
  const list = element('list');
  const searchStatus = element('results-status');
  const today = new Date();
  day.value = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2,'0')).join('-');
  let request;
  let recordings = [];
  let selected;
  let lastDay = '';

  async function load(route) {
    request?.abort();
    const current = new AbortController();
    request = current;
    try {
      const response = await fetch('/api/archive/' + route, {
        credentials:'same-origin',cache:'no-store',signal:current.signal
      });
      if (!response.ok) throw Error((await response.json().catch(() => ({}))).error || 'Could not reach the archive.');
      const result = await response.json();
      return request === current ? result : null;
    } catch (error) {
      if (current.signal.aborted || request !== current) return null;
      throw error;
    } finally {
      if (request === current) request = null;
    }
  }

  function closeVideo() {
    selected = undefined;
    element('player').hidden = true;
    element('clip').removeAttribute('href');
    element('player-status').textContent = '';
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  const startInput=element('start'), endInput=element('end');
  function updateClip(changed) {
    if (!selected) return;
    const duration=Math.max(1,Math.floor(selected.duration));
    let start=Math.min(duration-1,Math.max(0,Number(startInput.value)));
    let end=Math.min(duration,Math.max(1,Number(endInput.value)));
    if(start>=end){if(changed==='start')end=start+1;else start=end-1;}
    startInput.value=start; endInput.value=end;
    element('start-time').textContent=timeText.format(new Date(Date.parse(selected.start)+start*1000));
    element('end-time').textContent=timeText.format(new Date(Date.parse(selected.start)+end*1000));
    element('range-highlight').style.left=(start/duration*100)+'%';
    element('range-highlight').style.width=((end-start)/duration*100)+'%';
    element('clip').href = mediaURL('clip',{id:selected.id,offset:start,duration:end-start});
    element('clip-time').textContent = Math.floor((end-start)/60)+'m '+((end-start)%60)+'s selected';
  }
  startInput.oninput=()=>updateClip('start');
  endInput.oninput=()=>updateClip('end');
  element('use-start').onclick=()=>{
    if(selected){startInput.value=Math.floor(video.currentTime||0);updateClip('start');}
  };
  element('use-end').onclick=()=>{
    if(selected){endInput.value=Math.ceil(video.currentTime||0);updateClip('end');}
  };

  function openRecording(recording) {
    closeVideo();
    selected = recording;
    element('title').textContent = recording.cameraName + ' · ' + timeText.format(new Date(recording.start));
    element('player').hidden = false;
    video.src = mediaURL('media',{id:recording.id});
    const duration=Math.max(1,Math.floor(recording.duration));
    startInput.max=duration-1; endInput.max=duration;
    startInput.value=0; endInput.value=Math.min(300,duration);
    updateClip();
    element('player').scrollIntoView({block:'nearest'});
    video.play().catch(() => {});
  }

  function render() {
    list.replaceChildren();
    const visible = recordings.filter(recording => !camera.value || recording.cameraId === camera.value);
    searchStatus.textContent = visible.length ? visible.length + ' recordings' : 'No archive recordings found.';
    for (const recording of visible) {
      const row = document.createElement('article');
      row.className = 'record';
      const description = document.createElement('div');
      const name = document.createElement('b');
      name.textContent = recording.cameraName;
      const time = document.createElement('p');
      const start = Date.parse(recording.start);
      time.textContent = timeText.format(new Date(start)) + ' – ' + timeText.format(new Date(start + recording.duration * 1000));
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = 'Open recording';
      open.onclick = () => openRecording(recording);
      description.append(name,time);
      row.append(description,open);
      list.append(row);
    }
  }

  async function search() {
    const date = day.value;
    closeVideo();
    list.replaceChildren();
    searchStatus.textContent = 'Looking up recordings…';
    try {
      const data = await load('catalog?' + new URLSearchParams({date}));
      if (!data) return;
      lastDay = date;
      recordings = data.recordings;
      const previous = camera.value;
      const pairings = new Map(recordings.map(recording => [recording.cameraId,recording.cameraName]));
      camera.replaceChildren(new Option('All cameras',''), ...Array.from(pairings, ([id,name]) => new Option(name,id)));
      if (pairings.has(previous)) camera.value = previous;
      render();
    } catch (error) {
      searchStatus.textContent = error.message;
    }
  }

  const backup = id => section.querySelector('#backup-' + id);
  const chosenChannels=new Set();
  function setBackupStatus(data){
    backup('status').textContent=data.connected?'OneDrive connected':data.configured===false?'Setup unavailable':'Not connected';
    backup('connect').disabled=data.configured===false;
    backup('one-connect').hidden=Boolean(data.connected);
    backup('one-ready').hidden=!data.connected;
    if(data.connected)backup('folder').textContent=data.folder+' · automatic backup not enabled';
  }
  async function backupApi(action, data){
    const r=await fetch('/api/backup/'+action,{
      method:data===undefined?'GET':'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
      ...(data===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
    });
    const result=await r.json();
    if(!r.ok)throw Error(result.error||'Backup setup request failed.');
    return result;
  }
  async function connectionStatus(){
    try{setBackupStatus(await backupApi('status'));}catch(error){backup('status').textContent='Unavailable';backup('message').textContent=error.message;}
  }
  backup('copy-command').onclick=async()=>{
    try{
      await navigator.clipboard.writeText(backup('command').textContent.trim());
      backup('message').textContent='PowerShell command copied. Run it on your Windows PC.';
    }catch{backup('message').textContent='Select and copy the PowerShell command manually.';}
  };
  backup('connect').onclick=async()=>{
    const field=backup('token');
    const token=field.value.trim();
    if(!token){backup('message').textContent='Paste the connection token copied by PowerShell.';return;}
    backup('connect').disabled=true;
    backup('message').textContent='Verifying Microsoft sign-in and CCTV folder…';
    try{
      const result=await backupApi('onedrive/connect',{token});
      field.value='';
      setBackupStatus(result);
      backup('message').textContent='OneDrive folder verified. Clear your clipboard. No footage has been uploaded; unattended backup still needs verification.';
    }catch(error){field.value='';backup('message').textContent=error.message;}
    finally{backup('connect').disabled=false;}
  };
  backup('disconnect').onclick=async()=>{
    backup('disconnect').disabled=true;
    try{setBackupStatus(await backupApi('onedrive/disconnect',{}));backup('token').value='';backup('message').textContent='OneDrive credentials removed from AmberSight.';}
    catch(error){backup('message').textContent=error.message;}
    finally{backup('disconnect').disabled=false;}
  };
  const yesterday=new Date();yesterday.setDate(yesterday.getDate()-1);
  backup('date').value=[yesterday.getFullYear(),yesterday.getMonth()+1,yesterday.getDate()]
    .map((part,index)=>String(part).padStart(index===0?4:2,'0')).join('-');
  backup('date').max=backup('date').value;
  function renderBackupCameras(){
    const list=backup('cameras');list.replaceChildren();
    const {client,channels}=getNvr();
    backup('test').disabled=!client?.isRelay||!channels?.length;
    if(!client?.isRelay||!channels?.length){list.textContent='Connect to your NVR using the hosted relay to select cameras.';return;}
    for(const cam of channels){
      const label=document.createElement('label');
      const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.checked=chosenChannels.has(cam.channel);
      checkbox.onchange=()=>{if(checkbox.checked)chosenChannels.add(cam.channel);else chosenChannels.delete(cam.channel);};
      label.append(checkbox,document.createTextNode(cam.name||'Camera '+(cam.channel+1)));list.append(label);
    }
  }
  backup('test').onclick=async()=>{
    const {client,channels}=getNvr();
    const selected=channels.filter(cam=>chosenChannels.has(cam.channel));
    const result=backup('results');result.replaceChildren();
    if(!selected.length){result.textContent='Select at least one camera.';return;}
    backup('test').disabled=true;
    try{
      for(const cam of selected){
        const row=document.createElement('p');row.className='record';row.textContent=(cam.name||'Camera '+(cam.channel+1))+' · Checking original Clear file…';result.append(row);
        try{
          await client.ensureSession();
          const data=await client.call('/api/backup/source-test',{channel:cam.channel,date:backup('date').value});
          const parts=[data.quality,data.resolution,data.codec,data.fps?data.fps+' FPS':null,data.bitrateKbps?data.bitrateKbps+' kbps':null,
            data.fileBytes?(data.fileBytes/1000000000).toFixed(2)+' GB file':null,
            Number.isFinite(data.sampleMbps)?data.sampleMbps.toFixed(1)+' Mbps sample transfer':null].filter(Boolean);
          row.textContent=(cam.name||'Camera '+(cam.channel+1))+' · '+parts.join(' · ')+' · '+data.message;
        }catch(error){row.textContent=(cam.name||'Camera '+(cam.channel+1))+' · '+error.message;}
      }
    }finally{backup('test').disabled=false;}
  };
  async function enter(force = false) {
    renderBackupCameras();
    void connectionStatus();
    element('connection-status').textContent = 'Checking archive connection…';
    try {
      const status = await load('status');
      if (!status) return;
      element('provider').textContent = status.configured ? status.provider : 'Not connected';
      element('connection-status').textContent = status.configured
        ? 'Archive connector configured.' : 'No backup storage is connected.';
      element('setup').hidden = status.configured;
      element('browser').hidden = !status.configured;
      if (status.configured && (force || lastDay !== day.value)) await search();
    } catch (error) {
      element('provider').textContent = 'Unavailable';
      element('connection-status').textContent = error.message;
    }
  }

  element('refresh').onclick = () => void enter(true);
  element('search').onsubmit = event => {
    event.preventDefault();
    void search();
  };
  camera.onchange = render;
  element('close').onclick = closeVideo;
  video.onerror = () => {
    if (selected) element('player-status').textContent = 'This archive recording could not be opened.';
  };
  return {enter,leave(){request?.abort();request=undefined;backup('token').value='';closeVideo();}};
}
