import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { parseVideoTsx, renderTsxVideo } from '../video-render.mjs';

const exec = promisify(execFile);
const source = (w,h) => 'export default function Clip() { return (<Video width={'+w+'} height={'+h+'} fps={24}>' +
  '<Scene seconds={0.5} background="#102B51"><Rect x={30} y={28} width={25} height={15} color="#FF5820"/>' +
  '<Text size={28} motion="rise" enter={0.33} weight="bold">봄이 옵니다</Text></Scene>' +
  '<Scene seconds={0.5} background="#247C4F"><Circle diameter={20} color="#FBD240"/></Scene></Video>); }';

test('선언형 TSX 장면, 글자, 타이밍과 프레임 단위 길이를 읽는다', () => {
  const spec = parseVideoTsx(source(320,180));
  assert.deepEqual([spec.width,spec.height,spec.fps,spec.frames], [320,180,24,24]);
  assert.deepEqual(spec.scenes.map(item=>item.start),[0,12]);
  assert.equal(spec.scenes[0].layers[1].text,'봄이 옵니다');
  assert.throws(()=>parseVideoTsx(source(319,180)),/해상도/);
  assert.throws(()=>parseVideoTsx(source(320,180).replace('seconds={0.5}','seconds={180}')), /180초/);
  assert.throws(()=>parseVideoTsx(source(320,180).replace('width={320}','width={160 * 2}')), /리터럴/);
  assert.throws(()=>parseVideoTsx(source(320,180).replace('diameter={20}', 'diameter={20} unknown="yes"')), /속성/);
});

async function renderTools(t) {
  try {
    const {stdout} = await exec('ffmpeg',['-hide_banner','-filters']);
    if (!/ ass\s+V->V/.test(stdout)) { t.skip('libass unavailable'); return false; }
    await exec('ffprobe',['-version']);
    return true;
  } catch { t.skip('FFmpeg tools unavailable'); return false; }
}

async function frame(path,at) {
  const {stdout} = await exec('ffmpeg', ['-hide_banner','-loglevel','error','-ss',String(at),'-i',path,
    '-frames:v','1','-c:v','rawvideo','-f','rawvideo','-pix_fmt','rgb24','pipe:1'], {encoding:'buffer',maxBuffer:2*1024*1024});
  return stdout;
}

test('한글 가로·세로 영상을 H.264로 렌더링해 장면·도형·문구 픽셀과 애니메이션을 확인한다',async t=>{
  if (!await renderTools(t)) return;
  const dir = await mkdtemp(join(tmpdir(),'tsx-video-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for (const [width,height] of [[320,180],[180,320]]) {
    const path = join(dir,String(width)+'.mp4');
    const meta = await renderTsxVideo({source:source(width,height),outputPath:path});
    assert.deepEqual(meta,{width,height,duration:1,fps:24});
    const {stdout} = await exec('ffprobe',['-v','error','-show_streams','-show_format','-of','json',path]);
    const {streams,format} = JSON.parse(stdout);
    assert.deepEqual([streams[0].width,streams[0].height,streams[0].codec_name,streams[0].pix_fmt,streams[0].nb_frames],[width,height,'h264','yuv420p','24']);
    assert.ok(Math.abs(Number(format.duration)-1)<0.05);
    const start=await frame(path,0), late=await frame(path,.38), next=await frame(path,.75);
    assert.ok(!start.equals(late));
    const at = (buf,x,y) => [...buf.subarray((y*width+x)*3,(y*width+x)*3+3)];
    const [red,green] = at(start, Math.round(width*.30), Math.round(height*.28));
    assert.ok(red>green+80);
    const [r,g,b] = at(next,Math.round(width*.5),Math.round(height*.5));
    assert.ok(r>190 && g>160 && b<110);
    let lit=0;
    for(let y=Math.floor(height*.37);y<height*.60;y++) for(let x=5;x<width-5;x++){
      const px=at(late,x,y);
      if(px.every(value=>value>195)) lit++;
    }
    assert.ok(lit>40,'text pixels are visible: '+lit);
  }
});

test('제공된 로컬 가이드 이미지를 원래 비율로 합성하고 누락된 ID를 알린다',async t=>{
  if (!await renderTools(t)) return;
  const dir = await mkdtemp(join(tmpdir(),'tsx-guide-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path = join(dir,'guide.mp4'), still=join(dir,'still.png');
  await exec('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','color=red:s=80x40','-frames:v','1',still]);
  const decorate='<Circle x={50} y={50} diameter={4} color="#00FF00"/>';
  const src='export default () => <Video width={200} height={200} fps={30}><Scene seconds={1} background="#000000"><Image asset="guide-1-step-1" x={50} y={50} width={80} height={80}/>'+decorate+'</Scene></Video>';
  await assert.rejects(renderTsxVideo({source:src,outputPath:path}),/이미지/);
  await renderTsxVideo({source:src,images:{'guide-1-step-1':await readFile(still)},outputPath:path});
  const result=await frame(path,0.5);
  const at=(x,y)=>[...result.subarray((200*y+x)*3,(200*y+x)*3+3)];
  assert.ok(at(50,100)[0]>190,'red screenshot');
  assert.ok(at(50,40)[0]<20,'respects screenshot aspect');
  assert.ok(at(100,100)[1]>170,'authored overlay above screenshot');
});
