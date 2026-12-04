import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {createServer} from '../server.mjs';

test('an existing assistant reply renders Markdown and preserves the original request and code',
  {skip:!process.env.WORKSPACE_BROWSER_LIVE_TEST,timeout:30000},async()=>{
    const server=createServer();
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+server.address().port;
    const id='00000000-0000-4000-8000-000000000001';
    const entry={
      id,createdAt:'2025-01-01T12:00:00Z',provider:'codex',request:'**원문**',
      title:'테스트 답변',body:[
        '### 내용','', '**강조**와 [예시 문서](https://example.org/read)','',
        '1. 정리','2. 전달','','| 항목 | 개수 |','| --- | ---: |','| 예시 | 2 |','',
        '```html','<em>문자 그대로</em>','```','', '<b>태그 원문</b>',
        '[허용되지 않은 주소](file:///example)', '![그림](https://example.org/picture.png)',
      ].join('\n'),
    };
    let browser;
    try {
      browser=await chromium.launch(process.env.WORKSPACE_CHROME_PATH ?
        {executablePath:process.env.WORKSPACE_CHROME_PATH} : {channel:'chrome'});
      const page=await browser.newPage();
      await page.route('**/api/**',route=>route.fulfill({json:
        new URL(route.request().url()).pathname==='/api/state' ? {tasks:[entry]} : {}}));
      await page.goto(origin+'/#task/'+id);
      const answer=page.locator('.response .workspace-markdown');
      assert.equal(await answer.locator('h3').textContent(),'내용');
      assert.equal(await answer.locator('strong').textContent(),'강조');
      const source=answer.getByRole('link',{name:'예시 문서'});
      assert.equal(await source.getAttribute('href'),'https://example.org/read');
      assert.equal(await source.getAttribute('target'),'_blank');
      assert.equal(await answer.locator('ol li').count(),2);
      assert.equal(await answer.locator('.markdown-table-scroll table tbody td').last().textContent(),'2');
      assert.equal(await answer.locator('pre code').textContent(),'<em>문자 그대로</em>\n');
      assert.equal(await answer.locator('b,em,img,[href^="file:"]').count(),0);
      assert.equal(await page.getByText('**원문**',{exact:true}).count(),1);
    } finally {
      await browser?.close();
      await new Promise(resolve=>server.close(resolve));
    }
});
