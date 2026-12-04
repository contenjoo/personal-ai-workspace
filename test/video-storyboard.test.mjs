import test from 'node:test';
import assert from 'node:assert/strict';
import {repairComposition} from '../video-storyboard.mjs';
import {parseVideoTsx} from '../video-render.mjs';

test('모델의 오류난 코드에서 구도와 한글·영문·특수문자를 보존하는 TSX로 복구한다', async()=>{
  const caption='“봄 {&}” <join/> "John\'s" & 여행\nA path \\n';
  const evidence={guide:{title:'워크숍',steps:[{number:1,description:'시작',asset:'joo-step-1'}]}};
  const composition={name:'수업.mp4',tsx:'export default () => <Video width={>/>'};
  const result=await repairComposition({composition,request:'강의 안내 영상을 만들어줘',evidence,problem:new Error('TSX')},async (_,payload,shape)=>{
    assert.equal(payload.previousSource,composition.tsx);
    assert.equal(payload.guide.steps[0].description,'시작');
    assert.deepEqual(payload.availableAssets,['joo-step-1']);
    assert.equal(shape.additionalProperties,false);
    const types=shape.properties.scenes.items.properties.layers.items.anyOf;
    assert.deepEqual(types.find(t=>t.properties.type.enum[0]==='Image').properties.asset.enum,['joo-step-1']);
    return {width:720,height:1280,fps:30,scenes:[{seconds:1.75,background:'#123',layers:[
      {type:'Image',asset:'joo-step-1',width:80,height:55,x:50,y:42,motion:'fade',at:null,until:null,enter:null},
      {type:'Text',text:caption,size:40,weight:'bold',align:'center',color:'#fff',x:50,y:82,motion:'rise',at:0.25,enter:0.5,until:1.75},
    ]}]};
  });
  const rendered=parseVideoTsx(result.tsx);
  assert.equal(result.name,'수업.mp4');
  assert.deepEqual(rendered.assets,['joo-step-1']);
  assert.equal(rendered.scenes[0].background,'#112233');
  assert.equal(rendered.scenes[0].layers[1].text,caption);
  assert.deepEqual([rendered.width,rendered.height,rendered.fps],[720,1280,30]);
});
test('코드펜스·JSON·태그 사이의 이중 개행이 있으면 추가 모델 호출 없이 복구한다',async()=>{
  const source='export default () => (\n  <Video><Scene><Text>가이드</Text></Scene></Video>\n);';
  for (const wrapped of [String.fromCharCode(96).repeat(3)+'tsx\n'+source+'\n'+String.fromCharCode(96).repeat(3),JSON.stringify(source),source.replaceAll('\n','\\n')]){
    const result=await repairComposition({composition:{name:'a.mp4',tsx:wrapped}},()=>assert.fail('unexpected AI call'));
    assert.equal(parseVideoTsx(result.tsx).scenes[0].layers[0].text,'가이드');
  }
});
test('근거에 없는 이미지 키를 영상에 넣지 않는다',async()=>{
  const board={width:720,height:720,fps:24,scenes:[{background:'#000000',seconds:1,layers:[{type:'Image',asset:'미확인'}]}]};
  await assert.rejects(repairComposition({composition:{}},(_,payload,shape)=>{
    const types=shape.properties.scenes.items.properties.layers.items.anyOf;
    assert.ok(!types.some(t=>t.properties.type.enum[0]==='Image'));return board;
  }),/이미지 ID/);
});
test('확보한 화면이 30개를 넘어도 두 번째 가이드에서 실제 쓰는 키만 선택해 복구한다',async()=>{
  const guide={title:'첫 자료',steps:Array.from({length:35},(_,i)=>({number:i+1,asset:'joo-step-'+(i+1),description:'안내'}))};
  const second={title:'둘째 자료',steps:[{number:1,asset:'joo-2-step-1',description:'공유 메뉴'}]};
  const r=await repairComposition({composition:{tsx:'<'},evidence:{guide,additionalGuides:[second]}},async(_,input,shape)=>{
    assert.equal(input.availableAssets.length,36);
    assert.equal(input.additionalGuides[0].steps[0].description,'공유 메뉴');
    assert.ok(shape.properties.scenes.items.properties.layers.items.anyOf.at(-1).properties.asset.enum.includes('joo-2-step-1'));
    return {width:720,height:720,fps:24,scenes:[{seconds:1,background:'#000000',layers:[{type:'Image',asset:'joo-2-step-1',width:80,height:60}]}]};
  });
  assert.deepEqual(parseVideoTsx(r.tsx).assets,['joo-2-step-1']);
});
