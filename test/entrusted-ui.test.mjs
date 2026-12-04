import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright-core";
import {createServer} from "../server.mjs";

test("entrusting a chat validates its scope and restores separate runs into the original thread",{
  skip:!process.env.WORKSPACE_BROWSER_LIVE_TEST,timeout:50000
},async t=>{
  const home=await mkdtemp(join(tmpdir(),"entrusted-ui-"));
  const previousHome=process.env.GYEOT_HOME;process.env.GYEOT_HOME=home;
  const server=createServer();
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+server.address().port;
  const browser=await chromium.launch(process.env.WORKSPACE_CHROME_PATH?{executablePath:process.env.WORKSPACE_CHROME_PATH}:{channel:"chrome"});
  t.after(async()=>{
    await browser.close();await new Promise(resolve=>server.close(resolve));
    if(previousHome===undefined)delete process.env.GYEOT_HOME;else process.env.GYEOT_HOME=previousHome;
    await rm(home,{recursive:true,force:true});
  });
  const context=await browser.newContext({viewport:{width:1200,height:820},timezoneId:"Asia/Seoul"});
  const parent={id:randomUUID(),provider:"codex",createdAt:"2026-12-01T03:00:00Z",title:"원래 대화",request:"회의 준비",body:"자료가 준비됐습니다."};
  const provider={id:"codex",label:"Codex",available:true,models:[{id:"sample",label:"선택한 모델"}]};
  const request="평일 아침 8시, 회의 자료 폴더에 새 파일이 있으면 회의 준비 문서를 만들어 줘.";
  const jobId=randomUUID(),folder={id:randomUUID(),name:"회의 자료"};
  const anchor={id:randomUUID(),provider:"codex",createdAt:"2026-12-02T03:00:00Z",title:"맡긴 일",request,
    body:"등록했습니다.",parentId:parent.id,entrustedAnchor:true,entrustedJobId:jobId};
  const results=[parent];let job,posted,foregroundPosts=0;
  await context.route("**/api/**",async route=>{
    const path=new URL(route.request().url()).pathname,method=route.request().method();
    if(path==="/api/state")return route.fulfill({json:{providers:[provider],tasks:results}});
    if(path==="/api/entrusted/folder")return route.fulfill({json:{folder}});
    if(path==="/api/entrusted" && method==="GET")return route.fulfill({json:{jobs:job?[job]:[]}});
    if(path==="/api/entrusted" && method==="POST"){
      posted=route.request().postDataJSON();
      job={id:jobId,request,schedule:posted.schedule,status:"scheduled",folderName:folder.name,
        anchorTaskId:anchor.id,previousTaskId:parent.id,nextRunAt:"2026-12-03T23:00:00Z"};
      results.push(anchor);return route.fulfill({json:{job,task:anchor}});
    }
    if(path.startsWith("/api/entrusted/"+jobId+"/")) {
      job.paused=path.endsWith("/pause");job.status=job.paused?"paused":"scheduled";
      return route.fulfill({json:{job}});
    }
    if(path==="/api/work")foregroundPosts++;
    return route.fulfill({json:{}});
  });
  const page=await context.newPage();const errors=[];page.on("pageerror",e=>errors.push(e.message));
  await page.goto(origin+"/#task/"+parent.id);
  await page.locator("#request").fill(request);
  await page.locator("#submit-task").click();
  assert.ok(await page.locator("#entrusted-mode").isChecked());
  assert.equal(await page.locator("#entrusted-kind").inputValue(),"weekdays");
  assert.equal(await page.locator("#entrusted-time").inputValue(),"08:00");
  await page.locator("#submit-task").click();
  await page.getByText("확인할 자료 폴더를 먼저 선택해 주세요.").waitFor();
  await page.locator("#entrusted-pick").click();await page.locator("#entrusted-existing-wrap").waitFor();
  await page.locator("#submit-task").click();
  await page.waitForURL("**/#task/"+anchor.id);
  assert.equal(posted.previousTaskId,parent.id);assert.equal(posted.folderId,folder.id);
  assert.equal(posted.includeExisting,false);assert.equal(posted.schedule.timeZone,"Asia/Seoul");
  assert.equal(foregroundPosts,0);
  await page.locator("[data-open=entrusted]").click();
  await page.getByRole("button",{name:"반복 일시정지"}).click();
  await page.getByRole("button",{name:"반복 재개"}).click();
  await page.getByRole("button",{name:"업무 취소",exact:true}).click();
  await page.getByRole("button",{name:"계속 맡기기",exact:true}).click();
  await page.getByRole("button",{name:"원래 대화 열기"}).click();
  await page.locator("#entrusted").waitFor({state:"hidden"});
  // The actual window disappears. Both runs are delivered before a new window opens.
  await page.close();
  for(const [index,body] of ["첫 번째 결과 파일","두 번째 결과 파일"].entries()) {
    const result={id:randomUUID(),provider:"codex",parentId:anchor.id,entrustedJobId:jobId,
      request,title:"결과 "+(index+1),body,createdAt:"2026-12-0"+(3+index)+"T03:00:00Z"};
    results.push(result);job.taskId=result.id;
  }
  const fresh=await context.newPage();fresh.on("pageerror",e=>errors.push(e.message));
  await fresh.setViewportSize({width:320,height:740});
  await fresh.goto(origin+"/#task/"+parent.id);
  await fresh.locator("#messages").getByText("두 번째 결과 파일",{exact:true}).waitFor();
  assert.equal(await fresh.locator("#messages").getByText("첫 번째 결과 파일",{exact:true}).count(),1);
  assert.equal(await fresh.locator("#messages .user-msg").getByText(request,{exact:true}).count(),1);
  assert.equal(await fresh.locator("#recent-tasks [data-task-id]").count(),1);
  assert.ok(await fresh.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await fresh.locator("#menu-toggle").click();
  await fresh.locator("[data-open=entrusted]").click();
  await fresh.getByRole("button",{name:"대화와 결과 보기"}).click();
  await fresh.waitForURL("**/#task/"+job.taskId);
  assert.deepEqual(errors,[]);
});
