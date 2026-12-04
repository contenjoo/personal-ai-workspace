import {randomUUID} from 'node:crypto';
import {createMacNative} from './mac-native.mjs';
import {InputError} from './store.mjs';

const missing = () => new InputError('선택한 Mac 창이 없습니다. 커넥트에서 창을 선택해 주세요.');
const changed = () => new InputError('Mac 창 또는 조작 담당이 바뀌었습니다. 현재 화면을 다시 확인해 주세요.');
function states(session) {
  if(!session) return null;
  const {id,target,owner,marker}=session;
  return {id,app:target.app,title:target.title,owner,revision:session.version,...(marker ? {width:marker.width,height:marker.height,lastAction:{x:marker.x,y:marker.y}} : {})};
}
export function createMacControl({native=createMacNative()}={}) {
  let active=null, choices=new Map(), choiceTime=0, serial=Promise.resolve();
  function enqueue(fn) {
    const next = serial.then(fn);
    serial=next.catch(()=>{});
    return next;
  }
  function sessionFor(id,agent=false) {
    if (!id || !active || active.id!==id) throw missing();
    if (agent && active.owner!=='agent') throw new InputError('사용자가 Mac 창을 직접 조작하고 있습니다. 팀에 돌려준 뒤 이어갈 수 있습니다.');
    return active;
  }
  async function status() {
    const base={supported:native.supported,helperPath:native.helperPath,screenRecording:false,accessibility:false,available:false,session:states(active)};
    if(!native.supported) return {...base,reason:'Mac 조작은 macOS 14 이상에서 사용할 수 있습니다.'};
    try {
      const {screenRecording,accessibility}=await native.run('status');
      const available=screenRecording && accessibility;
      return {...base,screenRecording,accessibility,available,session:states(active),reason:available?'':'시스템 설정에서 화면 기록과 손쉬운 사용 권한을 확인해 주세요.'};
    } catch(error) { return {...base,session:states(active),reason:error.message}; }
  }
  async function windows() {
    const result=await native.run('windows');
    choices=new Map(result.windows.map(target=>[randomUUID(),target]));
    choiceTime=Date.now();
    return {windows:[...choices].map(([id,{app,title}])=>({id,app,title}))};
  }
  async function permissions(permission) {
    if(!['screenRecording','accessibility'].includes(permission)) throw new InputError('권한 종류를 선택해 주세요.');
    await native.run('permissions',{permission});
    return status();
  }
  async function connect(windowId) {
    return enqueue(async()=>{
      const picked=choices.get(windowId);
      if(!picked || Date.now()-choiceTime>5*60*1000) throw new InputError('창 목록을 다시 불러와 연결할 창을 선택해 주세요.');
      const s=await status();
      if(!s.available) throw new InputError(s.reason);
      const target=await native.run('validate',{target:picked});
      active={id:randomUUID(),target,owner:'agent',epoch:0,version:0,refs:new Map()};
      choices.clear();
      return {...s,session:states(active)};
    });
  }
  async function changeOwner(id,owner) {
    const current=sessionFor(id);
    current.owner=owner;current.epoch++;current.version++;current.refs.clear();current.marker=null;
    const epoch=current.epoch;
    await enqueue(async()=>{
      if (current!==active || current.epoch!==epoch) throw changed();
      if(owner==='human') await native.run('raise',{target:current.target});
    });
    return status();
  }
  function assertCurrent(session,epoch) { if(session!==active || session.epoch!==epoch) throw changed(); }
  async function inspect(session,epoch) {
    assertCurrent(session,epoch);
    const result=await native.run('observe',{target:session.target});
    assertCurrent(session,epoch);
    session.version++;
    session.refs.clear();
    session.target.title=result.title;
    const elements=result.elements.map(item=>{
      const row={role:item.role,label:item.label,actions:item.actions};
      if(item.actions.length) {
        row.ref=randomUUID();
        session.refs.set(row.ref,item);
      }
      return row;
    });
    return {app:session.target.app,title:session.target.title,revision:session.version,elements,text:elements.map(e=>e.label).join('\n').slice(0,5000)};
  }
  function observe(id) {
    const current=sessionFor(id,true), epoch=current.epoch;
    return enqueue(()=>inspect(current,epoch));
  }
  function act(id,{kind,ref,text}={}) {
    const current=sessionFor(id,true),epoch=current.epoch;
    return enqueue(async()=>{
      assertCurrent(current,epoch);
      const element=current.refs.get(ref);
      if(!element || !element.actions.includes(kind)) throw new InputError('새 화면에서 허용된 동작 대상을 선택해 주세요.');
      if(kind==='search' && (typeof text!=='string' || text.length>256 || /[\u0000-\u001f\u007f]/u.test(text))) throw new InputError('검색어는 한 줄 256자 이내로 적어 주세요.');
      current.refs.clear();
      current.version++;
      const {marker}=await native.run('act',{target:current.target,element,kind,...(kind==='search'?{text}:{})});
      assertCurrent(current,epoch);
      current.marker=marker && [marker.width,marker.height,marker.x,marker.y].every(Number.isFinite) &&
        marker.width>0 && marker.height>0 && marker.x>=0 && marker.y>=0 && marker.x<marker.width && marker.y<marker.height ? marker : null;
      return inspect(current,epoch);
    });
  }
  async function frame(id,{agent=false}={}) {
    const current=sessionFor(id,agent), epoch=current.epoch;
    // Coalesce simultaneous viewers; no screenshots are persisted.
    if(!current.frame || current.frame.epoch!==epoch) {
      const promise=native.run('frame',{target:current.target}).then(({jpeg,width,height})=>{
        assertCurrent(current,epoch);
        if(current.marker && (width!==current.marker.width || height!==current.marker.height)) current.marker=null;
        if(typeof jpeg!=='string' || jpeg.length>5*1024*1024) throw new InputError('선택한 창의 화면을 받지 못했습니다.');
        const bytes=Buffer.from(jpeg,'base64');
        if(bytes.length<3 || bytes[0]!==255 || bytes[1]!==216) throw new InputError('선택한 창의 사진을 확인할 수 없습니다.');
        return bytes;
      });
      const pending={epoch,promise};current.frame=pending;
      promise.finally(()=>{if(current.frame===pending) current.frame=null;}).catch(()=>{});
    }
    return current.frame.promise;
  }
  async function stop(id) {
    const current=sessionFor(id);
    current.epoch++;current.refs.clear();active=null;
    await serial;
    return status();
  }
  return {status,windows,permissions,connect,take:id=>changeOwner(id,'human'),release:id=>changeOwner(id,'agent'),stop,observe,act,frame};
}

export function macRoutes(mac,{json,readObject}) {
  return async function handleMac(req,res,path,origin) {
    if(!path.startsWith('/api/mac/')) return false;
    if(req.method==='GET' && path==='/api/mac/status') {json(res,200,await mac.status());return true;}
    const frame=/^\/api\/mac\/frame\/([a-f0-9-]{36})$/.exec(path);
    if(req.method==='GET' && frame) {
      const bytes=await mac.frame(frame[1]);
      res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':bytes.length,'Cache-Control':'no-store'}).end(bytes);return true;
    }
    if(req.method!=='POST') {json(res,405,{error:'지원하지 않는 요청입니다.'});return true;}
    if(req.headers.origin!==origin || req.headers['content-type']?.split(';')[0].trim()!=='application/json') {
      json(res,403,{error:'작업실 화면에서 요청해 주세요.'});return true;
    }
    const body=await readObject(req);
    let output;
    switch(path) {
      case '/api/mac/windows': output=await mac.windows();break;
      case '/api/mac/permissions': output=await mac.permissions(body.permission);break;
      case '/api/mac/connect': output=await mac.connect(body.windowId);break;
      case '/api/mac/take': output=await mac.take(body.id);break;
      case '/api/mac/release': output=await mac.release(body.id);break;
      case '/api/mac/stop': output=await mac.stop(body.id);break;
      case '/api/mac/agent':
        if(body.operation==='observe') output=await mac.observe(body.id);
        else if(body.operation==='act') output=await mac.act(body.id,body.action);
        else if(body.operation==='frame') output={jpeg:(await mac.frame(body.id,{agent:true})).toString('base64')};
        else throw new InputError('Mac 작업 종류를 확인해 주세요.');
        break;
      default:json(res,404,{error:'Mac 작업을 찾을 수 없습니다.'});return true;
    }
    json(res,200,output);return true;
  };
}
