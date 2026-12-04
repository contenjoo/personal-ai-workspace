import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {createServer} from '../server.mjs';

test('saved Canva draft actions, retry and pending feedback on the chat screen',
 {skip:!process.env.WORKSPACE_BROWSER_LIVE_TEST,timeout:40000},async t=>{
  const server=createServer();
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  const origin='http://127.0.0.1:'+server.address().port;
  const id='00000000-0000-4000-8000-000000000017';
  const entry={id,provider:'codex',createdAt:'2026-01-01T00:00:00Z',request:'예시 문구 변경',body:'새 문구로 변경할까요?',title:'Canva 초안',
    sources:[{title:'예시 디자인',url:'https://www.canva.com/design/DAmock/view'}],canvaDraft:{state:'pending',format:'png'}};
  const browser=await chromium.launch(process.env.WORKSPACE_CHROME_PATH?{executablePath:process.env.WORKSPACE_CHROME_PATH}:{channel:'chrome'});
  t.after(async()=>{await browser.close();await new Promise(done=>server.close(done));});
  const page=await browser.newPage();
  let calls=0;
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/state') return route.fulfill({json:{tasks:[entry]}});
    if(path==='/api/tasks/'+id+'/canva') {
      const {action}=route.request().postDataJSON();calls++;
      if(calls===1) return route.fulfill({status:503,json:{error:'연결을 확인하세요.'}});
      assert.equal(action,calls===2?'commit':'export');
      entry.canvaDraft.state=calls===2?'export_failed':'exported';
      return route.fulfill({json:{task:entry}});
    }
    return route.fulfill({json:{}});
  });
  await page.goto(origin+'/#task/'+id);
  const commit=page.getByRole('button',{name:'변경 적용',exact:true});
  await commit.click();
  await page.getByText('연결을 확인하세요.').waitFor();
  await commit.click();
  const retry=page.getByRole('button',{name:'파일 다시 받기',exact:true});
  await retry.click();await retry.waitFor({state:'detached'});
  assert.equal(calls,3);
  entry.canvaDraft.state='unknown';
  for (const original of ['https://www.canva.com/design/DAmock/view','https://www.canva.com/d/example','https://canva.link/example']) {
    entry.sources[0].url=original;await page.reload();
    assert.equal(await page.getByRole('link',{name:'Canva 원본 보기'}).getAttribute('href'),original);
  }
  assert.equal(await commit.count(),0);
  entry.canvaDraft={state:'exporting',format:'png',retryAfter:Date.now()+1000};await page.reload();
  await retry.waitFor();
  assert.equal(await commit.count(),0);
});