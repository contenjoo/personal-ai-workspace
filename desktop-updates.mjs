import {randomUUID} from 'node:crypto';
import {mkdir,open,rename,rm,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
import manifest from './package.json' with {type:'json'};

const repo='https://github.com/contenjoo/personal-ai-workspace';
const latestApi='https://api.github.com/repos/contenjoo/personal-ai-workspace/releases/latest';
const installers={
  'darwin-arm64':'Workspace-macOS-arm64.dmg',
  'darwin-x64':'Workspace-macOS-x64.dmg',
  'win32-x64':'Workspace-Windows-x64-Setup.exe',
};
const minute=60000,hour=60*minute;
const autoInterval=hour,manualInterval=minute,errorInterval=15*minute,maxStale=24*hour;
const plainVersion=/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
function parseVersion(raw) {
  if(typeof raw!=='string'||raw.length>180)return;
  const match=plainVersion.exec(raw);
  if(!match||match[4]?.split('.').some(part=>/^0\d+$/.test(part)))return;
  return {components:match.slice(1,4).map(s=>BigInt(s)),prerelease:match[4]};
}
function newerStable(candidate,installed) {
  for(let i=0;i<3;i++){
    if(candidate.components[i]!==installed.components[i])return candidate.components[i]>installed.components[i];
  }
  return Boolean(installed.prerelease);
}
function canonicalUrl(url,base,tag,suffix='') {
  const plain=base+tag+suffix,encoded=base+encodeURIComponent(tag)+suffix;
  return url===plain||url===encoded;
}
function normalizeRelease(data) {
  const tag=data?.tag_name,version=parseVersion(tag);
  if(!version||version.prerelease||data.draft!==false||data.prerelease!==false||
      !canonicalUrl(data.html_url,repo+'/releases/tag/',tag))return;
  const names=[];
  for(const name of Object.values(installers)){
    if(!Array.isArray(data.assets))break;
    const found=data.assets.some(asset=>asset?.name===name&&asset.state==='uploaded'&&Number.isSafeInteger(asset.size)&&asset.size>0&&
      canonicalUrl(asset.browser_download_url,repo+'/releases/download/',tag,'/'+name));
    if(found)names.push(name);
  }
  const published=typeof data.published_at==='string'?Date.parse(data.published_at):NaN;
  return {tag,names,...(Number.isFinite(published)?{publishedAt:new Date(published).toISOString()}:{})};
}
const validETag=tag=>typeof tag==='string'&&/^(?:W\/)?"[\x21\x23-\x7e]{1,256}"$/.test(tag)?tag:undefined;
const timestamp=t=>Number.isSafeInteger(t)&&t>=0&&t<=8640000000000000;
function freshCache(){return {version:1,attempted:null,checked:null,failed:false,limitedUntil:0,release:null};}
function decodedCache(value,time) {
  if(value?.version!==1||!timestamp(value.attempted)||value.attempted>time)return freshCache();
  const base={...freshCache(),attempted:value.attempted,failed:value.failed===true,
    limitedUntil:timestamp(value.limitedUntil)?Math.min(time+7*24*hour,value.limitedUntil):0};
  if(!timestamp(value.checked)||value.checked>value.attempted||!value.release)return base;
  const release=value.release,tag=parseVersion(release.tag);
  if(!tag||tag.prerelease||!Array.isArray(release.names))return base;
  base.checked=value.checked;base.etag=validETag(value.etag);
  base.release={tag:release.tag,names:Object.values(installers).filter(name=>release.names.includes(name))};
  if(typeof release.publishedAt==='string'&&Number.isFinite(Date.parse(release.publishedAt))){
    base.release.publishedAt=new Date(release.publishedAt).toISOString();
  }
  return base;
}
async function loadCache(path,time) {
  if(!path)return freshCache();
  let handle;
  try{
    handle=await open(path,'r');
    const stat=await handle.stat();
    if(!stat.isFile()||stat.size>16384)return freshCache();
    return decodedCache(JSON.parse(await handle.readFile('utf8')),time);
  }catch{return freshCache();}
  finally{if(handle)await handle.close();}
}
async function saveCache(path,cache) {
  if(!path)return;
  const temp=path+'.'+randomUUID()+'.tmp';
  try{
    await mkdir(dirname(path),{recursive:true,mode:0o700});
    await writeFile(temp,JSON.stringify(cache),{flag:'wx',mode:0o600});
    await rename(temp,path);
  }catch{await rm(temp,{force:true}).catch(()=>{});}
}
function rateLimitUntil(response,time) {
  if(![403,429].includes(response.status))return 0;
  const retryAfter=response.headers.get('retry-after')?.trim();
  let retry=0;
  if(retryAfter)retry=/^\d+$/.test(retryAfter)?time+Number(retryAfter)*1000:Date.parse(retryAfter);
  const reset=response.headers.get('x-ratelimit-reset');
  if(response.headers.get('x-ratelimit-remaining')==='0' && reset && /^\d+$/.test(reset)){
    retry=Math.max(Number.isFinite(retry)?retry:0,Number(reset)*1000);
  }
  return Math.min(time+7*24*hour,Math.max(time+manualInterval,Number.isFinite(retry)?retry:0));
}
async function publicRelease(response) {
  // Release notes and unrelated assets are discarded. Bound the response before parsing.
  const maxBytes=4*1024*1024;
  if(Number(response.headers.get('content-length'))>maxBytes)throw new Error('Release response too large');
  let size=0;const parts=[];
  for await(const chunk of response.body){
    const bytes=Buffer.from(chunk);size+=bytes.length;
    if(size>maxBytes)throw new Error('Release response too large');
    parts.push(bytes);
  }
  return normalizeRelease(JSON.parse(Buffer.concat(parts,size).toString('utf8')));
}

export function createDesktopUpdates({
  currentVersion=manifest.version,platform=process.platform,arch=process.arch,fetchImpl=globalThis.fetch,now=Date.now,
  cacheFile=join(process.env.GYEOT_HOME||join(homedir(),'.gyeot'),'desktop-updates.json'),timeoutMs=6000
}={}) {
  const installer=installers[platform+'-'+arch],installed=parseVersion(currentVersion);
  let cache,inFlight;
  function result(time) {
    const release=cache.release;
    if(!release||cache.checked===null||(cache.failed&&time-cache.checked>maxStale))return {state:'unavailable',currentVersion};
    const available=newerStable(parseVersion(release.tag),installed);
    const answer={state:available?'available':'current',currentVersion,latestVersion:release.tag.replace(/^v/,''),
      checkedAt:new Date(cache.checked).toISOString(),...(cache.failed?{stale:true}:{})};
    if(release.publishedAt)answer.publishedAt=release.publishedAt;
    if(available){
      const tag=encodeURIComponent(release.tag);
      answer.releaseUrl=repo+'/releases/tag/'+tag;
      if(release.names.includes(installer))answer.downloadUrl=repo+'/releases/download/'+tag+'/'+installer;
    }
    return answer;
  }
  async function run(force) {
    const time=now();
    cache??=await loadCache(cacheFile,time);
    if(cache.attempted!==null&&time<cache.attempted)cache=freshCache();
    const interval=force?manualInterval:cache.failed?errorInterval:autoInterval;
    if(time<cache.limitedUntil||(cache.attempted!==null&&time-cache.attempted<interval))return result(time);
    cache.attempted=time;
    try{
      const headers={Accept:'application/vnd.github+json','User-Agent':'Personal-AI-Workspace-Updater','X-GitHub-Api-Version':'2022-11-28'};
      if(cache.release&&cache.etag)headers['If-None-Match']=cache.etag;
      const response=await fetchImpl(latestApi,{method:'GET',headers,credentials:'omit',redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
      cache.limitedUntil=rateLimitUntil(response,time);
      if(response.status===304&&cache.release){
        cache.checked=time;cache.failed=false;
        cache.etag=validETag(response.headers.get('etag'))||cache.etag;
      }else if(response.status===200){
        const updated=await publicRelease(response);
        cache.release=updated||null;cache.checked=updated?time:null;cache.failed=!updated;
        cache.etag=updated?validETag(response.headers.get('etag')):undefined;
      }else{
        cache.failed=true;
        if(response.status===404||response.status===410){cache.release=null;cache.checked=null;cache.etag=undefined;}
        await response.body?.cancel?.().catch(()=>{});
      }
    }catch{cache.failed=true;}
    await saveCache(cacheFile,cache);
    return result(time);
  }
  async function check({force=false}={}) {
    if(!installer)return {state:'unsupported',currentVersion};
    if(!installed)return {state:'unavailable',currentVersion};
    if(!inFlight)inFlight=run(force===true).finally(()=>{inFlight=undefined;});
    return inFlight;
  }
  return {check};
}
