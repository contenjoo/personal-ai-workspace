import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {chromium} from "playwright-core";
import {createServer} from "../server.mjs";

test("import local history on mobile, read its messages safely, and continue in the same chat",{
  skip:!process.env.WORKSPACE_BROWSER_LIVE_TEST,timeout:45000,
},async t=>{
  const home=await mkdtemp(join(tmpdir(),"workspace-local-history-ui-"));
  const priorHome=process.env.GYEOT_HOME;
  process.env.GYEOT_HOME=home;
  const server=createServer();
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+server.address().port;
  const browser=await chromium.launch(process.env.WORKSPACE_CHROME_PATH?{executablePath:process.env.WORKSPACE_CHROME_PATH}:{channel:"chrome"});
  t.after(async()=>{
    await browser.close();
    await new Promise(resolve=>server.close(resolve));
    if(priorHome===undefined) delete process.env.GYEOT_HOME;else process.env.GYEOT_HOME=priorHome;
    await rm(home,{recursive:true,force:true});
  });
  const context=await browser.newContext({viewport:{width:390,height:844},timezoneId:"Asia/Seoul"});
  const provider={id:"codex",label:"Codex",available:true,models:[{id:"sample",label:"테스트 모델"}]};
  const native={id:randomUUID(),provider:"codex",request:"오늘 메모",title:"오늘 메모",body:"기존 결과",createdAt:"2026-12-01T06:00:00Z"};
  const anchor={id:randomUUID(),provider:"claude",title:"오래된 원고",request:"제목",body:"요약 자리",createdAt:"2026-12-02T05:00:00Z",
    localHistory:{provider:"claude",updatedAt:"2026-09-16T03:00:00Z",count:26}};
  const follow={id:randomUUID(),provider:"codex",request:"이 원고를 이어서 써 줘",title:"이어 쓴 원고",body:"다음 장입니다.",parentId:anchor.id,createdAt:"2026-12-02T05:03:00Z"};
  const messages=Array.from({length:26},(_,i)=>({role:i%2?"assistant":"user",text:"발화 "+(i+1)}));
  messages.at(-1).text="**마지막 답변**\n\n<script>window.__unsafeRendered=true</script>\n\n![그림](https://untrusted.invalid/remote.png) ![로컬](file:///private/tmp/local.png)";
  const match={id:"claude-opaque",provider:"claude",title:anchor.title,updatedAt:anchor.localHistory.updatedAt,project:"원고 작업"};
  const primary=Array.from({length:26},(_,i)=>({id:"codex-"+i,provider:"codex",title:"코덱스 "+(i+1),updatedAt:"2026-10-01T07:37:00Z"}));
  const tasks=[native];const imports=[],queries=[],foreground=[],automatic=[],errors=[];
  let reads=0,rejectSearch=true,rejectTranscript=true;
  await context.route("**/api/**",async route=>{
    const req=route.request(), url=new URL(req.url()),path=url.pathname;
    if(path==="/api/state") return route.fulfill({json:{providers:[provider],tasks}});
    if(path==="/api/entrusted") return route.fulfill({json:{jobs:[]}});
    if(path==="/api/local-history") {
      const source=url.searchParams.get("provider"),q=url.searchParams.get("q"),offset=Number(url.searchParams.get("offset"));
      assert.equal(url.searchParams.get("limit"),"25");queries.push({source,q,offset});
      if(q==="실패" && rejectSearch) {rejectSearch=false;return route.fulfill({status:503,json:{error:"테스트 조회 실패"}});}
      const filtered=(source==="claude"?[match]:primary).filter(item=>!q || item.title.includes(q));
      return route.fulfill({json:{items:filtered.slice(offset,offset+25),hasMore:filtered.length>offset+25,total:filtered.length}});
    }
    if(path==="/api/local-history/import") {
      const data=req.postDataJSON();imports.push(data);assert.deepEqual(data,{id:match.id});
      match.taskId=anchor.id;tasks.push(anchor);
      return route.fulfill({json:{taskId:anchor.id,imported:true}});
    }
    if(path==="/api/local-history/chat/"+anchor.id) {
      reads++;if(rejectTranscript) {rejectTranscript=false;return route.fulfill({status:503,json:{error:"대화 원문 재시도"}});}
      return route.fulfill({json:{provider:"claude",title:anchor.title,messages}});
    }
    if(path==="/api/work") {foreground.push(req.postDataJSON());tasks.push(follow);return route.fulfill({json:follow});}
    return route.fulfill({json:{}});
  });
  await context.route("https://untrusted.invalid/**",route=>{automatic.push(route.request().url());return route.abort();});
  const page=await context.newPage();
  page.on("pageerror",e=>errors.push(e.message));await page.goto(origin);
  await page.getByText("오늘 메모",{exact:true}).first().waitFor({state:"attached"});
  assert.equal(queries.length,0);
  await page.locator("#menu-toggle").click();await page.locator("#side-menu [data-open=local-history]").click();
  const panel=page.locator("#local-history"), search=panel.getByRole("searchbox");
  await panel.getByRole("button",{name:"더 보기",exact:true}).click();
  await panel.getByText("코덱스 26",{exact:true}).waitFor();assert.equal(queries.at(-1).offset,25);
  await panel.getByText("Claude Code",{exact:true}).click();
  await panel.getByText(anchor.title,{exact:true}).waitFor();
  await search.fill("실패");await panel.getByText("테스트 조회 실패").waitFor();
  await panel.getByRole("button",{name:"다시 불러오기"}).click();await panel.getByText("일치하는 대화가 없습니다.").waitFor();
  await search.fill("오래된");await panel.getByRole("button",{name:"오래된 원고 가져오기"}).click();
  await page.waitForURL("**/#task/"+anchor.id);
  const thread=page.locator("#messages");
  await thread.getByText("대화 원문 재시도").waitFor();
  await thread.getByRole("button",{name:"다시 불러오기"}).click();
  await thread.locator("strong",{hasText:"마지막 답변"}).waitFor();
  assert.equal(await thread.locator("[data-local-role]").count(),24);
  await thread.getByRole("button",{name:"이전 메시지 더 보기"}).click();
  assert.deepEqual(await thread.locator("[data-local-role]").evaluateAll(rows=>rows.map(row=>row.dataset.localRole)),messages.map(message=>message.role));
  assert.equal(await thread.locator("img,script,iframe").count(),0);
  assert.equal(await page.evaluate(()=>Boolean(window.__unsafeRendered)),false);
  assert.equal(await thread.getByText("요약 자리").count(),0);
  assert.ok(!await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth));
  assert.equal((await page.locator("#recent-tasks [data-task-id]").first().getAttribute("data-task-id")),native.id);
  assert.match(await page.locator("#recent-tasks").innerText(),/Claude Code 기록/);
  await page.locator("#request").fill(follow.request);await page.locator("#submit-task").click();
  await thread.getByText(follow.body,{exact:true}).waitFor();
  assert.equal(foreground[0].previousTaskId,anchor.id);
  assert.equal(await thread.locator("[data-local-role]").count(),26);
  assert.equal(reads,2);
  await page.goto(origin+"/?reopen#local-history");await panel.getByText("코덱스 1",{exact:true}).waitFor();
  await panel.getByText("Claude Code",{exact:true}).click();await panel.getByRole("button",{name:"오래된 원고 대화 열기"}).click();
  await page.waitForURL(url=>url.hash==="#task/"+anchor.id);await thread.getByText("마지막 답변",{exact:true}).waitFor();
  assert.equal(imports.length,1);
  await page.locator("#menu-toggle").click();await page.locator("#side-menu [data-open=history]").click();
  await page.locator("#history-query").fill("Claude Code");
  assert.match(await page.locator("#task-list").innerText(),/Claude Code 기록 · 2026\. 9\. 16/);
  await page.locator("#history [data-open=local-history]").click();
  assert.equal(await page.locator("dialog[open]").count(),1);
  assert.deepEqual(automatic,[]);assert.deepEqual(errors,[]);
});
