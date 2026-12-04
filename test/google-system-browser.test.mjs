import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createServer } from '../server.mjs';
import { googleAccountUrl, openGoogleSystemBrowser } from '../google-system-browser.mjs';

function accountUrl(origin) {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({redirect_uri:origin+'/auth/google/callback', prompt:'consent select_account',
    client_id:'fixture.apps.googleusercontent.com', state:'fixture-state'}).toString();
  return url.href;
}

test('OAuth launcher uses the platform opener with one URL argument, handles unavailable or slow openers',async () => {
  const origin = 'http://127.0.0.1:12345';
  const url = googleAccountUrl(accountUrl(origin),origin);
  for (const [platform,command] of [['darwin','/usr/bin/open'],['linux','xdg-open'],['win32','rundll32.exe']]) {
    const result = await openGoogleSystemBrowser(url,{platform,launch:(executable,args,options) => {
      assert.ok(executable.endsWith(command));
      assert.deepEqual(args, platform === 'win32' ? ['url.dll,FileProtocolHandler',url] : [url]);
      assert.equal(options.shell,false);
      assert.equal(options.stdio,'ignore');
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit',0));
      return child;
    }});
    assert.equal(result,true);
  }
  assert.equal(await openGoogleSystemBrowser(url,{platform:'linux',launch:() => {throw new Error();}}),false);
  const child = new EventEmitter();
  let unreferenced = false;
  child.unref = () => {unreferenced=true;};
  assert.equal(await openGoogleSystemBrowser(url,{platform:'linux',launch:()=>child,timeoutMs:10}),false);
  assert.equal(unreferenced,true);
});

test('Google start opens only the connector-supplied account picker for explicit same-origin browser requests', async t => {
  let opened = true;
  let replaceUrl;
  const calls = [];
  const server = createServer({google:{begin:({origin})=>({url:replaceUrl ?? accountUrl(origin)})},
    openGoogleBrowser:async url=>{calls.push(url);return opened;}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:' + server.address().port, url=accountUrl(origin);
  const start=(body,from=origin)=>fetch(origin+'/api/connectors/plugins/drive/start',{method:'POST',
    headers:{Origin:from,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.deepEqual(await (await start({})).json(),{url});
  assert.equal((await start({systemBrowser:true},'https://example.invalid')).status,403);
  assert.deepEqual(calls,[]);
  assert.deepEqual(await (await start({systemBrowser:true,url:'https://example.invalid/'})).json(),{url,opened:true});
  opened = false;
  assert.deepEqual(await (await start({systemBrowser:true})).json(),{url,opened:false});
  assert.deepEqual(calls,[url,url]);
  for(const other of [url.replace('accounts.google.com','accounts.google.com.example.org'),accountUrl('http://127.0.0.1:87')]) {
    replaceUrl = other;
    assert.equal((await start({systemBrowser:true})).status,400);
  }
  assert.equal(calls.length,2);
});
