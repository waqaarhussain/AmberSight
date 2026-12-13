import{test}from'node:test';import assert from'node:assert/strict';import{NvrClient,addressURL}from'../public/nvr.js';
test('addresses cannot embed credentials, paths or non-HTTP transports',()=>{assert.equal(addressURL('192.168.4.80','https',443),'https://192.168.4.80');assert.equal(addressURL('home.example:8443','https',8443),'https://home.example:8443');for(const raw of ['https://user:pass@home.example','https://home.example/path','ftp://home.example','home.example/?token=abc'])assert.throws(()=>addressURL(raw,'https',443));assert.throws(()=>addressURL('home.example','https',99999));});
test('login sends password only in body, receives token and authenticates subsequent request',async()=>{const seen=[];const c=new NvrClient('https://nvr.example','admin','secret-pass',async(url,options)=>{seen.push({url,options});return new Response(JSON.stringify([{code:0,value:seen.length===1?{Token:{name:'test-session'}}:{DevInfo:{model:'RLN8-410'}}}]),{headers:{'content-type':'application/json'}})});await c.login();assert.equal(c.token,'test-session');await c.request('GetDevInfo');assert.ok(!seen[0].url.includes('secret-pass'));assert.equal(JSON.parse(seen[0].options.body)[0].param.User.password,'secret-pass');assert.equal(new URL(seen[1].url).searchParams.get('token'),'test-session');assert.equal(seen[0].options.redirect,'error');assert.equal(seen[0].options.credentials,'omit');c.close();assert.equal(c.password,'');assert.equal(c.token,'');await assert.rejects(c.request('GetDevInfo'),{kind:'cancelled'});});
test('rejected login never counts as authenticated and does not echo response secrets',async()=>{const c=new NvrClient('https://nvr.example','admin','secret-pass',async()=>new Response(JSON.stringify([{code:1,error:{rspCode:-7,detail:'secret-pass'}}])));await assert.rejects(c.login(),e=>e.kind==='api'&&!e.message.includes('secret-pass'));assert.equal(c.token,'');});
test('unreadable network responses do not get misreported as wrong passwords',async()=>{const c=new NvrClient('https://nvr.example','admin','secret',async()=>{throw new TypeError('Failed to fetch')});await assert.rejects(c.login(),e=>e.kind==='network'&&e.message.includes('CORS'));});
test('HTML login pages and missing token are not successful authentications',async()=>{const c=new NvrClient('https://nvr.example','admin','secret',async()=>new Response('<html>Login</html>'));await assert.rejects(c.login(),{kind:'format'});const d=new NvrClient('https://nvr.example','admin','secret',async()=>new Response('[{"code":0,"value":{}}]'));await assert.rejects(d.login(),{kind:'format'});});
test('FLV keeps main/sub explicit and encodes reserved password characters',()=>{const c=new NvrClient('https://nvr.example','admin','p&ass?#');c.token='session';const u=new URL(c.flvURL(2,'main'));assert.equal(u.searchParams.get('stream'),'channel2_main.bcs');assert.equal(u.searchParams.get('password'),'p&ass?#');assert.equal(new URL(c.flvURL(1,'sub')).searchParams.get('stream'),'channel1_sub.bcs');});

test('relay client keeps credentials out of video URLs and clears raw password after login',async()=>{const{RelayNvrClient}=await import('../public/nvr.js');const calls=[];const c=new RelayNvrClient('http://nvr.example:1002','admin','secret-pass',async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify({session:'encrypted-token',authenticated:true,expiresAt:Date.now()+10000}))});await c.login();assert.equal(c.password,'');assert.equal(c.user,'');assert.ok(!c.flvURL(0,'main').includes('secret-pass'));assert.ok(!c.flvURL(0,'main').includes('encrypted-token'));assert.equal(c.mediaHeaders()['X-NVR-Session'],'encrypted-token');c.close();assert.equal(c.token,'');assert.equal(calls[0].url,'/api/relay/login');});

test('relay POST preserves its same-origin context and never follows redirects with credentials', async () => {
  const { RelayNvrClient } = await import('../public/nvr.js');
  const client = new RelayNvrClient('', 'viewer', 'test-password', async (url, options) => {
    assert.equal(url, '/api/relay/login');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.referrerPolicy, 'same-origin');
    assert.equal(options.redirect, 'manual');
    return { type: 'opaqueredirect', status: 0 };
  });
  await assert.rejects(client.login(), { kind: 'site-redirect' });
  assert.equal(client.password, '');
});

test('default fetch uses the global receiver required by browsers', async () => {
  const { NvrClient, RelayNvrClient } = await import('../public/nvr.js');
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = function (url) {
    if (this !== globalThis) throw new TypeError('Illegal invocation');
    calls++;
    return Promise.resolve(new Response(JSON.stringify(url === '/api/relay/login'
      ? { authenticated: true, session: 'relay-session' }
      : [{ code: 0, value: { Token: { name: 'direct-session' } } }])));
  };
  try {
    await new RelayNvrClient('', 'viewer', 'test-password').login();
    await new NvrClient('https://nvr.example', 'viewer', 'test-password').login();
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test('four cameras share one expired-session renewal, including a simultaneous command', async () => {
 const {RelayNvrClient}=await import('../public/nvr.js');
 let completed=0;
 const client=new RelayNvrClient('','', '',async(path,options)=>{
  if(path==='/api/relay/restore'){
   completed++;
   return Response.json({authenticated:true,session:'fresh',expiresAt:Date.now()+360000});
  }
  assert.equal(options.headers['X-NVR-Session'],'fresh');
  return Response.json({value:{status:[]}});
 });
 client.acceptSession({authenticated:true,session:'expired',expiresAt:Date.now()-1000});
 await Promise.all([client.ensureSession(),client.ensureSession('expired'),client.ensureSession(),client.request('GetChannelstatus')]);
 assert.equal(client.mediaHeaders()['X-NVR-Session'],'fresh');
 await client.ensureSession('expired');
 assert.equal(completed,1);
 client.close();
});

test('a relay command rejected with an invalid session retries with the renewed token', async () => {
 const {RelayNvrClient}=await import('../public/nvr.js');
 const requests=[];
 const client=new RelayNvrClient('','', '',async(path,options)=>{
  requests.push([path,options.headers['X-NVR-Session']]);
  if(path==='/api/relay/restore')return Response.json({authenticated:true,session:'fresh',expiresAt:Date.now()+360000});
  if(options.headers['X-NVR-Session']==='rejected')return Response.json({kind:'session',error:'Expired'},{status:401});
  return Response.json({value:{status:[]}});
 });
 client.acceptSession({authenticated:true,session:'rejected',expiresAt:Date.now()+360000});
 assert.deepEqual(await client.request('GetChannelstatus'),{status:[]});
 assert.deepEqual(requests.map(([,token])=>token),['rejected','rejected','fresh']);
 client.close();
});
