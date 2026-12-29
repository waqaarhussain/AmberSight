import{test}from'node:test';import assert from'node:assert/strict';import{relayFetch,inspectTestMp4,sampleRecordedFlv}from'../worker/index.js';
const env={NVR_ORIGIN:'http://nvr.example:1002',NVR_SESSION_SECRET:'ab'.repeat(32),NVR_RTMP_PORT:'1001'};
function req(path,{method='GET',body,session,user='owner',origin='https://app.example'}={}){return new Request('https://app.example'+path,{method,headers:{...(user?{'oai-authenticated-user-id':user}:{}),Origin:origin,...(session?{'X-NVR-Session':session}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})})}
const apiResponse=value=>new Response(JSON.stringify([{code:0,value}]),{headers:{'Content-Type':'application/json'}});
async function login(fetcher=async()=>apiResponse({Token:{name:'upstream-token',leaseTime:3600}})){const r=await relayFetch(req('/api/relay/login',{method:'POST',body:{username:'admin',password:'test-password'}}),env,fetcher);assert.equal(r.status,200);return(await r.json()).session}
test('requires site identity and rejects cross-site requests before forwarding',async()=>{let count=0;const fetcher=async()=>{count++;return apiResponse({})};const a=await relayFetch(req('/api/relay/login',{method:'POST',body:{},user:''}),env,fetcher);assert.equal(a.status,401);const b=await relayFetch(req('/api/relay/login',{method:'POST',body:{},origin:'https://other.example'}),env,fetcher);assert.equal(b.status,403);assert.equal(count,0)});
test('relay login uses configured origin, encrypts credentials and binds session to identity',async()=>{let called;const sealed=await login(async(url,o)=>{called={url,o};return apiResponse({Token:{name:'upstream-token'}})});assert.ok(called.url.startsWith(env.NVR_ORIGIN+'/cgi-bin/api.cgi'));assert.equal(JSON.parse(called.o.body)[0].param.User.password,'test-password');assert.equal(called.o.redirect,'manual');assert.ok(!sealed.includes('test-password'));assert.ok(!sealed.includes('upstream-token'));const wrong=await relayFetch(req('/api/relay/command',{method:'POST',session:sealed,user:'other-user',body:{cmd:'GetDevInfo'}}),env,()=>{throw Error('must not forward')});assert.equal(wrong.status,401)});
test('read-only commands are allowlisted and user target injection is ignored',async()=>{const session=await login();let url;const read=await relayFetch(req('/api/relay/command',{method:'POST',session,body:{cmd:'GetDevInfo',origin:'http://other.example'}}),env,async u=>{url=u;return apiResponse({DevInfo:{model:'RLN8-410'}})});assert.equal(read.status,200);assert.ok(url.startsWith(env.NVR_ORIGIN+'/'));const denied=await relayFetch(req('/api/relay/command',{method:'POST',session,body:{cmd:'Reboot'}}),env,()=>{throw Error('must not run')});assert.equal(denied.status,400)});
test('session tampering, key changes and destination changes invalidate authentication',async()=>{const session=await login();for(const [token,config]of [[session.slice(0,-3)+'zzz',env],[session,{...env,NVR_SESSION_SECRET:'cd'.repeat(32)}],[session,{...env,NVR_ORIGIN:'http://different.example:1002'}]]){const r=await relayFetch(req('/api/relay/command',{method:'POST',session:token,body:{cmd:'GetDevInfo'}}),config,()=>{throw Error('must not run')});assert.equal(r.status,401)}});
test('NVR rejection is not reported as authenticated, and secrets are not echoed',async()=>{const r=await relayFetch(req('/api/relay/login',{method:'POST',body:{username:'admin',password:'test-password'}}),env,async()=>new Response('[{"code":1,"error":{"rspCode":-7,"detail":"test-password"}}]'));assert.equal(r.status,401);const text=await r.text();assert.ok(!text.includes('test-password'));assert.ok(!text.includes('session'))});
test('upstream redirects are refused without leaking credentials',async()=>{const r=await relayFetch(req('/api/relay/login',{method:'POST',body:{username:'admin',password:'test-password'}}),env,async()=>new Response(null,{status:302,headers:{Location:'https://different.example'}}));assert.equal(r.status,502);assert.match(await r.text(),/redirect/i)});
test('main stream is relayed unchanged, including split FLV header chunks',async()=>{const session=await login();let called;const payload=new Uint8Array([70,76,86,1,5,0,0,0,9,0,0,0,0]);const r=await relayFetch(req('/api/relay/stream?channel=2&stream=main&rtmpPort=1001',{session}),env,async(url,o)=>{called={url,o};return new Response(new ReadableStream({start(c){c.enqueue(payload.slice(0,1));c.enqueue(payload.slice(1,2));c.enqueue(payload.slice(2));c.close()}}))});assert.equal(r.status,200);assert.deepEqual(new Uint8Array(await r.arrayBuffer()),payload);const u=new URL(called.url);assert.equal(u.origin,env.NVR_ORIGIN);assert.equal(u.searchParams.get('stream'),'channel2_main.bcs');assert.equal(u.searchParams.get('port'),'1001');assert.equal(r.headers.get('X-AmberSight-Stream'),'main');assert.match(r.headers.get('Cache-Control'),/no-store/)});
test('HTML and API-error video bodies are refused rather than labelled video',async()=>{const session=await login();const r=await relayFetch(req('/api/relay/stream?channel=0&stream=main',{session}),env,async()=>new Response('<html>Login rejected</html>'));assert.equal(r.status,502);assert.match(await r.text(),/did not return an FLV/)});
test('invalid channels, quality and methods cannot forward arbitrary requests',async()=>{const session=await login();for(const path of ['/api/relay/stream?channel=-1&stream=main','/api/relay/stream?channel=0&stream=unknown','/api/relay/stream?channel=0&stream=main&rtmpPort=90000']){const r=await relayFetch(req(path,{session}),env,()=>{throw Error('must not forward')});assert.equal(r.status,400)}});
test('logout uses only existing upstream token',async()=>{const session=await login();let cmd;const r=await relayFetch(req('/api/relay/logout',{method:'POST',session}),env,async(u,o)=>{cmd=JSON.parse(o.body)[0].cmd;assert.equal(new URL(u).searchParams.get('token'),'upstream-token');return apiResponse({})});assert.equal(r.status,200);assert.equal(cmd,'Logout')});

test('Balanced uses the ext live feed and sends the NVR token without a password', async () => {
 const session = await login();
 const response = await relayFetch(req('/api/relay/stream?channel=0&stream=ext', {session}), env, async address => {
  const url = new URL(address);
  assert.equal(url.searchParams.get('stream'), 'channel0_ext.bcs');
  assert.equal(url.searchParams.get('port'), '1001');
  assert.equal(url.searchParams.get('token'), 'upstream-token');
  assert.equal(url.searchParams.has('password'), false);
  return new Response('FLV sample');
 });
 assert.equal(response.status, 200);
 assert.equal(await response.text(), 'FLV sample');
});

test('Fluent can fall back to legacy authentication after a rejected token request', async () => {
 const session = await login();
 let attempts = 0;
 const response = await relayFetch(req('/api/relay/stream?channel=1&stream=sub', {session}), env, async address => {
  const url = new URL(address);
  assert.equal(url.searchParams.get('stream'), 'channel1_sub.bcs');
  if (++attempts === 1) {
   assert.equal(url.searchParams.get('token'), 'upstream-token');
   return new Response(null, {status: 520});
  }
  assert.equal(url.searchParams.has('token'), false);
  assert.equal(url.searchParams.get('password'), 'test-password');
  return new Response('FLV sample');
 });
 assert.equal(await response.text(), 'FLV sample');
 assert.equal(attempts, 2);
});

test('NVR Fluent playback starts at the selected recording time using the session token', async () => {
 const session=await login();
 const path='/api/relay/stream?channel=1&stream=sub&start=20261212221500';
 const response=await relayFetch(req(path,{session}),env,async address=>{
  const params=new URL(address).searchParams;
  assert.equal(params.get('stream'),'playback.bcs');
  assert.equal(params.get('type'),'1');
  assert.equal(params.get('channel'),'1');
  assert.equal(params.get('start'),'20261212221500');
  assert.equal(params.get('token'),'upstream-token');
  return new Response('FLV from recording');
 });
 assert.equal(response.status,200);
 assert.equal(await response.text(),'FLV from recording');
});

test('NVR playback retries older firmware using the original filename', async () => {
 const session=await login();
 const recording='archive/clip test.vref';
 const query=new URLSearchParams({channel:'0',stream:'main',start:'20261212221500',recording});
 const attempts=[];
 const response=await relayFetch(req('/api/relay/stream?'+query,{session}),env,async address=>{
  const params=new URL(address).searchParams;
  attempts.push([params.get('start'),params.has('token')]);
  assert.equal(params.get('type'),'0');
  return params.get('start')===recording?new Response('FLV archive'):new Response(null,{status:520});
 });
 assert.deepEqual(attempts,[['20261212221500',true],['20261212221500',false],[recording,false]]);
 assert.equal(await response.text(),'FLV archive');
});

test('a new tab can restore a remembered connection and Disconnect expires its cookie', async () => {
 const logins=[];
 const nvr=async(address,options)=>{
  const [{cmd,param}]=JSON.parse(options.body);
  if(cmd==='Login'){
   logins.push(param.User);
   return apiResponse({Token:{name:'upstream-token-'+logins.length}});
  }
  assert.equal(cmd,'Logout');
  assert.equal(new URL(address).searchParams.get('token'),'upstream-token-2');
  return apiResponse({});
 };
 const first=await relayFetch(req('/api/relay/login',{method:'POST',body:{username:'viewer',password:'test-password',remember:true}}),env,nvr);
 const saved=first.headers.get('Set-Cookie');
 assert.match(saved,/^__Host-ambersight-nvr=/);
 assert.match(saved,/Max-Age=2592000; Secure; HttpOnly; SameSite=Strict/);
 assert.ok(!saved.includes('test-password'));
 const restore=req('/api/relay/restore',{method:'POST',body:{}});
 restore.headers.set('Cookie',saved.split(';')[0]);
 const result=await relayFetch(restore,env,nvr);
 assert.equal(result.status,200);
 const restored=await result.json();
 assert.equal(restored.authenticated,true);
 assert.equal(logins.length,2);
 assert.deepEqual(logins[0],logins[1]);
 const signedOut=await relayFetch(req('/api/relay/logout',{method:'POST',session:restored.session}),env,nvr);
 assert.match(signedOut.headers.get('Set-Cookie'),/__Host-ambersight-nvr=; Path=\/; Max-Age=0/);
});

test('a different site identity cannot restore the encrypted NVR login', async () => {
 const first=await relayFetch(req('/api/relay/login',{method:'POST',body:{username:'viewer',password:'test-password',remember:true}}),env,async()=>apiResponse({Token:{name:'private-upstream-token'}}));
 const restore=req('/api/relay/restore',{method:'POST',body:{},user:'other-account'});
 restore.headers.set('Cookie',first.headers.get('Set-Cookie').split(';')[0]);
 const result=await relayFetch(restore,env,()=>{throw Error('Must not reach NVR')});
 assert.deepEqual(await result.json(),{authenticated:false});
 assert.match(result.headers.get('Set-Cookie'),/Max-Age=0/);
});

test('recording playback serves the original NVR file and forwards byte ranges', async () => {
 const session=await login();
 const source='1-0-0-01261213000000-00000';
 const ticketResponse=await relayFetch(req('/api/relay/recording',{method:'POST',session,body:{source}}),env);
 assert.equal(ticketResponse.status,200);
 const {url}=await ticketResponse.json();
 assert.ok(url.startsWith('/api/relay/recording?ticket='));
 assert.ok(!url.includes('upstream-token'));
 const blocked=await relayFetch(req(url,{user:'other-owner'}),env,()=>{throw Error('must not reach NVR')});
 assert.equal(blocked.status,401);
 const stream=req(url);
 stream.headers.set('Range','bytes=0-1');
 const media=await relayFetch(stream,env,async(address,options)=>{
  const target=new URL(address);
  assert.equal(target.origin,env.NVR_ORIGIN);
  assert.equal(target.searchParams.get('cmd'),'Download');
  assert.equal(target.searchParams.get('source'),source);
  assert.equal(target.searchParams.get('token'),'upstream-token');
  assert.equal(options.headers.Range,'bytes=0-1');
  return new Response('mp',{status:206,headers:{'Content-Type':'application/octet-stream','Content-Range':'bytes 0-1/4000','Content-Length':'2'}});
 });
 assert.equal(media.status,206);
 assert.equal(media.headers.get('Content-Type'),'video/mp4');
 assert.equal(media.headers.get('Content-Range'),'bytes 0-1/4000');
 assert.equal(await media.text(),'mp');
});

test('remembered connection can restore after the browser cookie is missing',async()=>{
 const nvr=async()=>apiResponse({Token:{name:'upstream-token'}});
 const original=await relayFetch(req('/api/relay/login',{method:'POST',body:{username:'viewer',password:'test-password',remember:true}}),env,nvr);
 const {rememberedConnection}=await original.json();
 assert.equal(typeof rememberedConnection,'string');
 assert.ok(!rememberedConnection.includes('test-password'));
 const reopen=req('/api/relay/restore',{method:'POST',body:{rememberedConnection}});
 const restored=await relayFetch(reopen,env,nvr);
 assert.equal((await restored.json()).authenticated,true);
 const blocked=await relayFetch(req('/api/relay/restore',{method:'POST',user:'another-owner',body:{rememberedConnection}}),env,()=>{throw Error('must not reach NVR')});
 assert.equal((await blocked.json()).authenticated,false);
});

test('a rejected NVR token is refreshed once and the original command is retried',async()=>{
 const initial=await login();
 const attempted=[];
 const response=await relayFetch(req('/api/relay/command',{method:'POST',session:initial,body:{cmd:'GetChannelstatus'}}),env,async address=>{
  const url=new URL(address);
  attempted.push([url.searchParams.get('cmd'),url.searchParams.get('token')]);
  if(attempted.length===1)return new Response(JSON.stringify([{code:1,error:{rspCode:-6}}]));
  if(attempted.length===2)return apiResponse({Token:{name:'renewed-nvr-token'}});
  return apiResponse({status:[]});
 });
 assert.equal(response.status,200);
 assert.deepEqual(attempted,[['GetChannelstatus','upstream-token'],['Login',null],['GetChannelstatus','renewed-nvr-token']]);
 const refreshed=await response.json();
 assert.ok(refreshed.session);
 assert.deepEqual(refreshed.value,{status:[]});
});

test('a time jump uses the web console Playback parameters with the relay session',async()=>{
 const session=await login();
 const playback={channel:0,start:'20261213000000',stream:'sub',offset:605};
 const issued=await relayFetch(req('/api/relay/recording',{method:'POST',session,body:{seek:playback}}),env);
 assert.equal(issued.status,200);
 const {url}=await issued.json();
 const media=await relayFetch(req(url),env,async address=>{
  const target=new URL(address);
  assert.equal(target.pathname,'/cgi-bin/api.cgi');
  assert.deepEqual(Object.fromEntries(target.searchParams),{
   cmd:'Playback',channel:'0',start:'20261213000000',type:'1',seek:'605',
   playbackTime:'20261213000000',token:'upstream-token'
  });
  return new Response('FLV fixture',{headers:{'Content-Type':'application/octet-stream'}});
 });
 assert.equal(media.status,200);
 assert.equal(media.headers.get('Content-Type'),'video/x-flv');
 assert.equal(await media.text(),'FLV fixture');
});

test('Playback Cloud has a real disconnected state and its routes require site identity',async()=>{
 const status=await relayFetch(req('/api/archive/status'),env);
 assert.deepEqual(await status.json(),{configured:false,provider:'External archive'});
 const noAuth=await relayFetch(req('/api/archive/media?id=a1',{user:''}),env);
 assert.equal(noAuth.status,401);
 const noArchive=await relayFetch(req('/api/archive/catalog?date=2026-12-13'),env);
 assert.equal(noArchive.status,503);
});

test('Playback Cloud lists files and passes a selected fifteen-minute clip to the connector',async()=>{
 const archive={...env,ARCHIVE_ORIGIN:'https://archive.example',ARCHIVE_TOKEN:'archive-secret',ARCHIVE_PROVIDER:'nas'};
 const seen=[];
 const fetcher=async(address,options)=>{
  const url=new URL(address);
  assert.equal(url.origin,archive.ARCHIVE_ORIGIN);
  assert.equal(options.headers.Authorization,'Bearer archive-secret');
  seen.push(url.pathname);
  if(url.pathname==='/v1/catalog'){
   assert.equal(url.searchParams.get('date'),'2026-12-13');
   return Response.json({recordings:[{id:'a1',cameraId:'front-left',cameraName:'Front Left',start:'2026-12-13T08:00:00Z',duration:1500,token:'private'}]});
  }
  assert.deepEqual(Object.fromEntries(url.searchParams),{id:'a1',offset:'600',duration:'900'});
  return new Response('video test data',{headers:{'Content-Type':'video/mp4'}});
 };
 const catalog=await relayFetch(req('/api/archive/catalog?date=2026-12-13'),archive,fetcher);
 assert.equal((await catalog.json()).recordings[0].id,'a1');
 const clip=await relayFetch(req('/api/archive/clip?id=a1&offset=600&duration=900'),archive,fetcher);
 assert.match(clip.headers.get('Content-Disposition'),/^attachment/);
 assert.equal(await clip.text(),'video test data');
 assert.deepEqual(seen,['/v1/catalog','/v1/clip']);
});

test('aborting a live request cancels the upstream body after response headers',async()=>{
 const session=await login();
 const controller=new AbortController();
 const request=new Request(req('/api/relay/stream?channel=0&stream=sub',{session}),{signal:controller.signal});
 let upstreamCancelled=false;
 const video=new ReadableStream({
  start(stream){stream.enqueue(Uint8Array.of(70,76,86));},
  cancel(){upstreamCancelled=true;}
 });
 const response=await relayFetch(request,env,async()=>new Response(video));
 assert.equal(response.status,200);
 controller.abort();
 assert.equal(upstreamCancelled,true);
 assert.deepEqual(new Uint8Array(await response.arrayBuffer()),Uint8Array.of(70,76,86));
});

function fakeBackupDb(){
 const rows=new Map(),tests=new Map();
 return {rows,tests,prepare(sql){return {bind(...args){return {
  async first(){return (sql.includes('archive_oneoff_test')?tests:rows).get(args[0])||null;},
  async run(){
   let changes=1;
   if(sql.startsWith('INSERT INTO archive_oneoff_test')){
    const [owner,job,expiry,updated,now]=args;
    if(tests.get(owner)?.lease_until>now)changes=0;
    else tests.set(owner,{job_id:job,lease_until:expiry,status:'running',updated_at:updated,result_json:null});
   }else if(sql.startsWith('UPDATE archive_oneoff_test')){
    const [status,result,updated,owner,job]=args;
    if(tests.get(owner)?.job_id!==job)changes=0;
    else tests.set(owner,{job_id:job,lease_until:0,status,updated_at:updated,result_json:result});
   }else if(sql.startsWith('UPDATE archive_onedrive_connection')){
    const [encrypted,updated,owner,old]=args;
    if(rows.get(owner)?.encrypted_connection!==old)changes=0;
    else rows.set(owner,{encrypted_connection:encrypted,updated_at:updated});
   }else if(sql.startsWith('INSERT'))rows.set(args[0],{encrypted_connection:args[1],updated_at:args[2]});
   else if(sql.startsWith('DELETE'))rows.delete(args[0]);else throw Error('Unexpected SQL');
   return {success:true,meta:{changes}};
  }
 };}};}};
}

const backupConfig=()=>({...env,DB:fakeBackupDb(),BACKUP_SEAL_KEY:'cd'.repeat(32),
 RCLONE_ONEDRIVE_CLIENT_ID:'01234567-89ab-cdef-0123-456789abcdef',RCLONE_ONEDRIVE_CLIENT_SECRET:'mock-shared-key',
 ONEDRIVE_BACKUP_FOLDER_LINK:'https://1drv.ms/f/c/example/test'});
const rcloneToken=JSON.stringify({access_token:'paste-access-token',refresh_token:'paste-refresh-token',token_type:'Bearer'});
const sampleFolder={id:'cctv-folder',folder:{},name:'CCTV',parentReference:{driveId:'drive-id'}};
function microsoftMock({driveType='personal',shareFolder=sampleFolder,pathFolder=sampleFolder,refreshError,shareStatus=200,expectedRefresh='paste-refresh-token'}={}){
 return async(address,options)=>{
  const url=new URL(address);assert.equal(options.redirect,'error');
  if(url.hostname==='login.microsoftonline.com'){
   assert.equal(url.pathname,'/common/oauth2/v2.0/token');
   assert.equal(options.body.get('grant_type'),'refresh_token');
   assert.equal(options.body.get('client_id'),'01234567-89ab-cdef-0123-456789abcdef');
   assert.equal(options.body.get('client_secret'),'mock-shared-key');
   assert.equal(options.body.get('refresh_token'),expectedRefresh);
   assert.equal(options.body.get('scope'),'https://graph.microsoft.com/Files.ReadWrite offline_access');
   return refreshError?Response.json({error:refreshError,error_description:'do not echo paste-refresh-token'},{status:400}):
    Response.json({access_token:'renewed-access-token',refresh_token:'rotated-refresh-token',expires_in:3600});
  }
  assert.equal(url.hostname,'graph.microsoft.com');
  assert.equal(options.headers.Authorization,'Bearer renewed-access-token');
  if(url.pathname==='/v1.0/me/drive')return Response.json({id:'drive-id',driveType});
  if(url.pathname.startsWith('/v1.0/shares/u!')){
   const encoded=url.pathname.split('/')[3].slice(2);
   assert.equal(Buffer.from(encoded,'base64url').toString(),'https://1drv.ms/f/c/example/test');
   return Response.json(shareFolder,{status:shareStatus});
  }
  assert.equal(url.pathname,'/v1.0/me/drive/root:/Documents/Backups/CCTV');
  return Response.json(pathFolder);
 };
}
test('rclone connection renews token, verifies personal drive and exact CCTV folder, seals the rotated token to the owner',async()=>{
 const config=backupConfig(),DB=config.DB,fetcher=microsoftMock();
 const done=await relayFetch(req('/api/backup/onedrive/connect',{method:'POST',body:{token:rcloneToken}}),config,fetcher);
 assert.equal(done.status,200);
 assert.deepEqual(await done.json(),{configured:true,connected:true,folder:'Documents/Backups/CCTV',automaticBackup:false});
 assert.equal(DB.rows.size,1);
 const ciphertext=DB.rows.get('owner').encrypted_connection;
 for(const secret of ['paste-refresh-token','rotated-refresh-token','renewed-access-token','mock-shared-key'])assert.ok(!ciphertext.includes(secret));
 const [iv,ct]=ciphertext.split('.');const k=await crypto.subtle.importKey('raw',Buffer.from(config.BACKUP_SEAL_KEY,'hex'),{name:'AES-GCM'},false,['decrypt']);
 const data=JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(iv,'base64url'),additionalData:new TextEncoder().encode('ambersight-onedrive-rclone-v1:owner')},k,Buffer.from(ct,'base64url'))));
 assert.deepEqual(data,{method:'rclone',refreshToken:'rotated-refresh-token',driveId:'drive-id',folderId:'cctv-folder'});
 const status=await relayFetch(req('/api/backup/status'),config,fetcher);assert.equal((await status.json()).connected,true);
 DB.rows.set('different',DB.rows.get('owner'));
 const wrong=await relayFetch(req('/api/backup/status',{user:'different'}),config,fetcher);assert.equal((await wrong.json()).connected,false);
 await relayFetch(req('/api/backup/onedrive/disconnect',{method:'POST',body:{}}),config,fetcher);assert.equal(DB.rows.has('owner'),false);
});
test('rclone connection rejects wrong drive, mismatched share and missing verified link without storing tokens',async()=>{
 for(const mock of [microsoftMock({driveType:'business'}),microsoftMock({shareFolder:{...sampleFolder,id:'other-folder'}}),
  microsoftMock({pathFolder:{...sampleFolder,parentReference:{driveId:'other-drive'}}}),microsoftMock({shareStatus:404})]){
  const config=backupConfig(),response=await relayFetch(req('/api/backup/onedrive/connect',{method:'POST',body:{token:rcloneToken}}),config,mock);
  assert.equal(response.status,400);assert.equal(config.DB.rows.size,0);
 }
});
test('rclone connection rejects malformed tokens, missing identity and cross-origin requests before contacting Microsoft',async()=>{
 const config=backupConfig();
 const forbidden=()=>{throw Error('Must not forward');};
 for(const [data,expected] of [[{body:{token:'not a token'}},400],[{body:{token:JSON.stringify({access_token:'x'})}},400],[{user:'',body:{token:rcloneToken}},401],[{origin:'https://other.example',body:{token:rcloneToken}},403]]){
  const r=await relayFetch(req('/api/backup/onedrive/connect',{method:'POST',...data}),config,forbidden);
  assert.equal(r.status,expected);assert.equal(config.DB.rows.size,0);
 }
});
test('rclone rejection never leaks access credentials or provider error body',async()=>{
 const config=backupConfig(),r=await relayFetch(req('/api/backup/onedrive/connect',{method:'POST',body:{token:rcloneToken}}),config,microsoftMock({refreshError:'invalid_grant'}));
 assert.equal(r.status,400);const output=await r.text();assert.match(output,/sign-in again/);assert.ok(!output.includes('paste-refresh-token'));assert.equal(config.DB.rows.size,0);
});
test('explicitly verified drive fallback works only for matching personal drive and correct path',async()=>{
 const config={...backupConfig(),ONEDRIVE_EXPECTED_DRIVE_ID:'drive-id'};
 const ok=await relayFetch(req('/api/backup/onedrive/connect',{method:'POST',body:{token:rcloneToken}}),config,microsoftMock({shareStatus:404}));
 assert.equal(ok.status,200);assert.equal(config.DB.rows.size,1);
 const wrong={...backupConfig(),ONEDRIVE_EXPECTED_DRIVE_ID:'different-drive'};
 const bad=await relayFetch(req('/api/backup/onedrive/connect',{method:'POST',body:{token:rcloneToken}}),wrong,microsoftMock({shareStatus:404}));
 assert.equal(bad.status,400);assert.equal(wrong.DB.rows.size,0);
});
test('preflight searches only original Clear files and verifies actual partial MP4 bytes without storing footage',async()=>{
 const session=await login(),config={...env,DB:fakeBackupDb()};
 const data=new Uint8Array(1048576);data.set([0,0,0,24,102,116,121,112]);
 let commandCount=0;
 const fetcher=async(address,options)=>{
  const url=new URL(address);
  if(url.searchParams.get('cmd')==='GetEnc'){commandCount++;return apiResponse({Enc:{mainStream:{width:3840,height:2160,vType:'h265',frameRate:25,bitRate:6144}}});}
  if(url.searchParams.get('cmd')==='Search'){
   commandCount++;const q=JSON.parse(options.body)[0].param.Search;
   assert.equal(q.streamType,'main');assert.equal(q.channel,0);
   return apiResponse({SearchResult:{File:[{name:'full-quality.mp4',StartTime:{hour:1},EndTime:{hour:2}}]}});
  }
  assert.equal(url.searchParams.get('cmd'),'Download');
  assert.equal(url.searchParams.get('source'),'full-quality.mp4');
  assert.equal(options.headers.Range,'bytes=0-1048575');
  return new Response(data,{status:206,headers:{'Content-Type':'video/mp4','Content-Range':'bytes 0-1048575/2000000000'}});
 };
 const r=await relayFetch(req('/api/backup/source-test',{method:'POST',session,body:{channel:0,date:'2026-12-13'}}),config,fetcher);
 assert.equal(r.status,200);const report=await r.json();assert.equal(commandCount,2);
 assert.equal(report.resumable,true);assert.equal(report.resolution,'3840 × 2160');assert.equal(report.quality,'Clear');assert.equal(report.fileBytes,2000000000);assert.equal(report.sampledBytes,1048576);assert.equal(config.DB.rows.size,0);
});
test('archive rejects time ranges outside the hour',async()=>{
 const archive={...env,ARCHIVE_ORIGIN:'https://archive.example',ARCHIVE_TOKEN:'archive-secret'};
 for(const path of ['/api/archive/clip?id=a1&offset=3590&duration=20','/api/archive/clip?id=a1&offset=0&duration=0']){
  const r=await relayFetch(req(path),archive,()=>{throw Error('Must not forward');});assert.equal(r.status,400);
 }
});


// Synthetic MP4 boxes test metadata inspection without user video or external tools.
function mp4Box(type,...parts){const payload=Buffer.concat(parts);const header=Buffer.alloc(8);header.writeUInt32BE(payload.length+8);header.write(type,4,'ascii');return Buffer.concat([header,payload]);}
function tinyMp4({seconds=30,width=3840,height=2160,codec='hvc1'}={}){
 const mdhd=Buffer.alloc(24);mdhd.writeUInt32BE(90000,12);mdhd.writeUInt32BE(seconds*90000,16);
 const hdlr=Buffer.alloc(12);hdlr.write('vide',8,'ascii');
 const entry=Buffer.alloc(78);entry.writeUInt16BE(width,24);entry.writeUInt16BE(height,26);
 const stsd=Buffer.alloc(8);stsd.writeUInt32BE(1,4);
 const stts=Buffer.alloc(16);stts.writeUInt32BE(1,4);stts.writeUInt32BE(seconds*25,8);stts.writeUInt32BE(3600,12);
 return mp4Concat(mp4Box('ftyp',Buffer.from('isom0000')),mp4Box('mdat',Buffer.from('synthetic video payload')),mp4Box('moov',mp4Box('trak',mp4Box('mdia',mp4Box('mdhd',mdhd),mp4Box('hdlr',hdlr),mp4Box('minf',mp4Box('stbl',mp4Box('stsd',stsd,mp4Box(codec,entry)),mp4Box('stts',stts)))))));
}
const mp4Concat=(...parts)=>Buffer.concat(parts);
test('MP4 metadata reports the actual video track, not configured encoder resolution',()=>{
 assert.deepEqual(inspectTestMp4(tinyMp4()),{width:3840,height:2160,duration:30,codec:'H.265',fps:25});
 assert.deepEqual(inspectTestMp4(tinyMp4({width:2560,height:1440,codec:'avc1'})),{width:2560,height:1440,duration:30,codec:'H.264',fps:25});
 assert.throws(()=>inspectTestMp4(tinyMp4({seconds:3600})));
 assert.throws(()=>inspectTestMp4(tinyMp4().subarray(0,-1)));
});
async function connectedConfig(){
 const config=backupConfig();
 const r=await relayFetch(req('/api/backup/onedrive/connect',{method:'POST',body:{token:rcloneToken}}),config,microsoftMock());
 assert.equal(r.status,200);
 return config;
}
const testBody={channel:0,date:'2026-12-13',time:'12:00'};
function shortClipMock({clip=tinyMp4(),fragment=true,shortNative=false,uploadSize,uploadStatus=201}={}){
 let uploadCount=0,downloadCount=0;
 const microsoft=microsoftMock({expectedRefresh:'rotated-refresh-token'});
 const fetcher=async(address,options)=>{
  const url=new URL(address);
  if(url.hostname==='nvr.example'){
   const c=url.searchParams.get('cmd');
   if(c==='NvrDownload'){
    const args=JSON.parse(options.body)[0].param.NvrDownload;
    assert.equal(args.streamType,'main');assert.equal(args.channel,0);
    assert.deepEqual(args.StartTime,{year:2026,mon:12,day:13,hour:12,min:0,sec:0});
    assert.deepEqual(args.EndTime,{year:2026,mon:12,day:13,hour:12,min:0,sec:30});
    return apiResponse({fileList:fragment?[{fileName:'fragment_test.mp4',fileSize:String(clip.byteLength)}]:[]});
   }
   if(c==='Search'){
    const args=JSON.parse(options.body)[0].param.Search;assert.equal(args.streamType,'main');
    return apiResponse({SearchResult:{File:[{name:'native',StartTime:{year:2026,mon:12,day:13,hour:12,min:0,sec:0},EndTime:{year:2026,mon:12,day:13,hour:shortNative?12:13,min:0,sec:shortNative?30:0}}]}});
   }
   assert.equal(c,'Download');assert.equal(url.searchParams.get('source'),fragment?'fragment_test.mp4':'native');downloadCount++;
   return new Response(clip,{status:200,headers:{'Content-Type':'video/mp4','Content-Length':String(clip.byteLength)}});
  }
  if(url.hostname==='graph.microsoft.com'&&url.pathname.endsWith(':/content')){
   uploadCount++;assert.equal(options.method,'PUT');assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer renewed-access-token');
   assert.ok(url.pathname.startsWith('/v1.0/me/drive/items/cctv-folder:/TEST-Camera-1-'));
   assert.deepEqual(Buffer.from(options.body),clip);
   const name=decodeURIComponent(url.pathname.split(':/')[1]);
   return Response.json({id:'verified-upload-id',name,size:uploadSize??clip.byteLength,parentReference:{id:'cctv-folder'}},{status:uploadStatus});
  }
  return microsoft(address,options);
 };
 return {fetcher,counts:()=>({uploadCount,downloadCount})};
}
test('one-off upload verifies original Clear MP4 and OneDrive acknowledgement without enabling backup',async()=>{
 const config=await connectedConfig(),session=await login();
 const {fetcher,counts}=shortClipMock();
 const r=await relayFetch(req('/api/backup/upload-test',{method:'POST',session,body:testBody}),config,fetcher);
 assert.equal(r.status,200);const report=await r.json();
 assert.equal(report.uploaded,true);assert.equal(report.width,3840);assert.equal(report.height,2160);assert.equal(report.codec,'H.265');assert.equal(report.duration,30);assert.equal(report.automaticBackup,false);
 assert.match(report.fileName,/^TEST-Camera-1-/);assert.equal(report.fileBytes,tinyMp4().byteLength);
 assert.deepEqual(counts(),{uploadCount:1,downloadCount:1});
 const status=await relayFetch(req('/api/backup/status'),config,fetcher);const info=await status.json();assert.equal(info.test.status,'success');assert.equal(info.test.result.fileName,report.fileName);
});
test('one-off upload falls back only to a legitimately short original recording when fragment API unavailable',async()=>{
 const config=await connectedConfig(),session=await login();
 const {fetcher,counts}=shortClipMock({fragment:false,shortNative:true});
 const r=await relayFetch(req('/api/backup/upload-test',{method:'POST',session,body:testBody}),config,fetcher);
 assert.equal(r.status,200);assert.equal((await r.json()).source,'Original short NVR recording');assert.deepEqual(counts(),{uploadCount:1,downloadCount:1});
});
test('one-off upload never downloads a whole-hour native fallback or uploads invalid or overly long MP4',async()=>{
 for(const options of [{fragment:false},{clip:tinyMp4({seconds:3600})},{clip:tinyMp4().subarray(0,-2)}]){
  const config=await connectedConfig(),session=await login(),{fetcher,counts}=shortClipMock(options);
  const r=await relayFetch(req('/api/backup/upload-test',{method:'POST',session,body:testBody}),config,fetcher);
  assert.equal(r.status,422);assert.equal(counts().uploadCount,0);if(options.fragment===false)assert.equal(counts().downloadCount,0);
  assert.equal(config.DB.tests.get('owner').status,'failed');
 }
});
test('one-off test refuses concurrent test, missing session, disconnected OneDrive and incorrect upload sizes',async()=>{
 const config=await connectedConfig(),session=await login(),{fetcher,counts}=shortClipMock({uploadSize:1});
 const disconnected=await relayFetch(req('/api/backup/upload-test',{method:'POST',session,body:testBody}),backupConfig(),fetcher);
 assert.equal(disconnected.status,409);
 const noSession=await relayFetch(req('/api/backup/upload-test',{method:'POST',body:testBody}),config,fetcher);assert.equal(noSession.status,401);
 config.DB.tests.set('owner',{lease_until:Date.now()+10000,status:'running'});
 const locked=await relayFetch(req('/api/backup/upload-test',{method:'POST',session,body:testBody}),config,fetcher);assert.equal(locked.status,409);assert.equal(counts().uploadCount,0);
 config.DB.tests.clear();
 const wrong=await relayFetch(req('/api/backup/upload-test',{method:'POST',session,body:testBody}),config,fetcher);
 assert.equal(wrong.status,502);assert.equal(config.DB.tests.get('owner').status,'failed');
});


// Decoder configuration from a synthetic black 4K HEVC clip, reduced to its SPS.
// Video tag payloads are synthetic markers; the real media path was also checked
// separately with FFmpeg and ffprobe using generated AVC/HEVC streams.
const hevcConfig=Buffer.from('AQFgAAAAkAAAAAAAlvAA/P34+AAADwGhAAEALEIBAQFgAAADAJAAAAMAAAMAlqAB4CACHFllZUpMLwFoCAAAAwAIAAADABhA','base64');
function flvTag(body,ts){const head=Buffer.alloc(11);head[0]=9;head.writeUIntBE(body.length,1,3);head.writeUIntBE(ts&0xffffff,4,3);head[7]=ts>>>24;const end=Buffer.alloc(4);end.writeUInt32BE(11+body.length);return Buffer.concat([head,body,end]);}
function syntheticFlv(legacy=false){
 const tags=[Buffer.from([70,76,86,1,1,0,0,0,9,0,0,0,0])];
 const config=legacy?Buffer.concat([Buffer.from([0x1c,0,0,0,0]),hevcConfig]):Buffer.concat([Buffer.from([0x90]),Buffer.from('hvc1'),hevcConfig]);
 tags.push(flvTag(config,15000));
 for(let i=0;i<40;i++){const key=i===0,head=legacy?Buffer.from([key?0x1c:0x2c,1,0,0,0]):Buffer.concat([Buffer.from([key?0x91:0xa1]),Buffer.from('hvc1'),Buffer.alloc(3)]);tags.push(flvTag(Buffer.concat([head,Buffer.from('encoded-frame-'+i)]),15000+i*1000));}
 return Buffer.concat(tags);
}
test('recorded FLV sample verifies 4K HEVC SPS for both enhanced and legacy FLV, limits duration, keeps payload',async()=>{
 for(const legacy of [false,true]){
  const flv=syntheticFlv(legacy);
  const clip=await sampleRecordedFlv(new Response(new ReadableStream({start(c){for(let i=0;i<flv.length;i+=7)c.enqueue(flv.subarray(i,i+7));c.close();}})),30);
  assert.equal(clip.container,'flv');assert.deepEqual(clip.video,{width:3840,height:2160,codec:'H.265',duration:29,fps:1});
  const b=Buffer.from(clip.bytes);
  assert.ok(b.includes('encoded-frame-0'));assert.ok(b.includes('encoded-frame-29'));assert.ok(!b.includes('encoded-frame-30'));
  assert.equal(b[0],70);
 }
 await assert.rejects(()=>sampleRecordedFlv(new Response('not an FLV file')));
});
test('manual test falls back to recorded Clear playback only for a known original file and uploads a verified small FLV',async()=>{
 const config=await connectedConfig(),session=await login();
 const emitted=syntheticFlv();let uploads=0,playbacks=0;
 const microsoft=microsoftMock({expectedRefresh:'rotated-refresh-token'});
 const fetcher=async(address,options)=>{
  const url=new URL(address);
  if(url.hostname==='nvr.example'){
   const command=url.searchParams.get('cmd');
   if(command==='NvrDownload')return apiResponse({fileList:[]});
   if(command==='Search'){
    const q=JSON.parse(options.body)[0].param.Search;
    assert.equal(q.streamType,'main');assert.equal(q.StartTime.hour,0);assert.equal(q.EndTime.hour,23);
    return apiResponse({SearchResult:{File:[{name:'a-native-hour',StartTime:{year:2026,mon:12,day:13,hour:11,min:45,sec:0},EndTime:{year:2026,mon:12,day:13,hour:12,min:45,sec:0}}]}});
   }
   assert.equal(command,'Playback');assert.equal(url.searchParams.get('type'),'0');assert.equal(url.searchParams.get('start'),'20261213114500');assert.equal(url.searchParams.get('seek'),'900');assert.equal(url.searchParams.get('token'),'upstream-token');playbacks++;
   return new Response(emitted,{headers:{'Content-Type':'video/x-flv'}});
  }
  if(url.hostname==='graph.microsoft.com'&&url.pathname.endsWith(':/content')){
   uploads++;assert.equal(options.headers['Content-Type'],'video/x-flv');
   const b=Buffer.from(options.body);assert.ok(b.includes('encoded-frame-29'));assert.ok(!b.includes('encoded-frame-30'));assert.ok(b.length<emitted.length);
   const name=decodeURIComponent(url.pathname.split(':/')[1]);assert.ok(name.endsWith('.flv'));
   return Response.json({id:'verified-id',name,size:options.body.byteLength,parentReference:{id:'cctv-folder'}},{status:201});
  }
  return microsoft(address,options);
 };
 const r=await relayFetch(req('/api/backup/upload-test',{method:'POST',session,body:testBody}),config,fetcher);
 assert.equal(r.status,200);const report=await r.json();assert.equal(report.uploaded,true);assert.equal(report.container,'flv');assert.equal(report.width,3840);assert.equal(report.height,2160);assert.equal(report.automaticBackup,false);assert.equal(uploads,1);assert.equal(playbacks,1);
});
