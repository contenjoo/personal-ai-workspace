import {chromium} from 'playwright-core';
import {access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {InputError} from './store.mjs';
import {createPublicProxy,publicUrl,publicDestination} from './browser-network.mjs';

const width=960, height=640;
const supportedBrowsers=process.platform==='win32' ? 'Chrome 또는 Edge' : 'Chrome 또는 Chromium';
const protectedAction=/(?:^|[\s/_.?&=-])(?:login|log-in|sign[\s_-]?(?:in|up|out)|logout|oauth|checkout|purchase|order|payment|book(?:ing)?|reserve|delete|remove|subscribe|send|submit|publish|upload|download)(?:$|[\s/_.?&#=-])|로그인|회원가입|결제|주문|구매|장바구니|예약하기|발송|전송|저장하기|삭제|다운로드/i;
const privateField='input[type=password],input[autocomplete^="cc-"],input[autocomplete="one-time-code"],input[autocomplete="current-password"],input[autocomplete="new-password"]';
const maskedField='input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable]:not([contenteditable="false"])';
const keys=new Set(['Enter','Tab','Shift+Tab','Backspace','Escape','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown']);
const short=(text,limit=180)=>String(text||'').replace(/[\x00-\x1f]/g,' ').replace(/\s+/gu,' ').trim().slice(0,limit);
const error=message=>new InputError(message);
function publicLabel(raw) {
  try {
    const url=publicUrl(raw);
    url.hash='';
    for (const key of [...url.searchParams.keys()]) if(!['q','page','hl','lang','search','query'].includes(key)) url.searchParams.delete(key);
    return url.href;
  } catch { return ''; }
}
async function browserPath() {
  const chromeNames=process.platform==='win32'
    ? [process.env.PROGRAMFILES,process.env['PROGRAMFILES(X86)'],process.env.LOCALAPPDATA].filter(Boolean).flatMap(dir=>[join(dir,'Google','Chrome','Application','chrome.exe'),join(dir,'Microsoft','Edge','Application','msedge.exe')])
    : ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Chromium.app/Contents/MacOS/Chromium','/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser'];
  for(const path of [process.env.WORKSPACE_CHROME_PATH,...chromeNames,chromium.executablePath()].filter(Boolean)) {
    try {await access(path,constants.X_OK);return path;} catch {}
  }
  return null;
}

function checkSurface(page) {
  if(page.url()!=='about:blank') publicUrl(page.url());
}
async function protectedInputs(page) {
  const counts=await Promise.all(page.frames().map(frame=>frame.locator(privateField).filter({visible:true}).count().catch(()=>1)));
  return counts.some(n=>n>0);
}
async function validateDestination(url) {
  await publicDestination(url.hostname).catch(()=>{throw error('공개 인터넷 주소로 연결할 수 없습니다.');});
}
function readPage() {
  const clean=(v,len)=>String(v||'').replace(/\s+/g,' ').trim().slice(0,len);
  const visible=e=>!!(e.getClientRects().length && getComputedStyle(e).visibility!=='hidden');
  const name=e=>clean(e.getAttribute('aria-label')||e.innerText||e.querySelector('img[alt]')?.alt||e.title,140);
  const links=Array.from(document.querySelectorAll('a[href]')).slice(0,1500).map((e,index)=>({
    index,label:name(e),href:e.href,usable:visible(e)&&!e.hasAttribute('download')&&!e.relList.contains('external-action'),
  })).filter(it=>it.usable && it.label && /^https?:\/\//i.test(it.href)).slice(0,75);
  const searches=Array.from(document.querySelectorAll('input')).slice(0,300).flatMap((e,index)=>{
    const form=e.form;
    if(!form || !visible(e) || e.disabled || !e.name || form.method.toLowerCase()!=='get') return [];
    if(e.type!=='search' && !/^(?:q|s|query|search|keyword)$/i.test(e.name)) return [];
    return [{index,href:form.action,param:e.name,label:clean(e.getAttribute('aria-label')||e.placeholder||'페이지 검색',90)}];
  }).slice(0,6);
  return {url:location.href,title:clean(document.title,200),text:(document.querySelector('main,[role=main]')||document.body)?.innerText?.slice(0,11000)||'',links,searches};
}

export function createBrowserService({headless=process.platform==='linux'&&!process.env.DISPLAY&&!process.env.WAYLAND_DISPLAY,
  idleMs=15*60*1000,maxSessions=3}={}) {
  const sessions=new Map();
  let opening=0;
  const active=id=>{
    const s=sessions.get(id);
    if(!s || s.closed) throw error('이 브라우저 세션은 끝났습니다. 커넥트에서 새 브라우저를 여세요.');
    s.accessed=Date.now();
    return s;
  };
  const state=s=>{
    const url=publicLabel(s.page?.url());
    return {id:s.id,requestId:s.requestId,mode:s.closed?'closed':s.mode,url,title:url?s.title:'',
      width,height,revision:s.rev,lastAction:s.lastAction,windowVisible:!headless};
  };
  const record=(s,action,label,point)=>{s.lastAction={action,label,at:new Date().toISOString(),...point};};
  function enqueue(s,fn) {
    const result=s.queue.then(()=>{if(s.closed) throw error('종료된 브라우저입니다.');return fn();});
    s.queue=result.catch(()=>{});
    return result;
  }
  function invalidate(s){s.rev++;s.refs.clear();}
  async function shutdown(s) {
    if(s.closing) return s.closing;
    s.closed=true; sessions.delete(s.id);clearInterval(s.timer);
    s.closing=(async()=>{await s.browser.close().catch(()=>{});await s.guard.close().catch(()=>{});})();
    return s.closing;
  }
  function attachPage(s,page) {
    s.page=page; s.title='';invalidate(s);
    page.setDefaultTimeout(6000);page.setDefaultNavigationTimeout(15000);
    page.on('framenavigated',frame=>{
      if(s.closed || page!==s.page || frame!==page.mainFrame()) return;
      invalidate(s); s.title='';
      page.title().then(title=>{if(!s.closed && s.page===page && page.url()===frame.url()) s.title=short(title);}).catch(()=>{});
    });
    page.on('dialog',d=>d.dismiss().catch(()=>{}));
    page.once('close',()=>{
      if(s.closed || page!==s.page) return;
      const prior=s.context.pages().findLast(p=>p!==page && !p.isClosed());
      if(prior) {s.page=prior;invalidate(s);} else void shutdown(s);
    });
  }
  async function start({url='',requestId}={}) {
    if(url) {
      const target=publicUrl(url);
      await validateDestination(target);
      if(protectedAction.test(target.hostname+' '+target.pathname)) throw error('로그인·결제 화면은 직접 조작 모드에서 열어 주세요.');
    }
    if(opening+sessions.size>=maxSessions) throw error('기존 전용 브라우저 하나를 닫은 뒤 새로 열어 주세요.');
    opening++;
    let guard,browser,s;
    try {
      const executablePath=await browserPath();
      if(!executablePath) throw error(supportedBrowsers+'를 설치한 뒤 다시 연결해 주세요.');
      guard=await createPublicProxy();
      browser=await chromium.launch({headless,executablePath,chromiumSandbox:true,
        args:['--disable-quic','--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--disable-extensions','--disable-background-networking','--disable-features=MediaRouter'],
        proxy:guard.proxy});
      const context=await browser.newContext({viewport:{width,height},acceptDownloads:false,serviceWorkers:'block',permissions:[],locale:'ko-KR'});
      s={id:randomUUID(),requestId,browser,guard,context,mode:'agent',closed:false,title:'',rev:0,refs:new Map(),queue:Promise.resolve(),accessed:Date.now(),page:null};
      await context.route('**/*',async route=>{
        const req=route.request();
        try {
          const target=publicUrl(req.url());
          if(s.mode==='agent' && !['GET','HEAD','OPTIONS'].includes(req.method())) throw error('직접 조작이 필요합니다.');
          if(s.mode==='agent' && req.isNavigationRequest() && protectedAction.test(decodeURI(target.pathname)+' '+target.hostname)) throw error('직접 조작이 필요합니다.');
        } catch { await route.abort('blockedbyclient').catch(()=>{});return; }
        await route.continue().catch(()=>{});
      });
      // WebSocket traffic is not part of public page reading or frame transport.
      await context.routeWebSocket('**/*',socket=>socket.close());
      const page=await context.newPage();attachPage(s,page);
      context.on('page',next=>{
        if(s.closed || next===s.page) return;
        if(s.mode==='human') attachPage(s,next);
        else next.close().catch(()=>{});
      });
      browser.once('disconnected',()=>void shutdown(s));
      if(url) {
        await page.goto(url,{waitUntil:'domcontentloaded'});
        s.title=short(await page.title());record(s,'open','페이지 열기');
      }
      sessions.set(s.id,s);
      s.timer=setInterval(()=>{if(Date.now()-s.accessed>idleMs) void shutdown(s);},Math.min(idleMs,30000));s.timer.unref();
      return state(s);
    } catch(err) {
      if(s) await shutdown(s);
      else {await browser?.close().catch(()=>{});await guard?.close().catch(()=>{});}
      if(err instanceof InputError) throw err;
      throw error('전용 브라우저를 열지 못했습니다. 브라우저 설치와 공개 사이트 접속 상태를 확인하세요.');
    } finally {opening--;}
  }
  async function inspect(s) {
    if(s.mode!=='agent') throw error('사용자가 직접 조작 중입니다. 팀에 돌려준 뒤 화면을 다시 읽으세요.');
    const page=s.page;
    const stamp=s.rev;
    checkSurface(page);
    let read;
    try {read=await page.evaluate(readPage);} catch {throw error('페이지를 이동 중입니다. 화면을 다시 읽어 주세요.');}
    if(page!==s.page || stamp!==s.rev || s.mode!=='agent') throw error('브라우저 화면이 바뀌었습니다. 다시 읽어 주세요.');
    s.title=short(read.title);
    const refs=new Map();
    for(const [items,prefix] of [[read.links,'l'],[read.searches,'s']]) {
      for(const item of items) {
        try {const target=publicUrl(item.href);if(protectedAction.test(item.label+' '+decodeURI(target.pathname)+' '+target.hostname)) continue;}catch{continue;}
        const ref=prefix+item.index;
        refs.set(ref,{...item,kind:prefix});
      }
    }
    // A DOM-only rerender can reuse a numeric list index for a different target.
    const signature=JSON.stringify([...refs].map(([k,i])=>[k,i.href,i.label,i.param]));
    if(s.signature!==signature){invalidate(s);s.signature=signature;}
    s.refs=refs;
    const entries=kind=>[...refs].filter(([,item])=>item.kind===kind).map(([ref,item])=>({ref,label:item.label}));
    return {...state(s),text:read.text,links:entries('l'),searches:entries('s')};
  }
  async function observe(id){const s=active(id);return enqueue(s,()=>inspect(s));}
  async function frame(id) {
    const s=active(id);
    // Mask editable fields in the transmitted image, even when the user types in the physical Chrome window.
    try {
      checkSurface(s.page);
      const mask=s.page.frames().map(frame=>frame.locator(maskedField).filter({visible:true}));
      const bytes=await s.page.screenshot({type:'jpeg',quality:68,timeout:3000,mask});
      checkSurface(s.page);
      return {bytes,type:'image/jpeg'};
    } catch {throw error('현재 화면을 캡처하지 못했습니다. 잠시 후 다시 확인하세요.');}
  }
  async function act(id,input={}) {
    const s=active(id), {action}=input;
    return enqueue(s,async()=>{
      await inspect(s);
      if(!Number.isInteger(input.revision)||input.revision!==s.rev) throw error('오래된 브라우저 화면입니다. 현재 화면을 다시 읽으세요.');
      let point,label;
      const page=s.page;
      if(action==='open') {
        const url=publicUrl(input.url);
        if(protectedAction.test(url.hostname+' '+decodeURI(url.pathname))) throw error('이 페이지는 사용자가 직접 열어야 합니다.');
        await validateDestination(url);
        await page.goto(url.href,{waitUntil:'domcontentloaded'});label='페이지 열기';
      } else if(action==='click'||action==='search'){
        const item=s.refs.get(input.ref);
        if(!item || item.kind!==(action==='click'?'l':'s')) throw error('현재 화면에 표시된 항목을 선택해 주세요.');
        const target=publicUrl(item.href);
        if(action==='search') {
          if(typeof input.text!=='string'||!input.text.trim()||input.text.length>240) throw error('검색어는 240자 이내로 입력해 주세요.');
          target.searchParams.set(item.param,input.text.trim());label='페이지 검색';
          await page.goto(target.href,{waitUntil:'domcontentloaded'});
        }else{
          const link=page.locator('a[href]').nth(item.index);
          if(await link.evaluate(e=>e.href)!==target.href) throw error('링크가 변경되었습니다. 화면을 다시 읽으세요.');
          await link.scrollIntoViewIfNeeded();
          const box=await link.boundingBox();
          if(box) point={x:Math.round(box.x+box.width/2),y:Math.round(box.y+box.height/2)};
          const newWindow=await link.getAttribute('target');
          label='링크 열기 · '+short(item.label,55);
          if(newWindow && newWindow!=='_self') await page.goto(target.href,{waitUntil:'domcontentloaded'});
          else await link.click({timeout:5000});
        }
      } else if(action==='scroll') {
        if(!['up','down'].includes(input.direction)) throw error('스크롤 방향을 확인하세요.');
        await page.mouse.wheel(0,input.direction==='up'?-500:500);label='페이지 스크롤';
      } else if(action==='back') {
        await page.goBack({waitUntil:'domcontentloaded'});label='이전 페이지';
      } else throw error('지원하지 않는 브라우저 동작입니다.');
      invalidate(s);record(s,action,label,point);
      return inspect(s);
    }).catch(e=>{if(e instanceof InputError) throw e;throw error('브라우저 동작을 완료하지 못했습니다. 현재 화면을 확인해 주세요.');});
  }
  async function take(id) {
    const s=active(id);
    return enqueue(s,async()=>{invalidate(s);s.mode='human';record(s,'take','사용자 직접 조작');await s.page.bringToFront().catch(()=>{});return state(s);});
  }
  async function release(id) {
    const s=active(id);
    return enqueue(s,async()=>{
      checkSurface(s.page);
      if(await protectedInputs(s.page)) throw error('인증·결제 화면을 먼저 마친 뒤 팀에 돌려주세요.');
      invalidate(s);s.mode='agent';s.title=short(await s.page.title());record(s,'release','팀에 조작권 전달');return state(s);
    });
  }
  async function human(id,input={}) {
    const s=active(id);
    return enqueue(s,async()=>{
      if(s.mode!=='human') throw error('먼저 ‘내가 조작’을 눌러 주세요.');
      const page=s.page;
      if(input.action!=='open') checkSurface(page);
      let point;
      if(input.action==='click'){
        if(![input.x,input.y].every(Number.isFinite)||input.x<0||input.y<0||input.x>=width||input.y>=height) throw error('클릭 위치를 확인해 주세요.');
        point={x:Math.round(input.x),y:Math.round(input.y)};await page.mouse.click(input.x,input.y);
      }else if(input.action==='text') {
        if(typeof input.text!=='string'||input.text.length>2000) throw error('입력은 2,000자 이내여야 합니다.');
        const sensitive=await protectedInputs(page);
        if(sensitive) throw error('인증 정보는 전용 브라우저 창에서 직접 입력하세요.');
        await page.keyboard.insertText(input.text);
      }else if(input.action==='key'){
        if(!keys.has(input.key)) throw error('지원하지 않는 키입니다.');
        await page.keyboard.press(input.key);
      }else if(input.action==='scroll') {
        if(!['up','down'].includes(input.direction)) throw error('스크롤 방향을 확인해 주세요.');
        await page.mouse.wheel(0,input.direction==='up'?-500:500);
      }else if(input.action==='open'){
        const url=publicUrl(input.url);await validateDestination(url);await page.goto(url.href,{waitUntil:'domcontentloaded'});
      }else throw error('지원하지 않는 직접 조작입니다.');
      invalidate(s);record(s,input.action,'사용자 직접 조작',point);s.title=short(await page.title().catch(()=>''));return state(s);
    });
  }
  return {async availability(){const available=!!await browserPath();return {available,label:'작업실 브라우저',...(available?{}:{reason:supportedBrowsers+'를 설치해 주세요.'})};},
    start,get:id=>state(active(id)),observe,frame,act,take,release,human,
    async stop(id){const s=active(id);await shutdown(s);return state(s);},
    async closeAll(){await Promise.all([...sessions.values()].map(shutdown));}};
}
