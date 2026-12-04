import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createServer as workspaceServer} from '../server.mjs';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {materializeCanvaExport} from '../canva-export.mjs';
import {findArtifact,sendArtifact} from '../work-files.mjs';
import {handleArtifactPreview} from '../artifact-preview.mjs';

const url='https://export-download.canva.com/page?token=test-only';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4wwAAAAASUVORK5CYII=','base64');
async function profile(t) {
  const dir=await mkdtemp(join(tmpdir(),'canva-export-'));
  const prev=process.env.GYEOT_HOME;
  process.env.GYEOT_HOME=dir;
  t.after(async()=>{if (prev===undefined) delete process.env.GYEOT_HOME;else process.env.GYEOT_HOME=prev;await rm(dir,{recursive:true,force:true});});
  return dir;
}
test('Canva export pages are saved and served with short UTF-8 names and local previews',async t=>{
  await profile(t);
  let count=0;
  const files=await materializeCanvaExport({format:'png',title:'수업/자료',urls:[url,url]}, {fetchImpl:async(link,opts)=>{
    count++;assert.equal(link,url);assert.equal(opts.redirect,'manual');assert.equal(opts.credentials,'omit');
    assert.equal(opts.headers,undefined);return new Response(png);
  }});
  assert.equal(count,2);
  assert.deepEqual(files.map(f=>f.name),['수업 자료 - 1.png','수업 자료 - 2.png']);
  const one=files[0];assert.equal(one.kind,'image');assert.equal(one.size,png.length);
  assert.deepEqual(await readFile((await findArtifact(one.id)).file),png);
  assert.equal(JSON.stringify(files).includes('token'),false);
  const server=createServer(async(req,res)=>{
    if (await handleArtifactPreview(req,res,req.url)) return;
    await sendArtifact(res,one.id,{preview:req.url.endsWith('/preview'),head:false});
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));t.after(()=>new Promise(done=>server.close(done)));
  const base='/api/artifacts/'+one.id, origin='http://127.0.0.1:'+server.address().port;
  assert.deepEqual(await (await fetch(origin+base+'/inspect')).json(),{kind:'image',name:one.name,imageUrl:base+'/preview'});
  const preview=await fetch(origin+base+'/preview');assert.equal(preview.headers.get('content-type'),'image/png');
  assert.match(preview.headers.get('content-disposition'),/^inline/);assert.deepEqual(Buffer.from(await preview.arrayBuffer()),png);
  const download=await fetch(origin+base);assert.match(download.headers.get('content-disposition'),/^attachment/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),png);
});
test('chat retries reuse the saved export without persisting a signed URL',async t=>{
  await profile(t);
  const network=globalThis.fetch;
  let downloads=0;
  globalThis.fetch=(address,options)=>{
    if (address===url) {downloads++;return Promise.resolve(new Response(png));}
    return network(address,options);
  };
  t.after(()=>{globalThis.fetch=network;});
  const server=workspaceServer({providers:async()=>[],runWork:async()=>({title:'디자인',body:'내보낸 이미지',canvaExport:{title:'수업 카드',format:'png',urls:[url]}})});
  await new Promise(done=>server.listen(0,'127.0.0.1',done));t.after(()=>new Promise(done=>server.close(done)));
  const origin='http://127.0.0.1:'+server.address().port;
  const body=JSON.stringify({provider:'codex',request:'이미지 내보내기',clientRequestId:randomUUID()});
  const send=()=>network(origin+'/api/work',{method:'POST',headers:{'content-type':'application/json',origin},body});
  const created=await send();assert.equal(created.status,201);const result=await created.json();
  const repeated=await send();assert.equal(repeated.status,200);const recovered=await repeated.json();
  assert.equal(downloads,1);assert.deepEqual(result.artifacts,recovered.artifacts);assert.equal(result.artifacts[0].name,'수업 카드.png');
  assert.equal(JSON.stringify(result).includes('test-only'),false);
  assert.equal(JSON.stringify(await(await network(origin+'/api/state')).json()).includes('test-only'),false);
});
test('Canva PDF offers a first-page preview on a Mac', {skip:process.platform!=='darwin'}, async t=>{
  await profile(t);
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 180] /Resources << >> /Contents 4 0 R >>',
    '<< /Length 0 >>\nstream\n\nendstream'
  ];
  let pdf='%PDF-1.4\n';const offsets=[0];
  for(const [i,object] of objects.entries()){offsets.push(pdf.length);pdf+=(i+1)+' 0 obj\n'+object+'\nendobj\n';}
  const xref=pdf.length;
  pdf+='xref\n0 5\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  const [file]=await materializeCanvaExport({title:'수업 요약',format:'pdf',urls:[url]},{fetchImpl:async()=>new Response(pdf)});
  const server=createServer(async(req,res)=>{if (!await handleArtifactPreview(req,res,req.url)) await sendArtifact(res,file.id);});
  await new Promise(done=>server.listen(0,'127.0.0.1',done));t.after(()=>new Promise(done=>server.close(done)));
  const origin='http://127.0.0.1:'+server.address().port, base='/api/artifacts/'+file.id;
  const info=await (await fetch(origin+base+'/inspect')).json();
  assert.equal(info.kind,'document');assert.equal(info.imageUrl,base+'/first-page.png');
  const image=await fetch(origin+info.imageUrl);assert.equal(image.status,200);assert.equal(image.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()).subarray(0,8),png.subarray(0,8));
  assert.equal(await (await fetch(origin+base)).text(),pdf);
});
test('Canva download validation, byte limits and interrupted batches leave no partial files',async t=>{
  const home=await profile(t);
  const descriptor={title:'결과물',format:'png',urls:[url,url]};
  let requests=0;
  await assert.rejects(materializeCanvaExport({...descriptor,urls:[url,'https://example.org/file']},{fetchImpl:()=>{requests++;}}),/공식/);
  assert.equal(requests,0);
  await assert.rejects(materializeCanvaExport(descriptor,{fetchImpl:async()=>new Response(null,{status:302,headers:{location:'https://example.org/file'}})}),/공식/);
  const first=await materializeCanvaExport({...descriptor,format:'pdf',urls:[url]},{fetchImpl:async()=>new Response('%PDF-1.4\n%fixture\n%%EOF')});
  assert.equal(first[0].kind,'document');
  await assert.rejects(materializeCanvaExport(descriptor,{fetchImpl:async()=>new Response(png),maxBytes:png.length+5}),/용량/);
  let page=0;
  await assert.rejects(materializeCanvaExport(descriptor,{fetchImpl:async()=>new Response(++page===1?png:'invalid file')}),/형식/);
  assert.deepEqual(await readdir(join(home,'work-files/artifacts')),[first[0].id]);
});
