import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createDesktopUpdates} from '../desktop-updates.mjs';

const repo='https://github.com/contenjoo/personal-ai-workspace';
const api='https://api.github.com/repos/contenjoo/personal-ai-workspace/releases/latest';
const names=['Workspace-macOS-arm64.dmg','Workspace-macOS-x64.dmg','Workspace-Windows-x64-Setup.exe'];
const epoch=Date.parse('2026-12-04T12:00:00Z'),minute=60_000,hour=60*minute;
const payload=(tag='v0.12.0')=>({
  tag_name:tag,prerelease:false,draft:false,html_url:repo+'/releases/tag/'+tag,published_at:'2026-12-04T00:00:00Z',
  assets:names.map(name=>({name,size:400,state:'uploaded',browser_download_url:repo+'/releases/download/'+tag+'/'+name})),
});
const json=(data,headers={})=>new Response(JSON.stringify(data),{status:200,headers});
const make=opts=>createDesktopUpdates({currentVersion:'0.11.0',platform:'darwin',arch:'arm64',cacheFile:null,now:()=>epoch,...opts});

test('each supported installer gets an exact canonical release URL and anonymous fixed API request',async()=>{
  for(const [platform,arch,expected] of [['darwin','arm64',names[0]],['darwin','x64',names[1]],['win32','x64',names[2]]]){
    const service=make({platform,arch,fetchImpl:async(url,options)=>{
      assert.equal(url,api);assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');
      const h=new Headers(options.headers);
      assert.equal(h.has('authorization'),false);assert.equal(h.has('cookie'),false);
      assert.equal(h.get('User-Agent'),'Personal-AI-Workspace-Updater');assert.ok(options.signal);
      return json(payload());
    }});
    const state=await service.check();assert.equal(state.state,'available');assert.equal(state.latestVersion,'0.12.0');
    assert.equal(state.downloadUrl,repo+'/releases/download/v0.12.0/'+expected);
    assert.equal(state.releaseUrl,repo+'/releases/tag/v0.12.0');assert.equal(state.publishedAt,'2026-12-04T00:00:00.000Z');
  }
  for(const [platform,arch] of [['darwin','ia32'],['win32','arm64'],['linux','x64']]){
    let calls=0;const state=await make({platform,arch,fetchImpl:()=>{calls++;}}).check();
    assert.equal(state.state,'unsupported');assert.equal(calls,0);
  }
});

test('semver comparison handles multi-digit versions, build metadata, release candidates, and newer installed builds',async()=>{
  for(const [installed,tag,expected] of [['0.9.9','v0.10.0','available'],['0.11.15','v0.11.2','current'],['12.0.0','v2.99.0','current'],
    ['1.0.0','v1.0.0','current'],['1.0.0+build.1','v1.0.0+build.2','current'],['1.0.0-rc.3','v1.0.0','available']]){
    const service=make({currentVersion:installed,fetchImpl:async()=>json(payload(tag))});const state=await service.check();
    assert.equal(state.state,expected,installed+' / '+tag);if(expected==='current')assert.equal(state.downloadUrl,undefined);
  }
  for(const change of [{draft:true},{prerelease:true},{tag_name:'v1.0.0-beta.2'},{tag_name:'v01.2.3'},{html_url:'https://example.com/releases/tag/v0.12.0'}]){
    const state=await make({fetchImpl:async()=>json({...payload(),...change})}).check();
    assert.equal(state.state,'unavailable');assert.equal(state.downloadUrl,undefined);assert.equal(state.releaseUrl,undefined);
  }
});
test('a missing, unready, redirected or mismatched installer falls back to the verified release page',async()=>{
  const name=names[0],valid=payload().assets[0].browser_download_url;
  for(const change of [{browser_download_url:valid+'?redirect=bad'},{browser_download_url:valid.replace('github.com','github.com.example.org')},
    {browser_download_url:valid.replace('contenjoo','other')},{browser_download_url:valid.replace('v0.12.0','v0.11.0')},
    {browser_download_url:valid.replace(name,names[1])},{browser_download_url:'https://login@github.com'+new URL(valid).pathname},
    {size:0},{state:'new'},{name:'other.dmg'}]){
    const d=payload();d.assets=[{...d.assets[0],...change}];const s=await make({fetchImpl:async()=>json(d)}).check();
    assert.equal(s.state,'available');assert.equal(s.downloadUrl,undefined);assert.equal(s.releaseUrl,d.html_url);
  }
});
test('overlapping requests coalesce; automatic checks wait one hour and manual checks at least one minute',async()=>{
  let time=epoch,count=0,release;
  const updater=make({now:()=>time,fetchImpl:async(_url,o)=>{
    ++count;
    if(count===1){await new Promise(resolve=>{release=resolve;});return json(payload(),{etag:'"known"'});}
    assert.equal(new Headers(o.headers).get('If-None-Match'),'"known"');
    return new Response(null,{status:304,headers:{etag:'"known"'}});
  }});
  const a=updater.check(),b=updater.check({force:true});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(count,1);release();assert.deepEqual(await a,await b);
  time+=minute-1;await updater.check({force:true});assert.equal(count,1);
  time++;await updater.check({force:true});assert.equal(count,2);
  time+=hour-1;await updater.check();assert.equal(count,2);
  time++;const state=await updater.check();assert.equal(count,3);assert.equal(state.checkedAt,new Date(time).toISOString());
});
test('offline restarts reuse recent verified metadata but never retain stale results indefinitely',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-update-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const cacheFile=join(dir,'metadata.json');let time=epoch,calls=0;
  const one=make({cacheFile,now:()=>time,fetchImpl:async()=>json(payload(),{etag:'W/"saved"'})});await one.check();
  const two=make({cacheFile,now:()=>time,fetchImpl:async(_url,opts)=>{
    calls++;assert.equal(new Headers(opts.headers).get('If-None-Match'),'W/"saved"');throw Error('offline');
  }});
  assert.equal((await two.check()).state,'available');assert.equal(calls,0);
  time+=hour;const stale=await two.check();assert.equal(calls,1);assert.equal(stale.stale,true);assert.equal(stale.checkedAt,new Date(epoch).toISOString());
  const file=JSON.parse(await readFile(cacheFile));assert.equal(file.release.tag,'v0.12.0');assert.equal(file.release.names.length,3);
  time+=24*hour;const expired=await two.check();assert.equal(expired.state,'unavailable');assert.equal(expired.downloadUrl,undefined);
  await writeFile(cacheFile,'broken JSON');
  const cold=make({cacheFile,now:()=>time,fetchImpl:async()=>{throw Error('offline');}});assert.equal((await cold.check()).state,'unavailable');
});
test('GitHub rate limits also apply to manual refreshes; API removal clears cached links',async()=>{
  let time=epoch,count=0;
  const updater=make({now:()=>time,fetchImpl:async()=>{
    count++;
    if(count===1)return json(payload());
    if(count===2)return new Response(null,{status:403,headers:{'retry-after':'300','x-ratelimit-remaining':'0','x-ratelimit-reset':String((time+10*minute)/1000)}});
    return new Response(null,{status:404});
  }});
  await updater.check();time+=hour;assert.equal((await updater.check()).stale,true);
  time+=9*minute;await updater.check({force:true});assert.equal(count,2);
  time+=minute;const state=await updater.check({force:true});assert.equal(count,3);
  assert.deepEqual(state,{state:'unavailable',currentVersion:'0.11.0'});
});
