import {createCanvaEditing} from './canva-edit-tools.mjs';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {InputError} from './store.mjs';

export const canvaMcpUrl = 'https://api.canva.com/connect/v1/mcp';
const invalid = () => new InputError('Canva MCP의 디자인 응답을 읽을 수 없습니다. 다시 시도해 주세요.');
const clean = (value, limit) => typeof value==='string' ? value.replace(/[\u0000-\u001f\u007f]/gu,' ').trim().slice(0,limit) : '';
const designId = /^DA[A-Za-z0-9_-]{4,100}$/;
export function canvaDesignUrl(value) {
  if (typeof value !== 'string' || value.length>2400) return '';
  try {
    const url = new URL(value);
    if (url.protocol!=='https:' || url.username || url.password || url.port) return '';
    if (url.hostname==='canva.link' && /^\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)) return url.href;
    return ['www.canva.com','canva.com'].includes(url.hostname) && /^\/(?:design|d)\/[a-zA-Z0-9_-]+(?:\/|$)/.test(url.pathname) ? url.href : '';
  } catch { return ''; }
}

export {design as canvaDesignMetadata,toolData as canvaToolData};

function design(item) {
  if (!item || typeof item.id!=='string' || !item.id || item.id.length>128) throw invalid();
  const url = [item.urls?.edit_url,item.edit_url,item.url,item.urls?.view_url].map(canvaDesignUrl).find(Boolean);
  if (!url) throw invalid();
  return {id:item.id,title:clean(item.title,220)||'제목 없는 디자인',url,
    ...(Number.isSafeInteger(item.page_count) ? {pageCount:item.page_count} : {})};
}

function toolData(reply) {
  if (reply.isError) throw new InputError('Canva가 작업을 완료하지 못했습니다. 디자인 주소와 계정의 사용 권한을 확인해 주세요.');
  if (reply.structuredContent && typeof reply.structuredContent==='object') return reply.structuredContent;
  for (const part of reply.content || []) {
    if (part.type!=='text') continue;
    try {
      const value=JSON.parse(part.text);
      if (value && typeof value==='object') return value;
    } catch { /* Canva can accompany JSON with human-readable text. */ }
  }
  throw invalid();
}

class CanvaAuthError extends InputError {
  constructor(status) {
    super('Canva 계정의 접근 권한을 확인할 수 없습니다. 커넥트에서 Canva를 다시 연결해 주세요.');
    this.status=status;
  }
}

async function availableTools(client) {
  const byName=new Map(),cursors=new Set();
  let cursor;
  do {
    const page=await client.request({method:'tools/list',params:cursor===undefined?{}:{cursor}},{timeout:20000});
    for (const tool of page.tools) byName.set(tool.name,tool);
    cursor=page.nextCursor;
    if (cursor!==undefined) {
      if (cursors.has(cursor) || cursors.size>=64) throw new InputError('Canva 도구 목록의 다음 페이지를 확인하지 못했습니다.');
      cursors.add(cursor);
    }
  } while (cursor!==undefined);
  return [...byName.values()];
}

export function createCanvaMcpClient({accessToken,fetchImpl=fetch}) {
  async function session(token,work) {
    if (typeof token!=='string' || !token) throw new InputError('왼쪽 커넥트에서 Canva 계정을 연결해 주세요.');
    const client=new Client({name:'personal-agent-workspace',version:'1.0'});
    let authError;
    const transport=new StreamableHTTPClientTransport(new URL(canvaMcpUrl),{
      requestInit:{headers:{Authorization:'Bearer '+token},redirect:'error'},
      fetch:async(url,init)=>{
        if (new URL(url).href!==canvaMcpUrl) throw new Error('Unexpected MCP endpoint');
        const signals=[AbortSignal.timeout(120000),init?.signal].filter(Boolean);
        const response=await fetchImpl(url,{...init,redirect:'error',signal:AbortSignal.any(signals)});
        if (init?.method==='POST' && [401,403].includes(response.status)) {
          authError=new CanvaAuthError(response.status);
          await response.body?.cancel();
          throw authError;
        }
        return response;
      },
    });
    try {
      await client.connect(transport,{timeout:20000});
      const tools=await availableTools(client);
      async function call(name,args,intent) {
        const tool=tools.find(candidate=>candidate.name===name);
        if (!tool) throw new InputError('연결한 Canva 계정에서 '+name+' 도구를 제공하지 않습니다.');
        const properties=tool.inputSchema?.properties || {};
        const fields=Object.fromEntries(Object.entries(args).filter(([key])=>Object.hasOwn(properties,key)));
        if (Object.hasOwn(properties,'user_intent')) fields.user_intent=intent;
        if (Object.keys(args).some(key=>['query','design_id','shortlink_id','filter','open_transaction','transaction_id','operations','finalize','page_index','format','pages'].includes(key) && !Object.hasOwn(fields,key))
          || args.ownership && args.ownership!=='any' && !Object.hasOwn(fields,'ownership')
          || (tool.inputSchema?.required || []).some(key=>!Object.hasOwn(fields,key))) {
          throw new InputError('Canva 도구의 입력 형식이 달라졌습니다. 커넥트에서 도구를 다시 확인해 주세요.');
        }
        return toolData(await client.callTool({name,arguments:fields},{timeout:name==='export-design'?120000:35000,toolDefinition:tool}));
      }
      return await work(tools,call);
    } catch(error) {
      if (authError) throw authError;
      if (error instanceof InputError) throw error;
      if (error.status===429) throw new InputError('Canva 조회 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.');
      throw new InputError('Canva MCP 응답을 받지 못했습니다. 커넥트에서 연결 상태를 확인해 주세요.');
    } finally {
      await transport.terminateSession().catch(()=>{});
      await client.close().catch(()=>{});
    }
  }
  return createCanvaReadOperations(async(work,{retryAuth=true}={})=>{
    const token=await accessToken();
    try {return await session(token,work);}
    catch(error) {
      if (!retryAuth || !(error instanceof CanvaAuthError) || error.status!==401) throw error;
      const refreshed=await accessToken({rejectedToken:token});
      return session(refreshed,work);
    }
  });
}

export function createCanvaReadOperations(session) {
  return {
    ...createCanvaEditing(session),
    listTools:()=>session(tools=>tools.map(tool=>tool.name)),
    search(query='',{limit=10,ownership='any'}={}) {
      if (typeof query!=='string' || query.length>255 || !Number.isInteger(limit) || limit<1 || limit>30
          || !['any','owned','shared'].includes(ownership)) throw new InputError('Canva 디자인 검색 조건을 확인해 주세요.');
      return session(async (tools,call)=>{
        const text=clean(query,255);
        const result=await call('search-designs',{...(text?{query:text}:{}),limit,ownership,sort_by:text?'relevance':'modified_descending'},'내 계정에서 디자인을 찾고 원본 링크 확인');
        const rows=result.results || result.items;
        if (!Array.isArray(rows)) throw invalid();
        return {items:rows.slice(0,limit).map(design),more:Boolean(result.continuation || rows.length>limit)};
      });
    },
    getDesign(target) {
      const url=canvaDesignUrl(target);
      if (!url && (typeof target!=='string' || !designId.test(target))) throw new InputError('Canva 디자인 링크나 디자인 ID를 확인해 주세요.');
      return session(async (tools,call)=>{
        let design_id=url || target;
        if (url && new URL(url).hostname==='canva.link') {
          const shortlink_id=new URL(url).pathname.split('/')[1];
          const result=await call('resolve-shortlink',{shortlink_id},'공유받은 Canva 디자인 주소 확인');
          design_id=canvaDesignUrl(result.target_url);
          if (!design_id || new URL(design_id).hostname==='canva.link') throw invalid();
        }
        const name=tools.some(tool=>tool.name==='get-design')?'get-design':'read-design';
        const args=name==='read-design'?{design_id,filter:{fields:['design_metadata']}}:{design_id};
        const result=await call(name,args,'Canva 디자인 제목과 원본 링크 확인');
        return design(result.design || result.design_metadata || result);
      });
    },
  };
}
