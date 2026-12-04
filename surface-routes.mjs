import {InputError} from './store.mjs';

export function browserRoutes(browser,{json,readObject}) {
  return async function handle(req,res,path,origin) {
    const root='/api/surfaces/browser';
    if (path!==root && !path.startsWith(root+'/')) return false;
    if (req.headers['sec-fetch-site']==='cross-site') {
      json(res,403,{error:'이 작업실에서 브라우저를 열어 주세요.'}); return true;
    }
    if (req.method==='GET' && path===root) {
      json(res,200,await browser.availability()); return true;
    }
    const match=path.match(/^\/api\/surfaces\/browser\/([a-f\d-]{36})(?:\/(frame|observe|take|release|stop|human|act))?$/i);
    if (match && req.method==='GET') {
      try {await browser.get(match[1]);}
      catch(error) {
        if (!(error instanceof InputError)) throw error;
        json(res,410,{error:'이 브라우저 세션은 끝났습니다. 커넥트에서 다시 열어 주세요.'}); return true;
      }
      const [,id,action]=match;
      if (!action) {json(res,200,await browser.get(id)); return true;}
      if (action==='frame') {
        const frame=await browser.frame(id);
        res.writeHead(200,{'Content-Type':frame.type,'Content-Length':frame.bytes.length}).end(frame.bytes);
        return true;
      }
      if (action==='observe') {json(res,200,await browser.observe(id)); return true;}
    }
    if (req.method==='POST') {
      if (req.headers.origin!==origin || req.headers['content-type']?.split(';')[0].trim()!=='application/json') {
        json(res,403,{error:'이 작업실의 화면에서 요청해 주세요.'}); return true;
      }
      const body=await readObject(req);
      if (path===root+'/start') {
        if (body.url!==undefined && (typeof body.url!=='string' || body.url.length>2400)) throw new InputError('브라우저 주소를 확인해 주세요.');
        json(res,201,await browser.start({url:body.url || undefined})); return true;
      }
      if (match) {
        const [,id,action]=match;
        if (['take','release','stop'].includes(action)) {json(res,200,await browser[action](id)); return true;}
        if (action==='human' || action==='act') {json(res,200,await browser[action](id,body)); return true;}
      }
    }
    json(res,404,{error:'브라우저 작업을 찾을 수 없습니다.'}); return true;
  };
}
