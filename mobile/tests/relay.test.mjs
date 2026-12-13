import{test}from'node:test';import assert from'node:assert/strict';import{relayFetch}from'../worker/index.js';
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

test('Playback Cloud lists files and downloads a five-minute clip through its configured connector',async()=>{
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
  assert.deepEqual(Object.fromEntries(url.searchParams),{id:'a1',offset:'600',duration:'300'});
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
