import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import {pathExecutable} from './tool-paths.mjs';
import { findArtifact, getInputs } from './work-files.mjs';

const exec = promisify(execFile);
const documents = new Set(['.docx','.pptx','.xlsx','.pdf']);
const rendering = new Map();
const pngSignature = Buffer.from([137,80,78,71,13,10,26,10]);

async function firstPage(entry, extension) {
  const cached = join(entry.dir,'preview-first-v1.png');
  try { return await readFile(cached); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (rendering.has(cached)) return rendering.get(cached);
  if (rendering.size >= 3) throw Error('busy');
  const make = (async () => {
    // The renderer only receives an immutable, generated artifact with a fixed filename.
    // Stage inside its private directory so publication uses an atomic same-volume rename.
    const temp = await mkdtemp(join(entry.dir,'.first-page-'));
    try {
      const namedFile = join(temp,'document'+extension);
      await copyFile(entry.file,namedFile);
      const options={timeout:15000,maxBuffer:256*1024,cwd:tmpdir(),windowsHide:true};
      const generated=namedFile+'.png';
      if (process.platform==='darwin') {
        await exec('/usr/bin/qlmanage',['-t','-s','1400','-o',temp,namedFile],options);
      } else {
        const converter=pathExecutable('pdftoppm');
        if (extension!=='.pdf' || !converter) throw Error('preview unavailable');
        await exec(converter,['-f','1','-l','1','-singlefile','-scale-to','1400','-png',namedFile,namedFile],options);
      }
      const png = await readFile(generated);
      if (png.length>10*1024*1024 || !png.subarray(0,8).equals(pngSignature)) throw Error('thumbnail');
      await rename(generated,cached);
      return png;
    } finally { await rm(temp,{recursive:true,force:true}); }
  })();
  rendering.set(cached,make);
  try { return await make; } finally { rendering.delete(cached); }
}

export async function handleArtifactPreview(req,res,path) {
  const match = /^\/api\/artifacts\/([a-f\d-]+)\/(inspect|first-page\.png)$/i.exec(path);
  if (!match || !['GET','HEAD'].includes(req.method)) return false;
  function reply(status,type,body) {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status,{'Content-Type':type,'Content-Length':data.length,'X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store'});
    res.end(req.method==='HEAD' ? undefined : data);
  }
  const json = (status,body) => reply(status,'application/json; charset=utf-8',body);
  if (req.headers['sec-fetch-site']==='cross-site') {
    json(403,{error:'이 작업실의 대화에서 결과물을 열어 주세요.'}); return true;
  }
  const entry = await findArtifact(match[1]);
  if (!entry) { json(404,{error:'결과 파일을 찾을 수 없습니다.'}); return true; }
  const {id,name,kind} = entry.meta;
  const extension = extname(name).toLowerCase();
  const base = '/api/artifacts/'+encodeURIComponent(id);
  const document = documents.has(extension);
  const pagePreview=document && (process.platform==='darwin' || (extension==='.pdf' && pathExecutable('pdftoppm')));
  const imageUrl=pagePreview ? base+'/first-page.png' : undefined;
  if (match[2]==='first-page.png') {
    if (!imageUrl) { json(404,{error:'첫 페이지 보기를 지원하지 않는 형식입니다.'}); return true; }
    try { reply(200,'image/png',await firstPage(entry,extension)); }
    catch { json(503,{error:'첫 페이지 이미지를 열 수 없습니다. 본문 보기를 이용하세요.'}); }
    return true;
  }
  if (kind==='image' && ['.png','.jpg','.gif'].includes(extension)) {
    json(200,{kind:'image',name,imageUrl:base+'/preview'}); return true;
  }
  if (kind==='video' && extension==='.mp4') {
    json(200,{kind:'video',name,videoUrl:base+'/preview'});
    return true;
  }
  if (!document && !['code','data','text'].includes(kind)) {
    json(415,{error:'이 형식은 원본을 다운로드해 열 수 있습니다.'});
    return true;
  }
  let value;
  try { value = (await getInputs([id]))[0]?.text; } catch { /* Native page preview may still succeed. */ }
  if (value===undefined && !imageUrl) json(422,{error:'내용을 읽을 수 없습니다. 원본을 다운로드해 열어 주세요.'});
  else json(200,{kind:document?'document':'text',name,text:value,imageUrl});
  return true;
}
