import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';
import { getInputs, materializeWork, saveUpload, sendArtifact } from '../work-files.mjs';

const run = promisify(execFileCb);
async function available(bin) {
  try { await run(bin, [bin === 'pandoc' ? '--version' : '-version']); return true; }
  catch { return false; }
}
async function workspace(t) {
  const temp = await mkdtemp(join(tmpdir(), 'assistant-artifacts-test-'));
  const old = process.env.GYEOT_HOME;
  process.env.GYEOT_HOME = temp;
  t.after(async () => {
    if (old === undefined) delete process.env.GYEOT_HOME;
    else process.env.GYEOT_HOME = old;
    await rm(temp,{ recursive:true, force:true });
  });
  return temp;
}
test('upload, generated code, same-name outputs, download headers and follow-up inputs', async t => {
  const temp = await workspace(t);
  const original = await saveUpload(Readable.from(['이름,금액\n연필,300']), '비용.csv');
  const [input] = await getInputs([original.id]);
  assert.equal(input.kind,'data');
  assert.match(input.text,/연필/);
  const files = [{ name: '답.js',content:'export const total = 300;'}];
  const [a] = await materializeWork({files},[input]);
  const [b] = await materializeWork({files},[input]);
  assert.notEqual(a.id,b.id);
  const [followup] = await getInputs([a.id]);
  assert.equal(followup.text,files[0].content);
  const server=createServer((req,res) => sendArtifact(res,req.url.slice(1)));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(r => server.close(r)));
  const base='http://127.0.0.1:'+server.address().port+'/';
  const response=await fetch(base+a.id);
  assert.equal(response.status,200);
  assert.match(response.headers.get('Content-Disposition'),/attachment;.*UTF-8''/);
  assert.equal(await response.text(),files[0].content);
  assert.equal((await fetch(base+original.id)).status,404);
  await assert.rejects(materializeWork({files:[...files,{name:'bad.mp4',content:'text'}]}));
  assert.equal((await readdir(join(temp,'work-files','artifacts'))).length,2);
});
test('Word and PowerPoint are real Office files and Word content is reusable', async t => {
  const temp = await workspace(t);
  if (!await available('pandoc')) return t.skip('pandoc unavailable');
  const [doc,slides] = await materializeWork({files:[
    {name:'제안서.docx',content:'# 봄 워크숍\n\n참여 대상은 지역 주민입니다.'},
    {name:'안내.pptx',content:'# 첫 장\n\n- 참여 안내'},
  ]});
  const [reloaded] = await getInputs([doc.id]);
  assert.match(reloaded.text,/지역 주민/);
  const point = await readFile(join(temp,'work-files','artifacts',slides.id,'payload'));
  assert.equal(point.subarray(0,2).toString(),'PK');
  assert.ok(point.includes(Buffer.from('ppt/presentation.xml')));
});
test('FFmpeg trims, fits, changes speed, preserves/silences audio and leaves the original intact', async t => {
  const temp = await workspace(t);
  if (!await available('ffmpeg') || !await available('ffprobe')) return t.skip('FFmpeg unavailable');
  const fixture = join(temp,'input.mp4');
  await run('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=s=192x108:r=24',
    '-f','lavfi','-i','sine=f=1000:r=48000','-t','3','-c:v','libx264','-c:a','aac','-y',fixture]);
  const upload = await saveUpload(createReadStream(fixture),'원본.mp4');
  const inputs = await getInputs([upload.id]);
  assert.equal(inputs[0].hasAudio,true);
  assert.equal(inputs[0].width,192);
  const edit = { inputId:upload.id,name:'편집.mp4',start:0.5,end:2.5,aspect:'9:16',mute:true,speed:2 };
  const [out] = await materializeWork({videos:[edit]},inputs);
  const [info] = await getInputs([out.id]);
  assert.equal(info.width,720);
  assert.equal(info.height,1280);
  assert.equal(info.hasAudio,false);
  assert.ok(Math.abs(info.duration-1)<0.18);
  const [withAudio] = await materializeWork({videos:[{...edit,name:'오디오.mp4',start:1,end:2,aspect:'original',mute:false,speed:.5}]},inputs);
  const [slow] = await getInputs([withAudio.id]);
  assert.equal(slow.hasAudio,true);
  assert.ok(Math.abs(slow.duration-2)<.2);
  assert.equal(inputs[0].size,(await readFile(fixture)).length);
  await assert.rejects(materializeWork({videos:[{...edit,end:200}]},inputs),/원본 재생 시간/);
});

test('Excel cells survive an Office round-trip and presentation content is reusable', async t => {
  await workspace(t);
  if (!await available('pandoc')) return t.skip('pandoc unavailable');
  const items = await materializeWork({ files:[
    { name:'교육비.xlsx',content:'항목\t금액\t코드\n교재\t9500\t0011\n연필\t230\t=sample' },
    { name:'안건.pptx',content:'# 검토\n\n- 자료 검토\n- 일정 확인'},
  ]});
  const [book,slides] = await getInputs(items.map(item => item.id));
  assert.equal(book.kind,'data');
  for (const s of ['교재','9500','0011','=sample']) assert.ok(book.text.includes(s),book.text);
  assert.match(slides.text,/자료 검토/);
});

function textPdf() {
  const stream = 'BT /F1 12 Tf 72 700 Td (Sample agenda) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream'];
  let pdf='%PDF-1.4\n';
  const offsets=[0];
  for (const [index,obj] of objects.entries()) {
    offsets.push(pdf.length);
    pdf+=(index+1)+' 0 obj\n'+obj+'\nendobj\n';
  }
  const start=pdf.length;
  pdf+='xref\n0 6\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n';
  return Buffer.from(pdf);
}
test('PDF text is read from a local attachment', async t => {
  await workspace(t);
  try { await run('pdftotext',['-v']); } catch { return t.skip('pdftotext unavailable'); }
  const input=await saveUpload(Readable.from([textPdf()]),'agenda.pdf');
  const [page]=await getInputs([input.id]);
  assert.match(page.text,/Sample agenda/);
});
