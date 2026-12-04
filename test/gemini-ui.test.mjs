import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {chromium} from "playwright-core";
import {createServer} from "../server.mjs";

test("Gemini connection, CLI history, usage and team selection through the workspace",{
  skip:!process.env.WORKSPACE_BROWSER_LIVE_TEST,timeout:45000,
},async t=>{
  const home=await mkdtemp(join(tmpdir(),"workspace-gemini-ui-"));
  const prior=process.env.GYEOT_HOME;process.env.GYEOT_HOME=home;
  const server=createServer();
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+server.address().port;
  const browser=await chromium.launch(process.env.WORKSPACE_CHROME_PATH?{executablePath:process.env.WORKSPACE_CHROME_PATH}:{channel:"chrome"});
  t.after(async()=>{
    await browser.close();await new Promise(resolve=>server.close(resolve));
    if(prior===undefined) delete process.env.GYEOT_HOME;else process.env.GYEOT_HOME=prior;
    await rm(home,{recursive:true,force:true});
  });
  const defaultModel={id:"",label:"기본 모델"};
  const gemini={id:"gemini",label:"Gemini · Google Antigravity",installed:false,available:false,models:[defaultModel,{id:"demo-model",label:"선택한 Gemini 모델"}]};
  const providers=[{id:"codex",label:"Codex",available:true,models:[defaultModel]},{id:"claude",label:"Claude",available:true,models:[defaultModel]},gemini];
  const original={id:randomUUID(),provider:"gemini",title:"학습 계획",createdAt:"2026-09-07T04:00:00Z",localHistory:{provider:"gemini",updatedAt:"2026-09-07T04:00:00Z",count:2}};
  const messages=[{role:"user",text:"첫 주에는 뭘 할까?"},{role:"assistant",text:"**도입 활동**을 정해요."}];
  const activity=[{kind:"work",label:"초안 작성",at:"2026-09-07T04:02:00Z",agentIndex:0}];
  const tasks=[],jobs=[],auth=[],requests=[],background=[],errors=[];
  const context=await browser.newContext({viewport:{width:320,height:820}});
  await context.route("**/api/**",async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    const send=json=>route.fulfill({json});
    if(path==="/api/state") return send({providers,tasks});
    if(path==="/api/auth/gemini/start") {auth.push(req.postDataJSON());return send({opened:auth.length>1});}
    if(path==="/api/local-history") {
      const source=url.searchParams.get("provider");
      const matches=source==="gemini"?[{id:"gemini-session",provider:"gemini",title:original.title,updatedAt:original.createdAt}]:[];
      return send({items:matches,total:matches.length,hasMore:false});
    }
    if(path==="/api/local-history/import") {
      assert.deepEqual(req.postDataJSON(),{id:"gemini-session"});tasks.push(original);return send({imported:true,taskId:original.id});
    }
    if(path==="/api/local-history/chat/"+original.id) return send({provider:"gemini",title:original.title,messages});
    if(path==="/api/work") {
      const data=req.postDataJSON();requests.push(data);
      const task={id:randomUUID(),request:data.request,provider:data.provider,model:data.model,title:"학습 계획 보완",body:"두 번째 주를 추가했어요.",team:data.models,activity,parentId:data.previousTaskId,createdAt:"2026-09-07T04:03:00Z"};
      tasks.push(task);return send(task);
    }
    if(path==="/api/entrusted" && req.method()==="POST") {
      const data=req.postDataJSON();background.push(data);
      const job={id:randomUUID(),anchorTaskId:randomUUID(),request:data.request,schedule:data.schedule,team:data.models,status:"queued",previousTaskId:data.previousTaskId,activity};
      jobs.push(job);
      const task={id:job.anchorTaskId,entrustedAnchor:true,entrustedJobId:job.id,provider:"gemini",request:data.request,title:"맡긴 일",body:"등록했어요.",parentId:data.previousTaskId,createdAt:"2026-09-07T04:04:00Z"};
      tasks.push(task);return send({job,task});
    }
    if(path==="/api/entrusted") return send({jobs});
    if(path==="/api/usage") return send({providers:[{provider:"gemini",label:gemini.label,connected:true,detail:"확인된 한도 없음",workspace:{calls:2,measuredCalls:1,inputTokens:4,outputTokens:3}}]});
    return send({});
  });
  const page=await context.newPage();page.setDefaultTimeout(7000);
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto(origin+"/#local-history");
  const history=page.locator("#local-history");
  for(const name of ["Codex","Claude Code","Gemini CLI"]) assert.ok(await history.getByText(name,{exact:true}).isVisible());
  assert.equal(await history.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await history.getByText("Gemini CLI",{exact:true}).click();
  await history.getByRole("button",{name:"학습 계획 가져오기"}).click();
  await page.waitForURL("**/#task/"+original.id);
  const thread=page.locator("#messages");
  await thread.getByText("도입 활동",{exact:true}).waitFor();
  assert.equal(await thread.locator("[data-local-role=assistant] .local-message-label").innerText(),"Gemini");
  await page.setViewportSize({width:1200,height:850});
  assert.match(await page.locator("#recent-tasks").innerText(),/학습 계획\s*Gemini 기록/);

  await page.locator("#manage-providers").click();
  const connections=page.locator("#connections");
  const row=connections.locator(".credential").filter({hasText:gemini.label});
  assert.equal(await row.getByRole("link",{name:"Antigravity CLI 설치 안내"}).getAttribute("href"),"https://antigravity.google/docs/getting-started?tab=cli");
  gemini.installed=true;await connections.locator("#refresh").click();
  await row.getByRole("button",{name:"Google 계정 연결"}).click();
  await row.locator(".feedback.error").waitFor();
  await row.getByRole("button",{name:"Google 계정 연결"}).click();
  await row.getByText(/Google 계정으로 로그인한 뒤/).waitFor();assert.deepEqual(auth,[{},{}]);
  gemini.available=true;await connections.locator("#refresh").click();await row.getByText("사용 가능",{exact:true}).waitFor();
  await connections.locator("[data-close]").click();
  await page.locator("#provider").selectOption("gemini");
  await page.locator("#chat-models summary").click();
  await page.locator("#primary-model").selectOption("demo-model");
  await page.locator("#auto-team").check();
  await page.locator("#request").fill("두 번째 주 계획도 써 줘");await page.locator("#submit-task").click();
  await thread.getByText("두 번째 주를 추가했어요.",{exact:true}).waitFor();
  const roster=[{provider:"gemini",model:"demo-model"},{provider:"codex",model:""},{provider:"claude",model:""}];
  assert.equal(requests[0].previousTaskId,original.id);assert.equal(requests[0].provider,"gemini");assert.deepEqual(requests[0].models,roster);
  assert.equal(await thread.locator(".seat-icon[data-provider=gemini]").count(),1);
  await page.locator("#request").fill("다음 주 계획을 정리해 줘");await page.locator("#entrusted-mode").check();await page.locator("#submit-task").click();
  await page.locator("#task-status").getByText(/맡겼|등록|맡긴/).waitFor();
  assert.equal(background[0].provider,"gemini");assert.deepEqual(background[0].models,roster);
  await page.locator("[data-open=entrusted]").click();
  await page.locator("#entrusted-list summary",{hasText:"작업 과정"}).click();
  await page.locator("#entrusted-list").getByText("선택한 Gemini 모델",{exact:true}).waitFor();
  await page.locator("#entrusted [data-close]").click();
  await page.locator("[data-open=usage]").click();await page.locator("#usage-content").getByText("확인된 한도 없음").waitFor();
  assert.deepEqual(errors,[]);
});
