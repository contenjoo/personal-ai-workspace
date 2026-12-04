import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openEasyCutArtifact, readEasyCutProjectState, requestsEasyCutOpen, requestsEasyCutState} from '../easycut.mjs';

test('EasyCut handoff opens only a named workspace MP4 and preserves its path across retries', async t => {
  const original = process.env.GYEOT_HOME;
  const home = await mkdtemp(join(tmpdir(),'easycut-handoff-'));
  process.env.GYEOT_HOME = home;
  t.after(async () => { if (original===undefined) delete process.env.GYEOT_HOME; else process.env.GYEOT_HOME=original; await rm(home,{recursive:true,force:true}); });
  const id = randomUUID(), dir=join(home,'work-files','artifacts',id);
  await mkdir(dir,{recursive:true});
  const payload=Buffer.from('synthetic media fixture');
  await writeFile(join(dir,'payload'),payload);
  const name='여름 (1) & 편집.mp4';
  const meta={id,kind:'video',name,size:payload.length};
  const setMeta = info => writeFile(join(dir,'meta.json'),JSON.stringify(info));
  await setMeta(meta);
  const paths=[];
  const deps={command:'test-easycut',open:async (app,path)=>{assert.equal(app,'test-easycut');paths.push(path);}};
  const results=await Promise.all([openEasyCutArtifact(id,deps),openEasyCutArtifact(id,deps)]);
  assert.deepEqual(results[0],{opened:true,name});
  assert.deepEqual(paths,[join(dir,'easycut-media',name),join(dir,'easycut-media',name)]);
  assert.deepEqual(await readFile(paths[0]),payload);
  await writeFile(paths[0],Buffer.alloc(payload.length));
  assert.deepEqual(await readFile(join(dir,'payload')),payload);
  assert.equal((await readdir(dir)).filter(s=>s.startsWith('.easycut-')).length,0);
  await assert.rejects(openEasyCutArtifact('../outside.mp4',deps),/MP4/);
  await assert.rejects(openEasyCutArtifact(id,{...deps,command:null}),/EasyCut을 찾을/);
  await setMeta({...meta,name:'안내.txt',kind:'text'});
  await assert.rejects(openEasyCutArtifact(id,deps),/MP4/);
  await setMeta({...meta,name:'../unsafe.mp4'});
  await assert.rejects(openEasyCutArtifact(id,deps),/경로/);
  if(process.platform !== 'win32'){
    const linkedId=randomUUID(), linkedDir=join(home,'work-files','artifacts',linkedId);
    await mkdir(linkedDir); await writeFile(join(linkedDir,'meta.json'),JSON.stringify({...meta,id:linkedId}));
    await symlink(join(dir,'payload'),join(linkedDir,'payload'));
    await assert.rejects(openEasyCutArtifact(linkedId,deps),/실제 파일/);
  }
  assert.equal(paths.length,2);
});

test('EasyCut native project summary retains clip counts without names, paths or captions',async () => {
  const example = [
    '전체 길이 3.25초, 재생헤드 1.00초, 캔버스 720×1280, 30fps',
    '미디어: private.mov(video, 3.2초, 대본 없음)',
    '트랙 0 (기본): 클립 1개',
    '  - id 00ff0011 | video /private/memo.mp4 | 0.00~3.25초 | 원본 0.00~3.25 | 1배속',
    '트랙 1 음소거: 클립 0개', '자막 2개','  [0] 0.00~2.00 confidential text',
  ].join('\n');
  const read=raw=>readEasyCutProjectState({command:'test-easycut',readState:async()=>raw});
  assert.deepEqual(await read(example),{state:'ready',durationSeconds:3.25,playheadSeconds:1,width:720,height:1280,fps:30,tracks:2,clips:1,hasMedia:true});
  const noClips=example.replace('클립 1개','클립 0개');
  assert.equal((await read(noClips)).state,'library');
  assert.equal((await read(noClips.replace(/미디어:.*/,'미디어: '))).state,'empty');
  assert.equal((await read(null)).state,'inactive');
  assert.equal((await readEasyCutProjectState({command:null})).state,'unavailable');
  await assert.rejects(read('unexpected protocol output'),/요약 형식/);
});

test('only an explicit EasyCut handoff opens media; project-state questions stay read-only',() => {
  for(const request of ['영상 만들어서 EasyCut으로 열어줘','지금 이 영상을 이지컷에 보내 주세요','EasyCut에서 편집해 줘','Open this MP4 in EasyCut.']){
    assert.equal(requestsEasyCutOpen(request),true,request);
  }
  for(const request of ['EasyCut에 연결해줘','EasyCut에서 열지 말아줘','제목은 "EasyCut에서 열어줘"','EasyCut에서 여는 방법이 궁금해','EasyCut 타임라인 상태 알려줘']){
    assert.equal(requestsEasyCutOpen(request),false,request);
  }
  for(const request of ['EasyCut 타임라인 상태 알려줘','이지컷 현재 편집 중인 영상 해상도를 확인해줘']) assert.equal(requestsEasyCutState(request),true);
  for(const request of ['EasyCut 열어줘','캔바 프로젝트 상태 알려줘']) assert.equal(requestsEasyCutState(request),false);
});
