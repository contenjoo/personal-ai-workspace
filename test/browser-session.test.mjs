import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createPublicProxy,publicUrl,publicAddress,publicDestination} from '../browser-network.mjs';
import {createBrowserService} from '../browser-session.mjs';

test('대상 주소, DNS의 모든 응답, 실제 접속할 IP를 제한한다',async()=>{
  for(const url of ['file:///tmp/content','about:blank','http://admin@public.example','http://127.1',
    'https://[::ffff:7f00:1]','http://example.com:9090','http://localhost','http://thing.home.arpa','ftp://example.com'])
    assert.throws(()=>publicUrl(url));
  for(const address of ['100.64.0.2','169.254.1.1','::1','fc00::1','fe80::1','192.0.2.1','192.88.99.4','ff02::1','2001:db8::1']) assert.equal(publicAddress(address),false,address);
  assert.equal(publicUrl('https://www.example.com/public#read').pathname,'/public');
  await assert.rejects(publicDestination('example.com',async()=>[{address:'8.8.4.4'},{address:'::1'}]));
  assert.equal(await publicDestination('example.com',async()=>[{address:'2606:4700:4700::1111'},{address:'8.8.4.4'}]),'8.8.4.4');
});

test('브라우저 전용 프록시는 인증과 공개 대상 제한을 적용한다',async()=>{
  const g=await createPublicProxy();
  const port=Number(new URL(g.proxy.server).port);
  const request=(path,auth)=>new Promise((resolve,reject)=>{
    const headers=auth?{'proxy-authorization':'Basic '+Buffer.from(g.proxy.username+':'+g.proxy.password).toString('base64')}:{};
    const req=http.request({host:'127.0.0.1',port,path,headers,agent:false},res=>{res.resume();resolve(res.statusCode);});
    req.on('error',reject);req.end();
  });
  try {
    assert.equal(await request('http://example.com/',false),407);
    assert.equal(await request('http://127.0.0.1/',true),403);
  } finally {await g.close();}
});

test('세션이나 공개 주소 없이 브라우저 제어를 시작할 수 없다',async()=>{
  const b=createBrowserService();
  await assert.rejects(b.start({url:'http://127.0.0.1/'}));
  assert.throws(()=>b.get('missing'));
  await assert.rejects(b.observe('missing'));
  await assert.rejects(b.human('missing',{action:'click',x:20,y:20}));
  await assert.rejects(b.frame('missing'));
  await b.closeAll();
});

test('MCP가 연결된 작업실 세션 하나에만 관찰·조작을 전달한다',async()=>{
  const id='11111111-2222-4333-8444-555555555555';
  const received=[];
  const httpd=http.createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req) chunks.push(chunk);
    received.push([req.method,req.url,req.headers.origin,Buffer.concat(chunks).toString()]);
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({revision:2,mode:'agent'}));
  });
  httpd.listen(0,'127.0.0.1');await once(httpd,'listening');
  const base='http://127.0.0.1:'+httpd.address().port;
  const child=spawn(process.execPath,['browser-mcp-server.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,WORKSPACE_BROWSER_SESSION:id,WORKSPACE_URL:base},stdio:['pipe','pipe','ignore']});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let counter=0;
  async function rpc(method,params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++counter,method,params})+'\n');
    const {value}=await lines.next();return JSON.parse(value);
  }
  try {
    await rpc('initialize',{protocolVersion:'2025-11-25'});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    const list=await rpc('tools/list',{});
    assert.deepEqual(list.result.tools.map(t=>t.name),['browser_observe','browser_act']);
    assert.equal((await rpc('tools/call',{name:'browser_observe',arguments:{}})).result.structuredContent.revision,2);
    assert.equal((await rpc('tools/call',{name:'browser_act',arguments:{action:'scroll',direction:'down',revision:2}})).result.structuredContent.mode,'agent');
    assert.ok((await rpc('tools/call',{name:'browser_act',arguments:{action:'take',revision:3}})).error);
    assert.deepEqual(received.map(r=>r.slice(0,3)),[['GET','/api/surfaces/browser/'+id+'/observe',undefined],['POST','/api/surfaces/browser/'+id+'/act',base]]);
  } finally {child.stdin.end();await once(child,'exit');await new Promise(ok=>httpd.close(ok));}
});

test('실제 Chrome의 JPEG, 사용자 인계, 오래된 작업 거부, 새 화면 읽기',{skip:!process.env.WORKSPACE_BROWSER_LIVE_TEST,timeout:90000},async()=>{
  const b=createBrowserService({headless:true});
  try {
    const a=await b.start({url:'https://example.com'});
    let page=await b.observe(a.id);
    assert.match(page.title,/Example Domain/);assert.match(page.text,/documentation/i);
    assert.ok(page.links.length>0);
    const jpeg=await b.frame(a.id);assert.equal(jpeg.type,'image/jpeg');assert.equal(jpeg.bytes.readUInt16BE(0),0xffd8);
    assert.equal((await b.take(a.id)).mode,'human');
    await assert.rejects(b.act(a.id,{action:'scroll',revision:page.revision,direction:'down'}));
    await b.human(a.id,{action:'scroll',direction:'down'});
    await b.release(a.id);
    await assert.rejects(b.act(a.id,{action:'scroll',revision:page.revision,direction:'down'}));
    page=await b.observe(a.id);
    const next=await b.act(a.id,{action:'scroll',revision:page.revision,direction:'up'});
    assert.equal(next.lastAction.action,'scroll');
    assert.equal((await b.stop(a.id)).mode,'closed');
  } finally {await b.closeAll();}
});
