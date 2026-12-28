// AmberSight private relay for the configured NVR and archive connector.
const ASSETS = /* EMBEDDED_ASSETS */ {};
const encoder=new TextEncoder(),decoder=new TextDecoder();
const TTL=45*60*1000;
const REMEMBER_SECONDS=30*24*60*60;
const REMEMBER_COOKIE='__Host-ambersight-nvr';
const JSON_HEADERS={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
class RelayError extends Error{constructor(status,message,kind='relay',nvrCode){super(message);this.status=status;this.kind=kind;this.nvrCode=nvrCode}}
const json=(data,status=200,headers={})=>new Response(JSON.stringify(data),{status,headers:{...JSON_HEADERS,...headers}});
function rememberedCookie(value,maxAge){
 return {'Set-Cookie':`${REMEMBER_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`};
}
function rememberedValue(request){
 const prefix=REMEMBER_COOKIE+'=';
 return (request.headers.get('Cookie')||'').split(';').map(part=>part.trim()).find(part=>part.startsWith(prefix))?.slice(prefix.length);
}
function origin(env){let u;try{u=new URL(env.NVR_ORIGIN)}catch{throw new RelayError(503,'The NVR relay is not configured.','config')}if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw new RelayError(503,'The NVR relay configuration is invalid.','config');return u.origin}
function identity(request){const id=request.headers.get('oai-authenticated-user-id');if(!id)throw new RelayError(401,'Sign in to this private site with ChatGPT first.','identity');return id}
function checkOrigin(request){const u=new URL(request.url);const supplied=request.headers.get('Origin');if(supplied&&supplied!==u.origin)throw new RelayError(403,'Cross-site requests are not allowed.','origin');const site=request.headers.get('Sec-Fetch-Site');if(site==='cross-site')throw new RelayError(403,'Cross-site requests are not allowed.','origin')}
async function body(request,limit=16384){const length=Number(request.headers.get('Content-Length')||0);if(length>limit)throw new RelayError(413,'Request too large.');const reader=request.body?.getReader();if(!reader)throw new RelayError(400,'A JSON request is required.');const chunks=[];let size=0;try{while(true){const r=await reader.read();if(r.done)break;size+=r.value.byteLength;if(size>limit){await reader.cancel();throw new RelayError(413,'Request too large.')}chunks.push(r.value)}}finally{reader.releaseLock()}const all=new Uint8Array(size);let at=0;for(const x of chunks){all.set(x,at);at+=x.byteLength}try{const d=JSON.parse(decoder.decode(all));if(!d||typeof d!=='object'||Array.isArray(d))throw Error();return d}catch{throw new RelayError(400,'Invalid JSON request.')}}
function b64(bytes){let s='';for(const b of bytes)s+=String.fromCharCode(b);return btoa(s).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')}
function unb64(s){if(!/^[A-Za-z0-9_-]+$/.test(s))throw Error();const raw=atob(s.replaceAll('-','+').replaceAll('_','/'));return Uint8Array.from(raw,c=>c.charCodeAt(0))}
async function key(env){const s=env.NVR_SESSION_SECRET;if(typeof s!=='string'||!/^\w{64}$/.test(s)||!/^[0-9a-f]+$/i.test(s))throw new RelayError(503,'Secure relay sessions are not configured.','config');return crypto.subtle.importKey('raw',Uint8Array.from(s.match(/../g),x=>parseInt(x,16)),{name:'AES-GCM'},false,['encrypt','decrypt'])}
async function seal(data,env,purpose='session'){
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const ct=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(`ambersight-nvr-${purpose}-v1`)},await key(env),encoder.encode(JSON.stringify(data)));
 return b64(iv)+'.'+b64(new Uint8Array(ct));
}
async function unseal(raw,request,env,purpose='session'){
 if(!raw||raw.length>8192)return null;
 const encryptionKey=await key(env);
 const nvrOrigin=origin(env);
 try{
  const [iv,ct,extra]=raw.split('.');
  if(extra!==undefined)return null;
  const decoded=await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(iv),additionalData:encoder.encode(`ambersight-nvr-${purpose}-v1`)},encryptionKey,unb64(ct));
  const data=JSON.parse(decoder.decode(decoded));
  if(!Number.isFinite(data.exp)||data.exp<=Date.now()||data.sub!==identity(request)||data.origin!==nvrOrigin)return null;
  return data;
 }catch{
  return null;
 }
}
async function session(request,env){
 const data=await unseal(request.headers.get('X-NVR-Session'),request,env);
 if(typeof data?.token!=='string')throw new RelayError(401,'The NVR session expired or is invalid. Reconnect to continue.','session');
 return data;
}
async function authenticate(request,env,username,password,fetcher){
 const value=await command(env,'Login',{User:{Version:'0',userName:username,password}},null,fetcher);
 if(!value.Token?.name)throw new RelayError(502,'NVR login returned no session token.','format');
 const exp=Date.now()+Math.min(TTL,Math.max(60000,Number(value.Token.leaseTime||3600)*1000-60000));
 const account={sub:identity(request),origin:origin(env),username,password};
 const encrypted=await seal({...account,token:value.Token.name,exp},env);
 return {account,token:value.Token.name,response:{session:encrypted,expiresAt:exp,authenticated:true}};
}
async function upstream(url,options={},fetcher=fetch,timeout=12000){const controller=new AbortController();let disconnect;const signal=options.signal;if(signal){if(signal.aborted)controller.abort();else{disconnect=()=>controller.abort();signal.addEventListener('abort',disconnect,{once:true})}}const timer=setTimeout(()=>controller.abort(),timeout);try{const r=await fetcher(url,{...options,redirect:'manual',signal:controller.signal});if(r.status>=300&&r.status<400){await r.body?.cancel();throw new RelayError(502,'NVR redirected the request. Check the configured protocol and port.','redirect')}return r}catch(e){if(e instanceof RelayError)throw e;throw new RelayError(502,e.name==='AbortError'?'NVR did not respond before the timeout.':'The hosted relay could not connect to the NVR. Check DDNS, forwarding, or certificate trust.','upstream')}finally{clearTimeout(timer);if(disconnect)signal.removeEventListener('abort',disconnect)}}
async function readLimited(response,limit=1048576){const reader=response.body?.getReader();if(!reader)throw new RelayError(502,'NVR returned an empty response.','format');const chunks=[];let size=0;const timer=setTimeout(()=>reader.cancel(),12000);try{while(true){const r=await reader.read();if(r.done)break;size+=r.value.byteLength;if(size>limit){await reader.cancel();throw new RelayError(502,'NVR response exceeded the limit.','format')}chunks.push(r.value)}const all=new Uint8Array(size);let at=0;for(const b of chunks){all.set(b,at);at+=b.length}return all}finally{clearTimeout(timer);reader.releaseLock()}}
async function command(env,cmd,param,token,fetcher){const u=new URL('/cgi-bin/api.cgi',origin(env));u.searchParams.set('cmd',cmd);if(token)u.searchParams.set('token',token);const r=await upstream(u.toString(),{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify([{cmd,action:0,param}])},fetcher);if(!r.ok){await r.body?.cancel();throw new RelayError(502,'NVR returned HTTP '+r.status+'.','upstream')}let data;try{data=JSON.parse(decoder.decode(await readLimited(r)))}catch(e){if(e instanceof RelayError)throw e;throw new RelayError(502,'NVR response was not Reolink API JSON.','format')}const row=Array.isArray(data)?data[0]:null;if(!row||typeof row.code!=='number')throw new RelayError(502,'NVR returned an unrecognised API response.','format');if(row.code!==0){const n=Number(row.error?.rspCode);throw new RelayError(cmd==='Login'?401:400,(cmd==='Login'?'NVR rejected the login':'NVR rejected '+cmd)+(Number.isFinite(n)?' (code '+n+')':'')+'.','nvr',n)}return row.value||{}}
function channel(value){const c=Number(value);if(!Number.isInteger(c)||c<0||c>127)throw new RelayError(400,'Invalid camera channel.');return c}
function quality(value){if(!['main','sub'].includes(value))throw new RelayError(400,'Choose main or sub stream.');return value}
function validateTime(t){if(!t||!['year','mon','day','hour','min','sec'].every(k=>Number.isInteger(t[k])))throw new RelayError(400,'Invalid recording time.');if(t.year<2000||t.year>2200||t.mon<1||t.mon>12||t.day<1||t.day>31||t.hour<0||t.hour>23||t.min<0||t.min>59||t.sec<0||t.sec>59)throw new RelayError(400,'Invalid recording time.');return{year:t.year,mon:t.mon,day:t.day,hour:t.hour,min:t.min,sec:t.sec}}
async function openFlv(url,stream,signal,fetcher){
 const response=await upstream(url.toString(),{headers:{Accept:'video/x-flv,*/*'},signal},fetcher,15000);
 return streamFlv(response,stream,signal);
}
async function streamFlv(response,stream,signal){
 if(!response.ok){
  await response.body?.cancel();
  throw new RelayError(502,'NVR video endpoint returned HTTP '+response.status+'.','stream');
 }
 const reader=response.body?.getReader();
 if(!reader)throw new RelayError(502,'NVR returned no video data.','stream');
 const detach=()=>signal?.removeEventListener('abort',abort);
 const cancel=reason=>{
  detach();
  return reader.cancel(reason);
 };
 function abort(){void cancel().catch(()=>{});}
 if(signal?.aborted)abort();
 else signal?.addEventListener('abort',abort,{once:true});
 async function readPrefix(){
  const chunks=[];
  let length=0;
  while(length<3){
   const part=await reader.read();
   if(part.done)break;
   chunks.push(part.value);
   length+=part.value.length;
  }
  const bytes=new Uint8Array(length);
  let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}
  return bytes;
 }
 let prefix;
 let timer;
 try{
  prefix=await Promise.race([readPrefix(),new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(new RelayError(504,'NVR returned no video bytes within 15 seconds.','stream-timeout')),15000);
  })]);
 }catch(error){
  await cancel().catch(()=>{});
  throw error;
 }finally{
  clearTimeout(timer);
 }
 if(prefix[0]!==70||prefix[1]!==76||prefix[2]!==86){
  await cancel();
  if(!stream)throw new RelayError(502,'The NVR time jump did not return FLV video.','recording');
  throw new RelayError(502,'NVR did not return an FLV feed for this stream.','stream');
 }
 const body=new ReadableStream({
  start(controller){controller.enqueue(prefix)},
  async pull(controller){
   try{
    const part=await reader.read();
    if(part.done){detach();controller.close();}
    else controller.enqueue(part.value);
   }catch{
    detach();
    controller.error(new Error('NVR stream interrupted.'));
   }
  },
  cancel
 });
 return new Response(body,{headers:{'Content-Type':'video/x-flv','Cache-Control':'no-store, no-transform','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Accel-Buffering':'no',...(stream?{'X-AmberSight-Stream':stream}:{})}});
}
async function serveRecording(request,url,env,fetcher){
 const media=await unseal(url.searchParams.get('ticket'),request,env,'recording');
 if(typeof media?.token!=='string'||(!media.seek&&typeof media.source!=='string')){
  throw new RelayError(401,'Reopen the recording to renew its playback link.','recording');
 }
 const upstreamUrl=new URL('/cgi-bin/api.cgi',origin(env));
 upstreamUrl.search=media.seek
  ?new URLSearchParams({cmd:'Playback',channel:String(media.seek.channel),start:media.seek.start,
   type:media.seek.stream==='sub'?'1':'0',seek:String(media.seek.offset),
   playbackTime:media.seek.start,token:media.token})
  :new URLSearchParams({cmd:'Download',source:media.source,output:'recording.mp4',token:media.token});
 const range=media.seek?null:request.headers.get('Range');
 if(range&&!/^bytes=(?:\d+-\d*|-\d+)$/.test(range))return new Response(null,{status:416});
 const remote=await upstream(upstreamUrl.toString(),{
  signal:request.signal,
  headers:{Accept:media.seek?'video/x-flv,application/octet-stream,*/*':'video/mp4,application/octet-stream',...(range?{Range:range}:{})},
 },fetcher,20000);
 const headers={...JSON_HEADERS,'Cache-Control':'no-store, no-transform'};
 const contentRange=remote.headers.get('Content-Range');
 if(remote.status===416){
  await remote.body?.cancel();
  return new Response(null,{status:416,headers:{...headers,...(contentRange?{'Content-Range':contentRange}:{})}});
 }
 if(!remote.ok){
  await remote.body?.cancel();
  throw new RelayError(502,'NVR '+(media.seek?'time jump':'recording download')+' returned HTTP '+remote.status+'.','recording');
 }
 if(media.seek)return streamFlv(remote,null,request.signal);
 const type=remote.headers.get('Content-Type')?.split(';')[0].trim();
 if(!remote.body||!['video/mp4','application/octet-stream'].includes(type)||(remote.status===206&&!contentRange)){
  await remote.body?.cancel();
  throw new RelayError(502,'The NVR did not return an MP4 recording.','recording');
 }
 headers['Content-Type']='video/mp4';
 for(const name of ['Content-Length','Content-Range','Accept-Ranges']){
  const value=remote.headers.get(name);
  if(value)headers[name]=value;
 }
 return new Response(remote.body,{status:remote.status,headers});
}

const ARCHIVE_ID=/^[a-zA-Z0-9_-]{1,128}$/;
const ARCHIVE_PROVIDERS={onedrive:'OneDrive',smb:'SMB / NAS',nfs:'NFS / NAS',ftp:'FTP',ftps:'FTPS',nas:'NAS'};

async function archiveFetch(request,url,env,fetcher){
 if(request.method!=='GET')throw new RelayError(405,'Archive access requires GET.','archive');
 const route=url.pathname.slice('/api/archive/'.length);
 const configured=Boolean(env.ARCHIVE_ORIGIN&&env.ARCHIVE_TOKEN);
 const provider=Object.hasOwn(ARCHIVE_PROVIDERS,env.ARCHIVE_PROVIDER)?ARCHIVE_PROVIDERS[env.ARCHIVE_PROVIDER]:'External archive';
 if(route==='status')return json({configured,provider});
 if(!['catalog','media','clip'].includes(route))throw new RelayError(404,'Archive route not found.','archive');
 if(!configured)throw new RelayError(503,'No backup storage is connected.','archive');
 const target=new URL(env.ARCHIVE_ORIGIN);
 if(target.protocol!=='https:'||target.username||target.password||target.pathname!=='/'||target.search||target.hash){
  throw new RelayError(503,'The archive connector needs an HTTPS origin.','archive');
 }
 target.pathname='/v1/'+route;
 const headers={Authorization:'Bearer '+env.ARCHIVE_TOKEN};
 if(route==='catalog'){
  const date=url.searchParams.get('date');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date||'')||!Number.isFinite(Date.parse(date))){
   throw new RelayError(400,'Choose a valid recording date.','archive');
  }
  target.searchParams.set('date',date);
  headers.Accept='application/json';
 }else{
  const id=url.searchParams.get('id');
  if(!ARCHIVE_ID.test(id||''))throw new RelayError(400,'Invalid archive recording ID.','archive');
  target.searchParams.set('id',id);
  headers.Accept='video/mp4, application/octet-stream';
  const range=request.headers.get('Range');
  if(range){
   if(!/^bytes=(?:\d+-\d*|-\d+)$/.test(range))return new Response(null,{status:416});
   headers.Range=range;
  }
  if(route==='clip'){
   const offset=url.searchParams.get('offset');
   if(!/^\d{1,4}$/.test(offset||'')||Number(offset)>=3600)throw new RelayError(400,'Invalid clip start time.','archive');
   target.searchParams.set('offset',offset);
   const duration=url.searchParams.get('duration')??'300';
   if(!/^\d{1,4}$/.test(duration)||Number(duration)<1||Number(offset)+Number(duration)>3600)
    throw new RelayError(400,'Choose a valid time range within this recording hour.','archive');
   target.searchParams.set('duration',duration);
  }
 }
 let response;
 try{
  response=await upstream(target.toString(),{headers,signal:request.signal},fetcher,25000);
 }catch{
  throw new RelayError(502,'Could not reach the archive connector.','archive');
 }
 if(response.status===416&&route!=='catalog'){
  await response.body?.cancel();
  const contentRange=response.headers.get('Content-Range');
  return new Response(null,{status:416,headers:contentRange?{'Content-Range':contentRange}:{}});
 }
 if(!response.ok){
  await response.body?.cancel();
  throw new RelayError(502,'The archive connector returned HTTP '+response.status+'.','archive');
 }
 if(route==='catalog'){
  let data;
  try{data=JSON.parse(decoder.decode(await readLimited(response)));}
  catch{throw new RelayError(502,'The archive connector returned an invalid catalogue.','archive');}
  if(!Array.isArray(data?.recordings))throw new RelayError(502,'The archive catalogue has no recording list.','archive');
  const recordings=data.recordings.filter(item=>item&&
   typeof item.id==='string'&&ARCHIVE_ID.test(item.id)&&
   typeof item.cameraId==='string'&&ARCHIVE_ID.test(item.cameraId)&&typeof item.cameraName==='string'&&
   typeof item.start==='string'&&Number.isFinite(Date.parse(item.start))&&
   Number.isFinite(item.duration)&&item.duration>0&&item.duration<=3600
  ).map(({id,cameraId,cameraName,start,duration})=>({id,cameraId,cameraName:cameraName.slice(0,100),start,duration}));
  return json({recordings});
 }
 const type=response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
 if(!response.body||!['video/mp4','application/octet-stream'].includes(type)||
    (response.status===206&&!response.headers.get('Content-Range'))){
  await response.body?.cancel();
  throw new RelayError(502,'The archive did not return a playable MP4 file.','archive');
 }
 const output={...JSON_HEADERS,'Content-Type':'video/mp4','Cache-Control':'no-store, no-transform'};
 for(const name of ['Accept-Ranges','Content-Range','Content-Length']){
  const value=response.headers.get(name);
  if(value)output[name]=value;
 }
 if(route==='clip')output['Content-Disposition']='attachment; filename="ambersight-clip.mp4"';
 return new Response(response.body,{status:response.status,headers:output});
}

const BACKUP_FOLDER = 'Documents/Backups/CCTV';
const MS_TOKEN = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const GRAPH = 'https://graph.microsoft.com/v1.0/';
const BACKUP_SCOPE = 'https://graph.microsoft.com/Files.ReadWrite offline_access';
const BACKUP_TOKEN_LIMIT = 32768;
function backupConfigured(env) {
 return /^[0-9a-f]{64}$/i.test(env.BACKUP_SEAL_KEY||'')&&
  /^[0-9a-f-]{36}$/i.test(env.RCLONE_ONEDRIVE_CLIENT_ID||'')&&
  Boolean(env.RCLONE_ONEDRIVE_CLIENT_SECRET&&env.ONEDRIVE_BACKUP_FOLDER_LINK);
}
function requireBackupConfig(env){
 if(!backupConfigured(env))throw new RelayError(503,'OneDrive backup is not configured on the hosted server.','backup-config');
}
async function backupKey(env){
 requireBackupConfig(env);
 return crypto.subtle.importKey('raw',Uint8Array.from(env.BACKUP_SEAL_KEY.match(/../g),x=>parseInt(x,16)),{name:'AES-GCM'},false,['encrypt','decrypt']);
}
function backupAAD(owner){return encoder.encode('ambersight-onedrive-rclone-v1:'+owner);}
async function sealBackup(connection,owner,env){
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const ct=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:backupAAD(owner)},await backupKey(env),encoder.encode(JSON.stringify(connection)));
 return b64(iv)+'.'+b64(new Uint8Array(ct));
}
async function unsealBackup(raw,owner,env){
 if(!backupConfigured(env)||typeof raw!=='string'||raw.length>100000)return null;
 try{
  const [iv,ct,extra]=raw.split('.');
  if(extra!==undefined)return null;
  const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(iv),additionalData:backupAAD(owner)},await backupKey(env),unb64(ct));
  const data=JSON.parse(decoder.decode(bytes));
  return data.method==='rclone'&&typeof data.refreshToken==='string'&&typeof data.folderId==='string'&&typeof data.driveId==='string'?data:null;
 }catch{return null;}
}
function validToken(value){
 return typeof value==='string'&&value.length>0&&value.length<=BACKUP_TOKEN_LIMIT&&!/[\x00-\x1f\x7f]/.test(value);
}
function parseRcloneToken(raw){
 let parsed;try{if(typeof raw!=='string'||raw.length>70000)throw Error();parsed=JSON.parse(raw.trim());}catch{throw new RelayError(400,'Paste the complete connection token copied by PowerShell.','onedrive');}
 if(!validToken(parsed?.access_token)||!validToken(parsed?.refresh_token))throw new RelayError(400,'Paste the complete connection token copied by PowerShell.','onedrive');
 return parsed.refresh_token;
}
async function microsoftJson(response){
 try{return JSON.parse(decoder.decode(await readLimited(response,65536)));}
 catch{throw new RelayError(502,'Microsoft returned an unreadable response. Retry the connection.','onedrive');}
}
async function refreshMicrosoft(env,token,fetcher){
 requireBackupConfig(env);
 const response=await fetcher(MS_TOKEN,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
  headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({
   grant_type:'refresh_token',client_id:env.RCLONE_ONEDRIVE_CLIENT_ID,client_secret:env.RCLONE_ONEDRIVE_CLIENT_SECRET,
   refresh_token:token,scope:BACKUP_SCOPE
  })});
 const result=await microsoftJson(response);
 if(!response.ok||!validToken(result.access_token)){
  const detail=result.error==='invalid_grant'||result.error==='interaction_required'?'Microsoft access expired. Run the PowerShell sign-in again.':
   result.error==='invalid_client'?'Microsoft rejected the shared rclone sign-in.':'Microsoft could not renew access. Retry or reconnect OneDrive.';
  throw new RelayError(400,detail,'onedrive');
 }
 return {accessToken:result.access_token,refreshToken:validToken(result.refresh_token)?result.refresh_token:token};
}
async function graphJson(path,token,fetcher){
 const response=await fetcher(GRAPH+path,{headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(15000)});
 return {ok:response.ok,data:await microsoftJson(response)};
}
async function resolveBackupFolder(env,token,fetcher){
 const owner=await graphJson('me/drive?$select=id,driveType',token,fetcher);
 if(!owner.ok||owner.data.driveType!=='personal'||typeof owner.data.id!=='string')throw new RelayError(400,'Sign in with your personal Microsoft account.','onedrive-folder');
 let link;try{link=new URL(env.ONEDRIVE_BACKUP_FOLDER_LINK);}catch{}
 if(!link||link.protocol!=='https:'||!['1drv.ms','onedrive.live.com','onedrive.com'].includes(link.hostname)||link.username||link.password)
  throw new RelayError(503,'The configured CCTV folder link is invalid.','backup-config');
 const driveId=owner.data.id;
 const share='u!'+b64(encoder.encode(env.ONEDRIVE_BACKUP_FOLDER_LINK));
 const query='?$select=id,name,folder,parentReference';
 const byLink=await graphJson('shares/'+share+'/driveItem'+query,token,fetcher);
 const path=BACKUP_FOLDER.split('/').map(encodeURIComponent).join('/');
 const byPath=await graphJson('me/drive/root:/'+path+query,token,fetcher);
 const folder=byPath.data;
 if(!byPath.ok||!folder.folder||folder.name!=='CCTV'||typeof folder.id!=='string'||folder.parentReference?.driveId?.toLowerCase()!==driveId.toLowerCase())
  throw new RelayError(400,'Could not find Documents/Backups/CCTV in your personal OneDrive. Check the account and folder.','onedrive-folder');
 if(byLink.ok){
  if(!byLink.data.folder||byLink.data.id!==folder.id||byLink.data.parentReference?.driveId?.toLowerCase()!==driveId.toLowerCase())
   throw new RelayError(400,'The Microsoft account or folder does not match your CCTV link.','onedrive-folder');
 }else if(!env.ONEDRIVE_EXPECTED_DRIVE_ID||driveId.toLowerCase()!==env.ONEDRIVE_EXPECTED_DRIVE_ID.toLowerCase()){
  throw new RelayError(400,'Could not verify the supplied CCTV folder link.','onedrive-folder');
 }
 return {driveId,folderId:folder.id};
}
async function backupRoute(request,url,env,fetcher) {
 const owner=identity(request);
 const action=url.pathname.slice('/api/backup/'.length);
 if(!env.DB)throw new RelayError(503,'The backup connection database is not available.','backup-config');
 if(action==='status'&&request.method==='GET'){
  const row=await env.DB.prepare('SELECT encrypted_connection, updated_at FROM archive_onedrive_connection WHERE owner_id = ?').bind(owner).first();
  const connection=await unsealBackup(row?.encrypted_connection,owner,env);
  return json({configured:backupConfigured(env),connected:Boolean(connection?.refreshToken),folder:BACKUP_FOLDER,
   updatedAt:connection?row.updated_at:null,automaticBackup:false});
 }
 if(request.method!=='POST')throw new RelayError(405,'Backup setup requires POST.','backup');
 if(action==='onedrive/connect'){
  requireBackupConfig(env);
  const {token}=await body(request,80000);
  const rawRefresh=parseRcloneToken(token);
  const renewed=await refreshMicrosoft(env,rawRefresh,fetcher);
  const folder=await resolveBackupFolder(env,renewed.accessToken,fetcher);
  const connection=await sealBackup({method:'rclone',refreshToken:renewed.refreshToken,...folder},owner,env);
  const saved=await env.DB.prepare('INSERT INTO archive_onedrive_connection (owner_id,encrypted_connection,updated_at) VALUES (?,?,?) ON CONFLICT(owner_id) DO UPDATE SET encrypted_connection=excluded.encrypted_connection,updated_at=excluded.updated_at').bind(owner,connection,Date.now()).run();
  if(!saved.success)throw new RelayError(503,'Could not save the encrypted connection. Retry the connection.','backup-config');
  return json({configured:true,connected:true,folder:BACKUP_FOLDER,automaticBackup:false});
 }
 if(action==='onedrive/disconnect'){
  await env.DB.prepare('DELETE FROM archive_onedrive_connection WHERE owner_id = ?').bind(owner).run();
  return json({configured:backupConfigured(env),connected:false,folder:BACKUP_FOLDER,automaticBackup:false});
 }
 if(action==='source-test'){
  const active=await session(request,env);
  const data=await body(request);
  const ch=channel(data.channel);
  const day=typeof data.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(data.date)?data.date:null;
  if(!day||!Number.isFinite(Date.parse(day+'T00:00:00Z')))throw new RelayError(400,'Choose a completed recording date.','backup-source');
  const [year,mon,dayNum]=day.split('-').map(Number);
  const localDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).reduce((o,v)=>(o[v.type]=v.value,o),{});
  if(day>=localDay.year+'-'+localDay.month+'-'+localDay.day)throw new RelayError(400,'Choose yesterday or an earlier date to test a completed recording.','backup-source');
  let enc={};
  try{const value=await command(env,'GetEnc',{channel:ch},active.token,fetcher);enc=value.Enc?.mainStream||{};}catch{}
  const result=await command(env,'Search',{Search:{channel:ch,onlyStatus:0,streamType:'main',
   StartTime:{year,mon,day:dayNum,hour:0,min:0,sec:0},EndTime:{year,mon,day:dayNum,hour:23,min:59,sec:59}}},active.token,fetcher);
  const files=result.SearchResult?.File;
  const file=Array.isArray(files)?files.find(f=>typeof f?.name==='string'&&f.name&&f.name.length<=1024&&f.StartTime&&f.EndTime):null;
  if(!file)throw new RelayError(404,'No completed Clear recordings were found for this camera and date.','backup-source');
  const download=new URL('/cgi-bin/api.cgi',origin(env));
  download.search=new URLSearchParams({cmd:'Download',source:file.name,output:'recording.mp4',token:active.token});
  const started=Date.now();
  const sampleSize=1024*1024;
  const response=await upstream(download.toString(),{headers:{Accept:'video/mp4, application/octet-stream',Range:'bytes=0-'+(sampleSize-1)},signal:request.signal},fetcher,20000);
  const type=response.headers.get('Content-Type')?.split(';')[0].trim();
  const range=/^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range')||'');
  const total=range?Number(range[2]):Number(response.headers.get('Content-Length')||0);
  const expected=Math.min(sampleSize,total);
  let supported=response.status===206&&Boolean(range)&&Number(range[1])===expected-1&&total>32&&['video/mp4','application/octet-stream'].includes(type);
  let sampledBytes=0;
  if(supported){
   const sample=await readLimited(response,sampleSize);
   sampledBytes=sample.byteLength;
   supported=sampledBytes===expected&&String.fromCharCode(...sample.subarray(4,8))==='ftyp';
  }else await response.body?.cancel();
  const elapsedMs=Math.max(1,Date.now()-started);
  const dimensions=Number.isFinite(Number(enc.width))&&Number.isFinite(Number(enc.height))&&Number(enc.width)>0&&Number(enc.height)>0?
   Number(enc.width)+' × '+Number(enc.height):typeof enc.size==='string'?enc.size.slice(0,80):null;
  const start=typeof file.StartTime==='object'?file.StartTime:null,end=typeof file.EndTime==='object'?file.EndTime:null;
  return json({channel:ch,quality:'Clear',resolution:dimensions,codec:typeof enc.vType==='string'?enc.vType.slice(0,20):null,
   fps:Number(enc.frameRate)||null,bitrateKbps:Number(enc.bitRate)||null,recordingFound:true,
   start,end,fileBytes:Number.isSafeInteger(total)&&total>0?total:null,resumable:supported,elapsedMs,
   sampledBytes,sampleMbps:supported?sampledBytes*8/elapsedMs/1000:null,
   message:supported?'The NVR supports byte-range access to an original Clear recording. No footage was uploaded.':
    'Original file found, but byte-range downloads could not be verified. Automatic backup is not ready.'});
 }
 throw new RelayError(404,'Backup setup route not found.','backup');
}

export async function handleApi(request,env,fetcher=fetch){const url=new URL(request.url);checkOrigin(request);const path=url.pathname;
 // Read-only connectivity check. Access is still restricted by the private Sites gate.
 if(path==='/api/relay/health'&&request.method==='GET'){try{const r=await upstream(new URL('/',origin(env)).toString(),{method:'GET'},fetcher,8000);const status=r.status;const bytes=await readLimited(r,2097152);const text=decoder.decode(bytes);return json({reachable:status===200&&/reolink/i.test(text),status,relay:true})}catch(e){return json({reachable:false,relay:true,error:e instanceof RelayError?e.message:'Connectivity check failed.'},502)}}
 identity(request);
 if(path.startsWith('/api/archive/'))return archiveFetch(request,url,env,fetcher);
 if(path.startsWith('/api/backup/'))return backupRoute(request,url,env,fetcher);
 if(path==='/api/relay/config'&&request.method==='GET'){const u=new URL(origin(env));return json({origin:u.origin,host:u.hostname,protocol:u.protocol.slice(0,-1),port:u.port||({http:80,https:443})[u.protocol.slice(0,-1)],relay:true,rtmpPort:Number(env.NVR_RTMP_PORT||1935),transport:u.protocol==='http:'?'HTTP from relay to NVR':'HTTPS from relay to NVR'})}
 if(path==='/api/relay/login'&&request.method==='POST'){
  await key(env);
  const d=await body(request);
  if(typeof d.username!=='string'||!d.username.trim()||d.username.length>128||typeof d.password!=='string'||!d.password||d.password.length>512)throw new RelayError(400,'Enter your NVR username and password.');
  const {account,response}=await authenticate(request,env,d.username.trim(),d.password,fetcher);
  const cookie=d.remember===true?await seal({...account,exp:Date.now()+REMEMBER_SECONDS*1000},env,'remember'):null;
  return json(cookie?{...response,rememberedConnection:cookie}:response,200,cookie?rememberedCookie(cookie,REMEMBER_SECONDS):{});
 }
 if(path==='/api/relay/restore'&&request.method==='POST'){
  const cookie=rememberedValue(request);
  const {rememberedConnection}=await body(request);
  const backup=typeof rememberedConnection==='string'?rememberedConnection:null;
  if(!cookie&&!backup)return json({authenticated:false});
  const saved=await unseal(cookie,request,env,'remember')||
   await unseal(backup,request,env,'remember');
  if(typeof saved?.username!=='string'||typeof saved?.password!=='string'){
   return json({authenticated:false},200,rememberedCookie('',0));
  }
  try{
   const {response}=await authenticate(request,env,saved.username,saved.password,fetcher);
   return json({...response,username:saved.username});
  }catch(error){
   if(error instanceof RelayError&&error.status===401&&error.kind==='nvr'){
    return json({error:'The NVR rejected the saved connection. Sign in again.',kind:'saved-login'},401,rememberedCookie('',0));
   }
   throw error;
  }
 }
 if(path==='/api/relay/logout'&&request.method==='POST'){
  const active=await unseal(request.headers.get('X-NVR-Session'),request,env);
  if(typeof active?.token==='string'){
   try{await command(env,'Logout',{},active.token,fetcher)}catch{}
  }
  return json({signedOut:true},200,rememberedCookie('',0));
 }
 if(path==='/api/relay/recording'&&request.method==='GET')return serveRecording(request,url,env,fetcher);
 const s=await session(request,env);
 if(path==='/api/relay/recording'&&request.method==='POST'){
  const {source,seek}=await body(request);
  let recording;
  if(seek){
   if(seek.channel==null||typeof seek.start!=='string'||!/^\d{14}$/.test(seek.start)||
      !Number.isInteger(seek.offset)||seek.offset<0||seek.offset>86400){
    throw new RelayError(400,'Invalid NVR recording position.','recording');
   }
   recording={seek:{channel:channel(seek.channel),start:seek.start,stream:quality(seek.stream),offset:seek.offset}};
  }else{
   if(typeof source!=='string'||!source||source.length>1024||/[\r\n\0]/.test(source)){
    throw new RelayError(400,'Missing or invalid NVR recording filename.','recording');
   }
   recording={source};
  }
  const ticket=await seal({sub:s.sub,origin:s.origin,token:s.token,...recording,exp:s.exp},env,'recording');
  return json({url:'/api/relay/recording?'+new URLSearchParams({ticket})});
 }
 if(path==='/api/relay/command'&&request.method==='POST'){const d=await body(request);const allowed=new Set(['GetDevInfo','GetChannelstatus','GetNetPort','GetEnc','Search']);if(!allowed.has(d.cmd))throw new RelayError(400,'This command is not allowed.');let param={};if(d.cmd==='GetEnc')param={channel:channel(d.param?.channel)};if(d.cmd==='Search'){const q=d.param?.Search;param={Search:{channel:channel(q?.channel),onlyStatus:0,streamType:quality(q?.streamType),StartTime:validateTime(q?.StartTime),EndTime:validateTime(q?.EndTime)}}}try{
  return json({value:await command(env,d.cmd,param,s.token,fetcher)});
 }catch(error){
  if(!(error instanceof RelayError)||error.nvrCode!==-6)throw error;
 }
 const renewal=await authenticate(request,env,s.username,s.password,fetcher);
 try{
  return json({value:await command(env,d.cmd,param,renewal.token,fetcher),...renewal.response});
 }catch(error){
  if(error instanceof RelayError&&error.nvrCode===-6){
   throw new RelayError(502,'The NVR rejected a fresh login token. Try Reconnect or close other Reolink sessions and try again.','nvr-session',-6);
  }
  throw error;
 }
 }
 if(path==='/api/relay/snapshot'&&request.method==='GET'){const ch=channel(url.searchParams.get('channel'));const stream=quality(url.searchParams.get('stream')||'main');const u=new URL('/cgi-bin/api.cgi',origin(env));u.search=new URLSearchParams({cmd:'Snap',channel:String(ch),snapType:stream,token:s.token,rs:String(Date.now())});const r=await upstream(u.toString(),{},fetcher);if(!r.ok||!r.headers.get('Content-Type')?.startsWith('image/')){await r.body?.cancel();throw new RelayError(502,'NVR did not return a snapshot image.','snapshot')}return new Response(await readLimited(r,12582912),{headers:{...JSON_HEADERS,'Content-Type':r.headers.get('Content-Type')}})}
 if(path==='/api/relay/stream'&&request.method==='GET'){
  const ch=channel(url.searchParams.get('channel'));
  const filename=url.searchParams.get('recording');
  const stamp=url.searchParams.get('start');
  const recorded=filename!==null||stamp!==null;
  const profile=url.searchParams.get('stream')||'main';
  const stream=profile==='ext'&&!recorded?profile:quality(profile);
  const rt=Number(url.searchParams.get('rtmpPort')||env.NVR_RTMP_PORT||1935);
  if(!Number.isInteger(rt)||rt<1||rt>65535)throw new RelayError(400,'Invalid RTMP service port.');
  if(filename&&(filename.length>1024||/[\r\n\0]/.test(filename)))throw new RelayError(400,'Invalid recording name.');
  if(stamp!==null&&!/^\d{14}$/.test(stamp))throw new RelayError(400,'Invalid recording start time.');
  if(recorded&&!stamp&&!filename)throw new RelayError(400,'Missing recording start time.');
  const u=new URL('/flv',origin(env));
  u.search=new URLSearchParams({port:String(rt),app:'bcs',stream:recorded?'playback.bcs':`channel${ch}_${stream}.bcs`,...(recorded?{channel:String(ch),type:stream==='main'?'0':'1',start:stamp||filename,seek:'0'}:{})});
  u.searchParams.set('token',s.token);
  try{
   return await openFlv(u,stream,request.signal,fetcher);
  }catch(error){
   if(request.signal.aborted||!(error instanceof RelayError)||error.kind!=='stream')throw error;
  }
  u.searchParams.delete('token');
  u.searchParams.set('user',s.username);
  u.searchParams.set('password',s.password);
  try{
   return await openFlv(u,stream,request.signal,fetcher);
  }catch(error){
   if(!stamp||!filename||stamp===filename||request.signal.aborted||!(error instanceof RelayError)||error.kind!=='stream')throw error;
  }
  u.searchParams.set('start',filename);
  return openFlv(u,stream,request.signal,fetcher);
 }
 throw new RelayError(404,'Relay route not found.');
}
export async function relayFetch(request,env,fetcher=fetch){try{return await handleApi(request,env,fetcher)}catch(e){if(e instanceof RelayError)return json({error:e.message,kind:e.kind},e.status);return json({error:'The relay could not complete this request.','kind':'internal'},500)}}
export default{async fetch(request,env){const u=new URL(request.url);if(u.pathname.startsWith('/api/'))return relayFetch(request,env);if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405});const asset=ASSETS[u.pathname==='/'?'/index.html':u.pathname];if(!asset)return new Response('Not found',{status:404});const bytes=Uint8Array.from(atob(asset.data),c=>c.charCodeAt(0));return new Response(request.method==='HEAD'?null:bytes,{headers:{'Content-Type':asset.type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Permissions-Policy':'camera=(), microphone=(), geolocation=()','X-Frame-Options':'SAMEORIGIN'}})}};
