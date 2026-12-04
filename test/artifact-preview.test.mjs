import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { materializeWork,saveUpload } from '../work-files.mjs';
import { handleArtifactPreview } from '../artifact-preview.mjs';

test('generated text previews never execute markup and exclude uploaded input',async t=>{
  const saved=process.env.GYEOT_HOME;
  const temp=await mkdtemp(join(tmpdir(),'artifact-inspect-'));
  process.env.GYEOT_HOME=temp;
  t.after(async()=>{if(saved===undefined) delete process.env.GYEOT_HOME;else process.env.GYEOT_HOME=saved;await rm(temp,{recursive:true,force:true});});
  const server=createServer(async(req,res)=>{if(!await handleArtifactPreview(req,res,req.url))res.writeHead(404).end();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port+'/api/artifacts/';
  const raw='<script>alert("실행 안 됨")</script>';
  const [code]=await materializeWork({files:[{name:'example.html',content:raw}]},[]);
  const response=await fetch(origin+code.id+'/inspect');
  assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/application\/json/);
  assert.deepEqual(await response.json(),{kind:'text',name:'example.html',text:raw});
  assert.equal((await fetch(origin+code.id+'/first-page.png')).status,404);
  const truncated=await fetch(origin+code.id+'/inspect',{method:'HEAD'});
  assert.equal(truncated.status,200);assert.equal(await truncated.text(),'');
  const upload=await saveUpload(Readable.from(['private']),'private.html');
  assert.equal((await fetch(origin+upload.id+'/inspect')).status,404);
  assert.equal((await fetch(origin+upload.id+'/first-page.png')).status,404);
});

test('Word generated for chat can be opened by old and new clients',async t=>{
  const saved=process.env.GYEOT_HOME;
  const temp=await mkdtemp(join(tmpdir(),'artifact-word-preview-'));
  process.env.GYEOT_HOME=temp;
  t.after(async()=>{if(saved===undefined) delete process.env.GYEOT_HOME;else process.env.GYEOT_HOME=saved;await rm(temp,{recursive:true,force:true});});
  let doc;
  try {[doc]=await materializeWork({files:[{name:'한 장.docx',content:'# 워크숍\n\n준비물을 확인합니다.'}]},[]);}
  catch(error){if(error.message?.includes('pandoc 설치')) return t.skip('pandoc unavailable');throw error;}
  const server=createServer(async(req,res)=>{if(!await handleArtifactPreview(req,res,req.url)) res.writeHead(404).end();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const meta=await(await fetch(origin+'/api/artifacts/'+doc.id+'/inspect')).json();
  assert.equal(meta.kind,'document');assert.match(meta.text,/준비물을/);
  if(process.platform==='darwin') {
    assert.match(meta.imageUrl,/first-page\.png$/);
    const frames=await Promise.all([fetch(origin+meta.imageUrl),fetch(origin+meta.imageUrl)]);
    for(const frame of frames){assert.equal(frame.status,200);assert.equal(frame.headers.get('content-type'),'image/png');assert.deepEqual([...new Uint8Array(await frame.arrayBuffer()).slice(0,8)],[137,80,78,71,13,10,26,10]);}
  }
});
