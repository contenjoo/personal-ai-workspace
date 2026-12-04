import http from 'node:http';
import manifest from './package.json' with {type:'json'};
import {createDesktopUpdates} from './desktop-updates.mjs';
import {desktopTools} from './desktop-tools.mjs';
import {desktopIdentity,watchDesktopParent} from './desktop-identity.mjs';
import { createGoogleMcpClient, googleMcpConfig, googleMcpPlugins } from './google-mcp.mjs';
import { createGoogleConnector } from './google-connect.mjs';
import { googleAccountUrl, openGoogleSystemBrowser } from './google-system-browser.mjs';
import { createSkillCatalog } from './skills-catalog.mjs';
import { createSkillInstaller } from './skills-install.mjs';
import { searchPublicSkills as directorySearch } from './skills-discovery.mjs';
import { createJooShowClient, jooShowMcpConfig } from './jooshow-mcp.mjs';
import { easyCutStatus, easyCutMcpConfig, openEasyCutArtifact } from './easycut.mjs';
import {createBrowserService} from './browser-session.mjs';
import {finishCanvaTask} from './canva-actions.mjs';
import {createCanvaWorkspace} from './canva-workspace.mjs';
import {createUsageReport} from './usage-report.mjs';
import {createMacControl,macRoutes} from './mac-control.mjs';
import {macMcpConfig} from './mac-mcp.mjs';
import {handleArtifactPreview} from './artifact-preview.mjs';
import {browserRoutes} from './surface-routes.mjs';
import {createSurfaceManager} from './surface-agent.mjs';
import {startGeminiLogin} from './gemini-login.mjs';
import {createLocalHistorySources} from './local-history-sources.mjs';
import {createLocalHistory,importedChat} from './local-history-store.mjs';
import {createEntrustedJobs} from './entrusted-jobs.mjs';
import { workRoutes } from './work-api.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { getConnections, getProviders, planTask, planWork } from './agent.mjs';
import { startLogin, finishLogin, disconnect } from './chatgpt-login.mjs';
import { InputError, addTask, calendarFile, getPreferences, getTask, listTasks, setPreferences, stringField } from './store.mjs';

import { clearReminder, listReminders, remindAtStart } from './reminders.mjs';

const nativeConfig = { mcpServers: { gyeot: { command:process.execPath, args:[fileURLToPath(new URL('./mcp.mjs', import.meta.url))], ...(process.env.GYEOT_HOME ? {env:{GYEOT_HOME:process.env.GYEOT_HOME}} : {}) } } };
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/work-view.css', ['work-view.css', 'text/css']],
  ['/markdown.js', ['markdown.js', 'text/javascript']],
  ['/work-view.js', ['work-view.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/update.js', ['update.js', 'text/javascript']],
  ['/local-history.js', ['local-history.js', 'text/javascript']],
  ['/entrusted.js', ['entrusted.js', 'text/javascript']],
  ['/canva.js', ['canva.js', 'text/javascript']],
  ['/usage.js', ['usage.js', 'text/javascript']],
  ['/surface.js', ['surface.js', 'text/javascript']],
  ['/surface.css', ['surface.css', 'text/css']],
]);
function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
}
async function readObject(req) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw new InputError('요청이 너무 큽니다.');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || Array.isArray(data) || typeof data !== 'object') throw Error();
    return data;
  } catch { throw new InputError('올바른 JSON 요청을 보내 주세요.'); }
}
function localDate() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}
const shield = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
};
export function createServer({ installed=process.env.WORKSPACE_DESKTOP==='1', desktopUpdates=createDesktopUpdates(), openGeminiLogin=startGeminiLogin, localHistorySources = createLocalHistorySources(), entrustedOptions = {}, providers = getProviders, usageReport = createUsageReport(getConnections), canva = createCanvaWorkspace(), openCanvaBrowser = openGoogleSystemBrowser, run = planTask, runWork = planWork, browser = createBrowserService(), mac = createMacControl(), google = createGoogleConnector(), jooShow = createJooShowClient(), mcpConfigFor = googleMcpConfig, openGoogleBrowser = openGoogleSystemBrowser, skillCatalog = createSkillCatalog(), searchPublicSkills = directorySearch, installSkill = createSkillInstaller() } = {}) {
  const localHistory = createLocalHistory(localHistorySources);
  const checkUpdates=force=>installed ? desktopUpdates.check({force}) : {state:'unsupported',currentVersion:manifest.version};
  const googleTools = createGoogleMcpClient({status:() => google.status(), configFor:mcpConfigFor});
  const browserRoute=browserRoutes(browser,{json,readObject});
  const macRoute=macRoutes(mac,{json,readObject});
  const surfaces=createSurfaceManager({browser,mac});
  const work = workRoutes({runWork, surfaces, canva, google:googleTools, jooShow, skillCatalog, searchPublicSkills, installSkill, date:localDate, json, readObject});
  const entrusted=createEntrustedJobs({...entrustedOptions,execute:(...args)=>work.runEntrusted(...args)});
  async function skillList() {
    const skills = await skillCatalog.list();
    return skills.map(({id, label, name, description, source}) => ({id, name:label || name, description, source}));
  }
  let busy = false;
  const server = http.createServer(async (req, res) => {
    for (const [k,v] of Object.entries(shield)) res.setHeader(k,v);
    const expectedHost = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + expectedHost;
    try {
      if (req.headers.host !== expectedHost || !req.url.startsWith('/') || req.url.startsWith('//')) {
        return json(res, 403, {error:'로컬 앱 주소로 접속해 주세요.'});
      }
      const url = new URL(req.url, origin);
      if (url.origin !== origin) return json(res, 400, {error:'주소를 확인해 주세요.'});
      const path = url.pathname;
      const method = req.method;
      if (method==='GET' && path==='/api/desktop/updates') {
        if (req.headers['sec-fetch-site']==='cross-site' || (req.headers.origin && req.headers.origin!==origin)) return json(res,403,{error:'작업실에서 업데이트를 확인해 주세요.'});
        return json(res,200,await checkUpdates(false));
      }
      if (method==='GET' && path==='/api/desktop/tools') {
        if (req.headers['sec-fetch-site']==='cross-site') return json(res,403,{error:'작업실에서 확인해 주세요.'});
        return json(res,200,await desktopTools());
      }
      if (method==='GET' && path==='/api/desktop/identity') {
        if(req.headers['sec-fetch-site']==='cross-site') return json(res,403,{error:'로컬 앱에서 열어 주세요.'});
        const identity=await desktopIdentity(url.searchParams.get('challenge'));
        return json(res,identity?200:400,identity || {error:'잘못된 앱 확인 요청입니다.'});
      }
      const configPath=path.match(/^\/api\/surfaces\/(browser|mac)\/([a-f0-9-]{36})\/mcp-config$/i);
      if (method==='GET' && configPath) {
        if (req.headers['sec-fetch-site']==='cross-site') return json(res,403,{error:'이 작업실에서 MCP 설정을 열어 주세요.'});
        const [,kind,id]=configPath;
        const session=kind==='browser' ? await browser.get(id) : (await mac.status()).session;
        if(session?.id!==id || session.mode==='closed') return json(res,404,{error:'현재 연결된 작업 화면을 선택해 주세요.'});
        const config=kind==='mac' ? macMcpConfig(id,origin) : {
          command:process.execPath,args:[fileURLToPath(new URL('./browser-mcp-server.mjs',import.meta.url))],
          env:{WORKSPACE_BROWSER_SESSION:id,WORKSPACE_URL:origin},
        };
        return json(res,200,{mcpServers:{[kind+'-use']:config}});
      }
      if (await handleArtifactPreview(req,res,path)) return;
      if (await browserRoute(req,res,path,origin) || await macRoute(req,res,path,origin)) return;
      if (await work(req, res, path, origin)) return;
      if (method==='GET' && (path==='/api/local-history' || path.startsWith('/api/local-history/chat/'))) {
        if (req.headers['sec-fetch-site']==='cross-site' || (req.headers.origin && req.headers.origin!==origin)) {
          return json(res,403,{error:'로컬 작업실에서 대화 기록을 열어 주세요.'});
        }
        if (path==='/api/local-history') {
          const provider=url.searchParams.get('provider') || 'codex';
          const query=url.searchParams.get('q') || '';
          const offset=Number(url.searchParams.get('offset') ?? 0), limit=Number(url.searchParams.get('limit') ?? 25);
          if (!['codex','claude','gemini'].includes(provider) || query.length>240 || !Number.isSafeInteger(offset) || offset<0 ||
              !Number.isSafeInteger(limit) || limit<1 || limit>100) throw new InputError('대화 목록의 검색 조건을 확인해 주세요.');
          return json(res,200,await localHistory.list({provider,query,offset,limit}));
        }
        const taskId=path.slice('/api/local-history/chat/'.length);
        const chat=/^[a-f0-9-]{36}$/i.test(taskId) && importedChat(taskId);
        return chat ? json(res,200,chat) : json(res,404,{error:'가져온 대화를 찾을 수 없습니다.'});
      }
      if (method==='GET' && path==='/api/entrusted') return json(res,200,{jobs:entrusted.list()});
      if (method === 'GET' && path === '/api/skills') return json(res,200,{skills:await skillList()});
      if (method === 'GET' && ['/api/usage','/api/connectors/canva'].includes(path)) {
        if (req.headers['sec-fetch-site']==='cross-site') return json(res,403,{error:'작업실에서 열어 주세요.'});
        return json(res,200,path==='/api/usage' ? await usageReport() : await canva.status(origin));
      }
      if (method === 'GET' && path === '/auth/canva/callback') {
        const {state,code,error}=Object.fromEntries(url.searchParams);
        let outcome='connected';
        try {await canva.complete({origin,state,code,error});}
        catch {outcome=error==='access_denied'?'cancelled':'error';}
        res.writeHead(303,{Location:'/?canva='+outcome+'#connectors'}).end();return;
      }
      if (method === 'GET' && path === '/api/connectors/creative') {
        const config = easyCutMcpConfig();
        return json(res,200,{jooshow:{config:{mcpServers:{jooshow:jooShowMcpConfig}}},
          easycut:{...(await easyCutStatus()),config:config ? {mcpServers:{easycut:config}} : null}});
      }
      if (method === 'GET' && path === '/api/connectors/plugins') {
        const status = google.status();
        const plugins = googleMcpPlugins.map(({id, name, tool, serverName}) => ({
          id, name, tool, connected:status[id], config:{mcpServers:{[serverName]:googleMcpConfig(id)}},
        }));
        return json(res,200,{plugins});
      }
      if (method === 'GET' && path === '/api/connectors/google') return json(res,200,google.status());
      if (method === 'GET' && path === '/auth/google/callback') {
        const params = url.searchParams;
        const outcome = new URLSearchParams();
        try {
          await google.complete({origin, state:params.get('state'), code:params.get('code'), error:params.get('error')});
          outcome.set('google', 'connected');
        } catch (error) {
          outcome.set('google', params.get('error') === 'access_denied' ? 'cancelled' : 'failed');
          if (error instanceof InputError) outcome.set('reason', error.message);
        }
        res.writeHead(303, {Location:'/?' + outcome.toString() + '#connectors'}).end();
        return;
      }
      if (method === 'GET' && path === '/auth/callback') {
        try { await finishLogin(url); }
        catch { res.writeHead(400, {'Content-Type':'text/html; charset=utf-8'}).end('<!doctype html><html lang="ko"><meta charset="utf-8"><title>구독 연결</title><p>ChatGPT 연결이 완료되지 않았습니다. 취소했거나 연결 시간이 만료됐을 수 있습니다.</p><a href="/">대화로 돌아가서 다시 연결하기</a></html>'); return; }
        res.writeHead(303, {Location:'/'}).end(); return;
      }
      const bundle = path.match(/^\/plugins\/(google-drive|google-calendar)\.mcpb$/);
      if (method === 'GET' && bundle) {
        const filename = bundle[1] + '.mcpb';
        const data = await readFile(new URL('./plugin-bundles/' + filename, import.meta.url));
        res.writeHead(200, {
          'Content-Type':'application/octet-stream', 'Content-Disposition':'attachment; filename="' + filename + '"',
        }).end(data);
        return;
      }
      if (method === 'GET' && path === '/markdown-it.js') {
        const script = await readFile(new URL('./node_modules/markdown-it/dist/browser/markdown-it.umd.min.js', import.meta.url));
        res.writeHead(200, {'Content-Type':'text/javascript; charset=utf-8'}).end(script); return;
      }
      if (method === 'GET' && assets.has(path)) {
        const [file, mime] = assets.get(path);
        const data = await readFile(new URL('./public/' + file, import.meta.url));
        res.writeHead(200, { 'Content-Type':mime + '; charset=utf-8' }).end(data); return;
      }
      if (method === 'GET' && path === '/api/state') {
        return json(res, 200, {providers:await providers(), preferences:getPreferences(), tasks:listTasks(), reminders:listReminders(), nativeConfig});
      }
      const calendar = path.match(/^\/api\/tasks\/([a-f\d-]{36})(?:\/responses\/([0-2]))?\/calendar\.ics$/);
      if (method === 'GET' && calendar) {
        const group = getTask(calendar[1]);
        const task = calendar[2] === undefined ? group : {...group?.responses?.[Number(calendar[2])],id:calendar[1]+'-'+calendar[2],createdAt:group?.createdAt};
        if (!task?.event) return json(res,404,{error:'내보낼 일정이 없습니다.'});
        res.writeHead(200, {'Content-Type':'text/calendar; charset=utf-8', 'Content-Disposition':'attachment; filename="event.ics"'}).end(calendarFile(task)); return;
      }
      if (!['POST','PUT','DELETE'].includes(method)) return json(res,404,{error:'경로를 찾을 수 없습니다.'});
      if (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        return json(res,403,{error:'대화 화면에서 요청해 주세요.'});
      }
      const body = await readObject(req);
      if (method==='POST' && path==='/api/desktop/updates/check') return json(res,200,await checkUpdates(true));
      if (method==='POST' && path==='/api/auth/gemini/start') return json(res,200,await openGeminiLogin());
      if (method==='POST' && path==='/api/local-history/import') {
        const result=await localHistory.importChat(body.id);
        return json(res,result.imported ? 201 : 200,result);
      }
      if (method==='POST' && path==='/api/entrusted') return json(res,202,await entrusted.submit(body));
      if (method==='POST' && path==='/api/entrusted/folder') return json(res,200,{folder:await entrusted.choose()});
      const jobAction=path.match(/^\/api\/entrusted\/([a-f0-9-]{36})\/(pause|resume|cancel|retry|run)$/i);
      if (method==='POST' && jobAction) return json(res,200,{job:entrusted.command(jobAction[1],jobAction[2])});
      const draftRoute = path.match(/^\/api\/tasks\/([a-f\d-]{36})\/canva$/i);
      if (method === 'POST' && draftRoute) {
        return json(res,200,{task:await finishCanvaTask(draftRoute[1],body.action,canva)});
      }
      if (method === 'POST' && path.startsWith('/api/connectors/canva/')) {
        switch (path.slice('/api/connectors/canva/'.length)) {
          case 'configure': canva.configure(body); break;
          case 'use-claude': await canva.useClaude(); break;
          case 'disconnect': canva.disconnect(); break;
          case 'check': return json(res,200,{toolsCount:(await canva.listTools()).length});
          case 'start': {
            const {authorizationUrl}=canva.begin({origin,content:body.content===true});
            const target=new URL(authorizationUrl);
            if (target.origin!=='https://www.canva.com' || target.pathname!=='/api/oauth/authorize' ||
                target.username || target.password || target.searchParams.get('redirect_uri')!==origin+'/auth/canva/callback') {
              throw new InputError('Canva 인증 주소를 확인해 주세요.');
            }
            const opened=body.systemBrowser===true && await openCanvaBrowser(target.href);
            return json(res,200,{url:target.href,opened});
          }
          default: return json(res,404,{error:'Canva 연결 명령을 찾을 수 없습니다.'});
        }
        return json(res,200,await canva.status(origin));
      }
      if (method === 'POST' && path === '/api/connectors/jooshow/check') return json(res,200,await jooShow.status());
      if (method === 'POST' && path === '/api/connectors/easycut/open') return json(res,200,await openEasyCutArtifact(body.id));
      if (method === 'POST' && path === '/api/skills/install') {
        const installed = await installSkill({repository:body.repository, skill:body.skill});
        return json(res,200,{installed, skills:await skillList()});
      }
      const pluginAction = path.match(/^\/api\/connectors\/plugins\/(drive|calendar)\/(start|disconnect)$/);
      if (method === 'POST' && pluginAction) {
        const [, service, action] = pluginAction;
        if (action === 'disconnect') return json(res,200,google.disconnect(service));
        const flow = google.begin({origin, service});
        if (body.systemBrowser !== true) return json(res,200,flow);
        const url = googleAccountUrl(flow.url, origin);
        const opened = await openGoogleBrowser(url);
        return json(res,200,{url,opened});
      }
      if (method === 'POST' && path === '/api/connectors/google/config') return json(res,200,google.configure(body));
      if (method === 'POST' && path === '/api/connectors/google/start') return json(res,200,google.begin({origin}));
      if (method === 'POST' && path === '/api/connectors/google/disconnect') return json(res,200,google.disconnect());
      const reminder = path.match(/^\/api\/tasks\/([a-f\d-]{36})\/reminder$/);
      if (reminder && method === 'POST') return json(res,200,remindAtStart(reminder[1]));
      if (reminder && method === 'DELETE') { clearReminder(reminder[1]); return json(res,200,{}); }
      if (method === 'PUT' && path === '/api/preferences') return json(res,200,{preferences:setPreferences(body.preferences)});
      if (method === 'POST' && path === '/api/auth/chatgpt/start') return json(res,200,await startLogin(origin));
      if (method === 'POST' && path === '/api/auth/chatgpt/disconnect') return json(res,200,await disconnect());
      if (method !== 'POST' || path !== '/api/tasks') return json(res,404,{error:'경로를 찾을 수 없습니다.'});
      const request = stringField(body.request,8000,'요청');
      if (!['codex','chatgpt','claude','gemini'].includes(body.provider)) throw new InputError('사용할 AI를 선택해 주세요.');
      if (busy) return json(res,409,{error:'진행 중인 작업이 끝난 뒤 다시 맡겨 주세요.'});
      busy = true;
      try {
        let plan;
        try { plan = await run({provider:body.provider,request,preferences:getPreferences(),today:localDate()}); }
        catch (error) {
          const safe = /^[가-힣]|^ChatGPT|^Codex|^OpenAI/.test(error.message);
          return json(res,502,{error:safe ? error.message : 'AI에 연결하지 못했습니다. 연결 상태를 확인해 주세요.'});
        }
        return json(res,201,addTask({...plan,provider:body.provider,request}));
      } finally { busy = false; }
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      json(res,error instanceof InputError ? 400 : 500,{error:error instanceof InputError ? error.message : '로컬 작업을 마치지 못했습니다. 잠시 후 다시 시도해 주세요.'});
    }
  });
  server.on('listening',()=>entrusted.start());
  server.on('close',()=>{entrusted.stop();void browser.closeAll().catch(()=>{});});
  server.requestTimeout = 160000;
  return server;
}
if (import.meta.main) {
  const port = Number(process.env.GYEOT_PORT || 4817);
  const server = createServer();
  const desktop=process.env.WORKSPACE_DESKTOP_LAUNCH==='1';
  server.on('error', e => {
    console.error(e.code === 'EADDRINUSE' ? '포트가 사용 중입니다. GYEOT_PORT로 다른 포트를 선택하세요.' : '서버를 시작할 수 없습니다.');
    process.exitCode = desktop && e.code==='EADDRINUSE' ? 98 : 1;
  });
  const stop=()=>{if(server.listening) server.close();};
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,stop);
  server.listen(port,'127.0.0.1',()=>{
    if (desktop) watchDesktopParent(stop);
    console.log((desktop ? 'WORKSPACE_READY ' : '로컬 작업실  http://127.0.0.1:')+server.address().port);
  });
}

