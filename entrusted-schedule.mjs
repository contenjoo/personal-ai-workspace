import {InputError} from './store.mjs';

export function normalizeSchedule(input={kind:'now'}) {
  if (!input || !['now','once','daily','weekdays','weekly'].includes(input.kind)) throw new InputError('실행 주기를 확인해 주세요.');
  const {kind}=input;
  if (kind==='now') return {kind};
  if (kind==='once') {
    if (typeof input.at!=='string' || !/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(input.at) || !Number.isFinite(Date.parse(input.at))) throw new InputError('예약 날짜와 시각을 확인해 주세요.');
    return {kind,at:new Date(input.at).toISOString()};
  }
  const timeZone=input.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {if(typeof timeZone!=='string'||timeZone.length>100) throw Error();new Intl.DateTimeFormat('en',{timeZone});}
  catch {throw new InputError('예약 시간대를 확인해 주세요.');}
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.time) || (kind==='weekly' && (!Number.isInteger(input.weekday)||input.weekday<0||input.weekday>6))) {
    throw new InputError('예약 시각과 요일을 확인해 주세요.');
  }
  return {kind,time:input.time,timeZone,...(kind==='weekly'?{weekday:input.weekday}:{})};
}
export const isRecurring=s=>['daily','weekdays','weekly'].includes(s.kind);
const day=86400000;

export function nextOccurrence(s,after) {
  if(s.kind==='now') return after;
  if(s.kind==='once') return Date.parse(s.at);
  const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:s.timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const localStamp=ms=>{
    const p=Object.fromEntries(fmt.formatToParts(ms).map(({type,value})=>[type,Number(value)]));
    return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute);
  };
  const [h,m]=s.time.split(':').map(Number);
  const start=Math.floor(localStamp(after)/day)*day;
  for(let n=0;n<16;n++) {
    const wanted=start+n*day+h*3600000+m*60000, wd=new Date(wanted).getUTCDay();
    if ((s.kind==='weekdays'&&(wd===0||wd===6))||(s.kind==='weekly'&&wd!==s.weekday)) continue;
    const offsets=new Set([wanted-day,wanted,wanted+day].map(t=>localStamp(t)-t));
    const possible=[...offsets].map(offset=>wanted-offset).filter(ms=>localStamp(ms)===wanted).sort((a,b)=>a-b);
    // Repeated wall times run once; a nonexistent local time is skipped.
    if(possible.length && possible[0]>after) return possible[0];
  }
  throw new InputError('다음 실행 시각을 계산할 수 없습니다.');
}
