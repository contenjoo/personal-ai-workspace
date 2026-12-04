import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {chromium} from "playwright-core";
import {createServer} from "../server.mjs";

test("desktop release notices preserve the chat, follow visibility, and offer version-specific trusted downloads",{
  skip:!process.env.WORKSPACE_BROWSER_LIVE_TEST,timeout:45000
},async t=>{
  const home=await mkdtemp(join(tmpdir(),"workspace-updates-ui-")),prior=process.env.GYEOT_HOME;
  process.env.GYEOT_HOME=home;
  const server=createServer();await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const browser=await chromium.launch(process.env.WORKSPACE_CHROME_PATH?{executablePath:process.env.WORKSPACE_CHROME_PATH}:{channel:"chrome"});
  t.after(async()=>{
    await browser.close();await new Promise(resolve=>server.close(resolve));
    if(prior===undefined)delete process.env.GYEOT_HOME;else process.env.GYEOT_HOME=prior;
    await rm(home,{recursive:true,force:true});
  });
  const origin="http://127.0.0.1:"+server.address().port, repo="https://github.com/contenjoo/personal-ai-workspace/releases/";
  const available=(version,asset)=>({state:"available",currentVersion:"2.1.0",latestVersion:version,
    releaseUrl:repo+"tag/v"+version,downloadUrl:repo+"download/v"+version+"/"+asset});
  const mac="Workspace-macOS-arm64.dmg",win="Workspace-Windows-x64-Setup.exe",hour=3600000;
  const calls=[],external=[],errors=[];let result=available("2.2.0",mac);
  const context=await browser.newContext({viewport:{width:1200,height:850}});
  await context.route("**/api/**",route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.pathname.startsWith("/api/desktop/updates")) {
      calls.push({path:url.pathname,query:url.search,method:req.method(),body:req.postData()});return route.fulfill({json:result});
    }
    if(url.pathname==="/api/entrusted")return route.fulfill({json:{jobs:[]}});
    return route.fulfill({json:{providers:[],tasks:[]}});
  });
  await context.route("https://github.com/**",route=>{
    external.push({url:route.request().url(),ref:route.request().headers().referer});
    return route.fulfill({contentType:"text/plain",body:"Test release"});
  });
  const page=await context.newPage();page.setDefaultTimeout(6000);page.on("pageerror",error=>errors.push(error.message));
  await page.clock.install({time:new Date("2026-10-01T09:00:00Z")});
  await page.goto(origin);
  const notice=page.locator("#update-notice"), settings=page.locator("#settings"), check=settings.locator("#update-check");
  await notice.getByText("새 버전 2.2.0").waitFor();
  assert.equal(await notice.getByRole("link",{name:"설치 파일 다운로드"}).getAttribute("href"),result.downloadUrl);
  assert.equal(await notice.getByRole("link",{name:"출시 정보"}).getAttribute("href"),result.releaseUrl);
  assert.equal(calls.length,1);assert.deepEqual(external,[]);
  const request=page.locator("#request"),draft="발송 전 비공개 초안입니다.";
  await request.fill(draft);await request.focus();
  const setHidden=hidden=>page.evaluate(value=>{
    Object.defineProperty(document,"hidden",{value,configurable:true});document.dispatchEvent(new Event("visibilitychange"));
  },hidden);
  const justBefore=await request.evaluate(el=>el===document.activeElement);
  await setHidden(true);await page.clock.fastForward(2*hour);assert.equal(calls.length,1);
  result=available("2.3.0",win);
  await setHidden(false);await notice.getByText("새 버전 2.3.0").waitFor();assert.equal(calls.length,2);
  assert.equal(await request.inputValue(),draft);assert.equal(await request.evaluate(el=>el===document.activeElement),justBefore);
  await page.clock.fastForward(hour-1000);assert.equal(calls.length,2);
  await page.clock.fastForward(2000);await page.waitForFunction(()=>!document.getElementById("update-check").disabled);
  assert.equal(calls.length,3);
  const popupEvent=context.waitForEvent("page");await notice.getByRole("link",{name:"설치 파일 다운로드"}).click();
  const popup=await popupEvent;await popup.waitForLoadState();await popup.close();
  assert.deepEqual(external,[{url:result.downloadUrl,ref:undefined}]);
  await notice.getByRole("button",{name:"이 버전 알림 닫기"}).click();assert.equal(await notice.isVisible(),false);
  await page.reload();await page.waitForFunction(()=>!document.getElementById("update-check").disabled);
  await page.locator("#side-menu [data-open=settings]").click();
  await settings.getByText("현재 버전 2.1.0",{exact:true}).waitFor();assert.equal(await notice.isVisible(),false);
  assert.equal(await settings.getByRole("link",{name:"설치 파일 다운로드"}).getAttribute("href"),result.downloadUrl);
  result={...available("2.4.0",mac),stale:true,checkedAt:"2026-10-01T03:00:00Z"};
  await check.click();await settings.getByText(/마지막으로 확인된 새 버전은 2.4.0/).waitFor();
  assert.equal(calls.at(-1).method,"POST");assert.equal(calls.at(-1).path,"/api/desktop/updates/check");
  assert.ok(await notice.isVisible());
  result={...available("2.5.0",mac),downloadUrl:"https://github.com/other/account/releases/download/v2.5.0/"+mac,releaseUrl:"https://github.com.attacker.invalid/path"};
  await check.click();await settings.getByText("새 버전은 2.5.0입니다.").waitFor();
  assert.equal(await notice.isVisible(),false);assert.equal(await settings.locator("#update-settings-links a").count(),0);
  result={state:"current",currentVersion:"2.5.0",stale:true,checkedAt:"2026-10-01T03:00:00Z"};
  await check.click();await settings.getByText(/마지막 확인 당시 설치할 새 버전이 없었습니다/).waitFor();
  result={state:"current",currentVersion:"2.5.1",latestVersion:"2.5.0"};await check.click();
  await settings.getByText("설치할 새 버전이 없습니다.",{exact:true}).waitFor();
  result={state:"unsupported",currentVersion:"2.5.0-beta.1"};await check.click();
  await settings.getByText("설치판에서 업데이트를 확인할 수 있습니다.").waitFor();
  assert.equal(await check.isVisible(),false);await settings.getByText("현재 버전 2.5.0-beta.1").waitFor();
  const last=calls.length;await page.clock.fastForward(3*hour);assert.equal(calls.length,last);
  assert.ok(calls.every(c=>!c.query && (c.method==="POST" ? c.body==="{}" : c.body===null)));
  assert.deepEqual(errors,[]);
});
