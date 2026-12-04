import {readQuota} from './usage-limits.mjs';
import {workspaceUsage} from './usage-store.mjs';

export function createUsageReport(connections,quota=readQuota) {
  let pending;
  async function read() {
    const rows=await connections();
    const providers=await Promise.all(rows.map(async ({id,label,available})=>{
      let result={windows:[]};
      if (available) {
        try {result=await quota(id);}
        catch {result.detail='구독 한도를 가져오지 못했습니다. 잠시 뒤 새로고침해 주세요.';}
      }
      return {id,label,connected:Boolean(available),...result,workspace:workspaceUsage(id)};
    }));
    return {checkedAt:new Date().toISOString(),providers};
  }
  return ()=>pending ??= read().finally(()=>{pending=undefined;});
}
