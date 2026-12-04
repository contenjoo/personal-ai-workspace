import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {createServer} from '../server.mjs';

test('팀 최종 결과 하나의 MP4 재생·탐색, 참여 기록과 중복 복구',async t=>{
  const root=await mkdtemp(join(tmpdir(),'models-movie-test-'));
  process.env.GYEOT_HOME=root;
  const scene='export default () => (<Video width={320} height={180} fps={24}><Scene seconds={1}><Text>시작</Text></Scene></Video>);';
  const calls=[];
  const server=createServer({providers:async()=>[],runWork:async ({provider,model,members,previous,request})=>{
    calls.push([provider,model]);
    if(request==='같은 모델 팀'){
      assert.deepEqual(members,[{provider:'claude',model:'sonnet'},{provider:'claude',model:'sonnet'}]);
      return {team:members.map((member,index)=>({...member,role:index?'member':'lead',
        assignment:index?'예문 검토':'한글 원고',status:'done'})),title:'공동 원고',body:'두 과제를 반영한 본문'};
    }
    if(request==='비교'){
      assert.equal(previous.length,0);
      assert.equal(members.length,2);
      return {team:members.map((m,i)=>({...m,role:i?'member':'lead',status:'done',assignment:i?'제목 작성':'장면 구현'})),title:'영상',body:'봄과 여름',compositions:[{name:'봄.mp4',tsx:scene}]};
    }
    assert.ok(previous[0].body.includes('봄') && previous[0].body.includes('여름'));
    assert.equal(previous[0].team[1].assignment,'제목 작성');
    return {title:'이어서',body:'둘 다 확인했습니다.'};
  }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve)); await rm(root,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=body=>fetch(origin+'/api/work',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const models=[{provider:'codex',model:'gpt-test'},{provider:'claude',model:'sonnet'}];
  const data={models,request:'비교',clientRequestId:randomUUID()};
  const first=await post(data);
  assert.equal(first.status,201);
  const a=await first.json();
  assert.deepEqual(a.team.map(r=>[r.provider,r.model]),models.map(m=>[m.provider,m.model]));
  assert.equal(a.responses,undefined);
  const [movie,code]=a.artifacts;
  assert.equal(a.artifacts.length,2);
  const path=origin+'/api/artifacts/'+movie.id;
  const part=await fetch(path+'/preview',{headers:{Range:'bytes=0-31'}});
  assert.equal(part.status,206);assert.match(part.headers.get('content-type'),/video\/mp4/);
  assert.match(part.headers.get('content-range'),/^bytes 0-31\//);assert.equal((await part.arrayBuffer()).byteLength,32);
  const end=await fetch(path+'/preview',{headers:{Range:'bytes=-24'}});
  assert.equal(end.status,206);assert.equal((await end.arrayBuffer()).byteLength,24);
  assert.equal((await fetch(path+'/preview',{headers:{Range:'bytes=9999999999-'}})).status,416);
  assert.equal((await fetch(path+'/preview',{method:'HEAD'})).headers.get('content-length'),String(movie.size));
  assert.match((await fetch(path)).headers.get('content-disposition'),/^attachment/);
  assert.equal(await(await fetch(origin+'/api/artifacts/'+code.id)).text(),scene);
  assert.equal((await fetch(origin+'/api/artifacts/'+code.id+'/preview')).status,404);
  assert.equal((await post(data)).status,200);assert.equal(calls.length,1);
  assert.equal((await post({...data,models:models.slice(0,1)})).status,409);
  const b=await(await post({models:[models[1]],previousTaskId:a.id,request:'이어서'})).json();
  assert.equal(b.parentId,a.id);assert.match(b.body,/둘 다/);
  const sameModel=await post({request:'같은 모델 팀',models:[models[1],models[1]]});
  assert.equal(sameModel.status,201);
  const shared=await sameModel.json();
  assert.deepEqual(shared.team.map(m=>m.assignment),['한글 원고','예문 검토']);
  assert.equal(shared.body,'두 과제를 반영한 본문');
  assert.equal(shared.responses,undefined);
  assert.equal((await post({request:'팀원 초과',models:Array(4).fill(models[0])})).status,400);
});
