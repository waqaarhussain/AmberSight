export class NvrError extends Error { constructor(kind,message){super(message);this.kind=kind;} }
export function addressURL(raw,protocol,port){
 if(!['http','https'].includes(protocol))throw new NvrError('address','Use HTTP or HTTPS.');
 const full=/^https?:\/\//i.test(raw.trim());let u;try{u=new URL(full?raw.trim():`${protocol}://${raw.trim()}`)}catch{throw new NvrError('address','Enter a valid NVR IP or DDNS hostname.');}
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw new NvrError('address','Use an HTTP(S) hostname or IP, without credentials or a path.');
 if(!full){if(!Number.isInteger(+port)||+port<1||+port>65535)throw new NvrError('address','Port must be between 1 and 65535.');u.port=String(port)}return u.origin;
}
export class NvrClient{
 constructor(base,user,password,fetcher=globalThis.fetch.bind(globalThis)){this.base=base;this.user=user;this.password=password;this.token='';this.fetcher=fetcher;this.controllers=new Set();this.rtmpPort=1935;this.closed=false;}
 async request(cmd,param={},auth=true){
  if(this.closed)throw new NvrError('cancelled','Connection closed.');
  const url=new URL('/cgi-bin/api.cgi',this.base);url.searchParams.set('cmd',cmd);if(auth){if(!this.token)throw new NvrError('auth','Connect to the NVR first.');url.searchParams.set('token',this.token)}
  const ctrl=new AbortController();this.controllers.add(ctrl);const timeout=setTimeout(()=>ctrl.abort(),12000);
  try{const res=await this.fetcher(url.toString(),{method:'POST',mode:'cors',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',headers:{'Content-Type':'text/plain;charset=UTF-8'},body:JSON.stringify([{cmd,action:0,param}]),signal:ctrl.signal});
   if(!res.ok)throw new NvrError('http',`NVR HTTP response: ${res.status}.`);
   let data;try{data=await res.json()}catch{throw new NvrError('format','The address responded, but not with Reolink API JSON. Check the address and port.');}
   if(!Array.isArray(data)||!data[0]||typeof data[0].code!=='number')throw new NvrError('format','The response is not a recognised Reolink API response.');
   if(data[0].code!==0){const code=Number(data[0].error?.rspCode);throw new NvrError('api',`${cmd==='Login'?'NVR rejected the login':'NVR rejected '+cmd}${Number.isFinite(code)?' (code '+code+')':''}.`)}return data[0].value||{};
  }catch(e){if(e instanceof NvrError)throw e;if(this.closed)throw new NvrError('cancelled','Connection closed.');if(e.name==='AbortError')throw new NvrError('timeout','No readable response within 12 seconds. This could be connectivity or a browser restriction.');throw new NvrError('network','The browser could not read the NVR response. Possible causes: cross-origin rules (CORS), certificate trust, local network access, HTTP blocking, or an unreachable address.');}
  finally{clearTimeout(timeout);this.controllers.delete(ctrl)}
 }
 async login(){const r=await this.request('Login',{User:{Version:'0',userName:this.user,password:this.password}},false);if(!r.Token?.name)throw new NvrError('format','Login response contained no session token.');this.token=r.Token.name;return r;}
 async snapshot(channel,stream='main'){
  if(this.closed||!this.token)throw new NvrError('auth','Connect to the NVR first.');const u=new URL('/cgi-bin/api.cgi',this.base);u.search=new URLSearchParams({cmd:'Snap',channel:String(channel),snapType:stream,token:this.token,rs:String(Date.now())});
  const ctrl=new AbortController();this.controllers.add(ctrl);const t=setTimeout(()=>ctrl.abort(),12000);try{const r=await this.fetcher(u.toString(),{signal:ctrl.signal,mode:'cors',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'});if(!r.ok||!r.headers.get('content-type')?.startsWith('image/'))throw new NvrError('snapshot','No snapshot image returned by the NVR.');return await r.blob()}catch(e){if(e instanceof NvrError)throw e;throw new NvrError('snapshot','Snapshot could not be read. Check browser permissions, HTTPS trust and NVR snapshot support.')}finally{clearTimeout(t);this.controllers.delete(ctrl)}
 }
 flvURL(channel,stream,filename,start){
  if(this.closed||!this.token)throw new NvrError('auth','Connect to the NVR first.');
  // Upstream Reolink FLV uses user/password rather than the CGI token.
  const u=new URL('/flv',this.base);u.search=new URLSearchParams({port:String(this.rtmpPort),app:'bcs',stream:filename?'playback.bcs':`channel${channel}_${stream}.bcs`,...(filename?{channel:String(channel),type:stream==='main'?'0':'1',start:start||filename,seek:'0'}:{}),user:this.user,password:this.password});return u.toString();
 }
 close(){this.closed=true;this.controllers.forEach(c=>c.abort());this.controllers.clear();this.token='';this.user='';this.password='';}
}

const SAVED_CONNECTION='ambersight.remembered-nvr';
function readRemembered(){
 try{return globalThis.localStorage.getItem(SAVED_CONNECTION)}catch{return null}
}
function saveRemembered(value){
 try{
  if(value)globalThis.localStorage.setItem(SAVED_CONNECTION,value);
  else globalThis.localStorage.removeItem(SAVED_CONNECTION);
 }catch{}
}

export class RelayNvrClient{
 constructor(base,user,password,fetcher=globalThis.fetch.bind(globalThis)){this.base=base;this.user=user;this.password=password;this.fetcher=fetcher;this.token='';this.rtmpPort=1935;this.closed=false;this.controllers=new Set();this.isRelay=true;}
 async call(path, body, timeoutMs=30000){
  if(this.closed)throw new NvrError('cancelled','Connection closed.');
  const controller=new AbortController();
  this.controllers.add(controller);
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
   const response=await this.fetcher(path,{
    method:'POST',mode:'same-origin',credentials:'same-origin',cache:'no-store',
    // A same-origin POST needs its Origin so the relay can validate it.
    referrerPolicy:'same-origin',redirect:'manual',
    headers:{'Content-Type':'application/json',...(this.token?{'X-NVR-Session':this.token}:{})},
    body:JSON.stringify(body),signal:controller.signal
   });
   if(response.type==='opaqueredirect'||(response.status>=300&&response.status<400)){
    throw new NvrError('site-redirect','The site redirected the login request. Reopen the AmberSight site in Safari and sign in with ChatGPT.');
   }
   let data;
   try{data=await response.json()}
   catch{throw new NvrError('site-response','The hosted site returned HTTP '+response.status+' without a relay response. Reopen AmberSight in Safari and sign in again.')}
   if(!response.ok)throw new NvrError(data.kind||'relay',data.error||'Relay request failed (HTTP '+response.status+').');
   return data;
  }catch(error){
   if(error instanceof NvrError)throw error;
   if(this.closed)throw new NvrError('cancelled','Connection closed.');
   if(controller.signal.aborted)throw new NvrError('relay-timeout','The relay request timed out.');
   throw new NvrError('site-fetch','The browser could not complete the request to the hosted site. Try reopening AmberSight in a Safari tab.');
  }finally{
   clearTimeout(timer);
   this.controllers.delete(controller);
  }
 }
 acceptSession(data){
  if(this.closed)throw new NvrError('cancelled','Connection closed.');
  if(!data.authenticated||!data.session)throw new NvrError('format','The relay returned no authenticated NVR session.');
  this.token=data.session;
  this.expiresAt=data.expiresAt;
  return data;
 }
 async login(remember=false){
  try{
   const session=this.acceptSession(await this.call('/api/relay/login',{username:this.user,password:this.password,remember}));
   if(remember&&typeof session.rememberedConnection==='string')saveRemembered(session.rememberedConnection);
   return session;
  }finally{
   this.user='';
   this.password='';
  }
 }
 async restore(){
  const rememberedConnection=readRemembered();
  try{
   const data=await this.call('/api/relay/restore',rememberedConnection?{rememberedConnection}:{});
   if(data.authenticated===false){
    if(rememberedConnection&&readRemembered()===rememberedConnection)saveRemembered(null);
    return null;
   }
   return this.acceptSession(data);
  }catch(error){
   if(error.kind==='saved-login'&&rememberedConnection&&readRemembered()===rememberedConnection)saveRemembered(null);
   throw error;
  }
 }
 async ensureSession(rejectedToken){
  if(this.closed)throw new NvrError('cancelled','Connection closed.');
  if(this.renewal)return this.renewal;
  const expiresSoon=Number.isFinite(this.expiresAt)&&this.expiresAt-Date.now()<60000;
  if(this.token&&!expiresSoon&&(!rejectedToken||rejectedToken!==this.token))return;
  this.renewal=this.restore().then(session=>{
   if(this.closed)throw new NvrError('cancelled','Connection closed.');
   if(!session)throw new NvrError('saved-login','Your saved NVR login expired. Sign in again from Connection.');
  }).finally(()=>{this.renewal=null;});
  return this.renewal;
 }
 async forget(){
  const result=await this.call('/api/relay/logout',{});
  saveRemembered(null);
  return result;
 }
 async request(cmd,param={}){
  await this.ensureSession();
  let previous=this.token;
  let data;
  try{
   data=await this.call('/api/relay/command',{cmd,param});
  }catch(error){
   if(error.kind!=='session')throw error;
   await this.ensureSession(previous);
   previous=this.token;
   data=await this.call('/api/relay/command',{cmd,param});
  }
  if(!this.closed&&this.token===previous&&data.authenticated&&data.session)this.acceptSession(data);
  return data.value;
 }
 async snapshot(channel,stream='main'){if(!this.token||this.closed)throw new NvrError('auth','Connect to the NVR first.');const c=new AbortController();this.controllers.add(c);const t=setTimeout(()=>c.abort(),15000);try{const r=await this.fetcher('/api/relay/snapshot?'+new URLSearchParams({channel,stream}),{credentials:'same-origin',cache:'no-store',headers:{'X-NVR-Session':this.token},signal:c.signal});if(!r.ok){let data={};try{data=await r.json()}catch{}throw new NvrError('snapshot',data.error||'The snapshot request failed.')}return await r.blob()}finally{clearTimeout(t);this.controllers.delete(c)}}
 flvURL(channel,stream,filename,start){if(!this.token||this.closed)throw new NvrError('auth','Connect to the NVR first.');return '/api/relay/stream?'+new URLSearchParams({channel,stream,rtmpPort:this.rtmpPort,...(filename?{recording:filename}:{}),...(start?{start}:{})})}
 mediaHeaders(){return{'X-NVR-Session':this.token}}
 close(){this.closed=true;this.controllers.forEach(c=>c.abort());this.controllers.clear();this.token='';this.user='';this.password='';}
}
