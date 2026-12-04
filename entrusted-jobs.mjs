import {randomUUID,createHash} from 'node:crypto';
import {addTask,findCompletedWork,getTask,InputError,openStore,stringField} from './store.mjs';
import {canvaDraftDecision} from './canva-chat.mjs';
import {requestedModels} from './chat-models.mjs';
import {folderReference,pickEntrustedFolder,scanFolder,snapshotFolderChanges} from './entrusted-folder.mjs';
import {isRecurring,nextOccurrence,normalizeSchedule} from './entrusted-schedule.mjs';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const iso=ms=>ms==null?null:new Date(ms).toISOString();
const lockedStates="('queued','running','failed','review')";
const leaseMs=45_000;
const initialized=new WeakSet();
function database() {
  const db=openStore();
  if(initialized.has(db)) return db;
  db.exec(`CREATE TABLE IF NOT EXISTS entrusted_folders(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS entrusted_jobs(
      id TEXT PRIMARY KEY, spec TEXT NOT NULL, signature TEXT NOT NULL, anchor TEXT NOT NULL,
      baseline TEXT NOT NULL, next_at INTEGER, paused INTEGER NOT NULL DEFAULT 0,
      cancelled INTEGER NOT NULL DEFAULT 0, latest TEXT, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS entrusted_runs(
      id TEXT PRIMARY KEY, job TEXT NOT NULL, due INTEGER NOT NULL, status TEXT NOT NULL,
      updated INTEGER NOT NULL, message TEXT NOT NULL, owner TEXT, pid INTEGER, lease INTEGER,
      checkpoint TEXT, prepared TEXT, snapshot TEXT, progress TEXT, result TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS entrusted_due_jobs ON entrusted_jobs(next_at) WHERE next_at IS NOT NULL AND paused=0 AND cancelled=0;
    CREATE INDEX IF NOT EXISTS entrusted_runs_ready ON entrusted_runs(status,not_before);
    CREATE UNIQUE INDEX IF NOT EXISTS entrusted_single_run ON entrusted_runs(job) WHERE status IN ${lockedStates};`);
  initialized.add(db);
  return db;
}
function atomic(fn) {
  const db=database();
  db.exec('BEGIN IMMEDIATE');
  try {const value=fn(db);db.exec('COMMIT');return value;}
  catch(error){db.exec('ROLLBACK');throw error;}
}
function getJob(id) {
  const row=database().prepare('SELECT * FROM entrusted_jobs WHERE id=?').get(id);
  if(!row) throw new InputError('맡긴 일을 찾을 수 없습니다.');
  return row;
}
function folderById(id) {
  const row=database().prepare('SELECT data FROM entrusted_folders WHERE id=?').get(id);
  if(!row) throw new InputError('읽을 폴더를 다시 선택해 주세요.');
  return JSON.parse(row.data);
}
function publicJob(j) {
  const s=JSON.parse(j.spec);
  const db=database();
  const run=j.latest && db.prepare('SELECT id,status,updated,due,message,progress,result,not_before FROM entrusted_runs WHERE id=?').get(j.latest);
  const status=j.cancelled?'cancelled':run && ['running','review','failed','queued'].includes(run.status)?run.status:j.paused?'paused':run?.status==='unchanged'?'unchanged':j.next_at!=null?'scheduled':run?.status||'scheduled';
  const detail=JSON.parse(run?.progress||'{}');
  const lastResult=run?.result || db.prepare('SELECT result FROM entrusted_runs WHERE job=? AND result IS NOT NULL ORDER BY updated DESC LIMIT 1').get(j.id)?.result;
  return {id:j.id,request:s.request,schedule:s.schedule,anchorTaskId:j.anchor,previousTaskId:s.previousTaskId||null,taskId:lastResult||null,
    activeRunStatus:run?.status||null,paused:Boolean(j.paused),status,stage:detail.stage||null,activity:detail.activity||[],team:detail.team||[],
    folderName:s.folderName||null,nextRunAt:iso(j.next_at),lastRunAt:iso(run?.due),updatedAt:iso(run?.updated??j.created),
    retryAt:run?.not_before>0?iso(run.not_before):null,message:j.cancelled?'업무를 취소했습니다.':status==='paused'?'다음 자동 실행을 일시정지했습니다.':run?.message||'다음 실행을 기다리고 있습니다.'};
}
function normalize(input) {
  const request=stringField(input.request,8000,'맡길 일');
  const id=input.clientRequestId;
  if(!uuid.test(id)||typeof id!=='string') throw new InputError('업무 등록 번호가 필요합니다.');
  const models=requestedModels(input);
  const parent=input.previousTaskId||null, folderId=input.folderId||null;
  if((parent&&!uuid.test(parent))||(folderId&&!uuid.test(folderId))||input.surface) throw new InputError('대화와 자료를 확인해 주세요. 실시간 화면 조작은 열린 대화에서 맡겨 주세요.');
  const ids=input.attachmentIds??[];
  if(!Array.isArray(ids)||ids.length>8||ids.some(x=>typeof x!=='string'||!uuid.test(x))||(folderId&&ids.length>=8)) throw new InputError('첨부 파일을 확인해 주세요. 한 번에 최대 8개까지 사용할 수 있습니다.');
  const schedule=normalizeSchedule(input.schedule);
  if (input.includeExisting!==undefined && typeof input.includeExisting!=='boolean') throw new InputError('기존 파일 포함 여부를 확인해 주세요.');
  return {id,spec:{request,models,previousTaskId:parent,folderId,attachmentIds:[...new Set(ids)],schedule,includeExisting:folderId?input.includeExisting??!isRecurring(schedule):false}};
}
function enqueue(db,job,due,now) {
  const id=randomUUID();
  db.prepare("INSERT INTO entrusted_runs(id,job,due,status,updated,message) VALUES(?,?,?,'queued',?,'실행을 기다리고 있습니다.')").run(id,job,due,now);
  db.prepare('UPDATE entrusted_jobs SET latest=? WHERE id=?').run(id,job);
  return id;
}
function alive(pid) {
  if(!pid) return false;
  try {process.kill(pid,0);return true;} catch(e) {return e.code!=='ESRCH';}
}
export function createEntrustedJobs({execute,chooseFolder=pickEntrustedFolder,clock=Date.now,tickMs=2000}) {
  const worker=randomUUID();
  let timer,stopped=false,working=false;
  function list() {return database().prepare('SELECT * FROM entrusted_jobs ORDER BY created DESC,rowid DESC').all().map(publicJob);}
  async function choose() {
    const path=await chooseFolder();
    if(!path) return null;
    const ref=await folderReference(path),id=randomUUID();
    database().prepare('INSERT INTO entrusted_folders VALUES(?,?)').run(id,JSON.stringify(ref));
    return {id,name:ref.name};
  }
  async function submit(body) {
    const {id,spec}=normalize(body);
    const signature=createHash('sha256').update(JSON.stringify(spec)).digest('hex');
    function previous() {
      const row=database().prepare('SELECT * FROM entrusted_jobs WHERE id=?').get(id);
      if(!row) return null;
      if(row.signature!==signature) throw new InputError('이미 다른 업무에 사용한 등록 번호입니다.');
      return {job:publicJob(row),task:getTask(row.anchor)};
    }
    const prior=previous();if(prior) return prior;
    const parent=spec.previousTaskId && getTask(spec.previousTaskId);
    if(spec.previousTaskId && !parent) throw new InputError('이어갈 대화를 찾을 수 없습니다.');
    if (parent?.canvaDraft && canvaDraftDecision(spec.request) && isRecurring(spec.schedule)) throw new InputError('Canva 시안 승인은 한 번 실행하는 업무로 맡겨 주세요.');
    let baseline={};
    if(spec.folderId) {
      const folder=folderById(spec.folderId);spec.folderName=folder.name;
      if(!spec.includeExisting) baseline=await scanFolder(folder);
    }
    const created=atomic(db=>{
      const prior=previous();if(prior) return prior;
      const now=clock(),next=nextOccurrence(spec.schedule,now);
      if(spec.schedule.kind==='once' && next<now-60_000) throw new InputError('앞으로 실행할 예약 시각을 선택해 주세요.');
      const task=addTask({provider:spec.models[0].provider,model:spec.models[0].model,request:spec.request,
        title:'맡긴 일 · '+spec.request.slice(0,64),body:'이 대화에서 맡긴 일의 진행 상황과 완성 결과를 확인할 수 있습니다.',
        parentId:spec.previousTaskId,entrustedJobId:id,entrustedAnchor:true,inputs:[],artifacts:[]},{id:randomUUID(),fingerprint:signature});
      db.prepare('INSERT INTO entrusted_jobs(id,spec,signature,anchor,baseline,next_at,created) VALUES(?,?,?,?,?,?,?)').run(id,JSON.stringify(spec),signature,task.id,JSON.stringify(baseline),next,now);
      if(next<=now) {
        enqueue(db,id,next,now);
        db.prepare('UPDATE entrusted_jobs SET next_at=? WHERE id=?').run(isRecurring(spec.schedule)?nextOccurrence(spec.schedule,now):null,id);
      }
      return {job:publicJob(getJob(id)),task};
    });
    wake();return created;
  }
  function command(id,action) {
    atomic(db=>{
      const job=getJob(id),s=JSON.parse(job.spec).schedule,now=clock();
      if(job.cancelled && action!=='cancel') throw new InputError('취소한 업무입니다.');
      const run=job.latest?db.prepare('SELECT * FROM entrusted_runs WHERE id=?').get(job.latest):null;
      if(action==='cancel') {
        db.prepare('UPDATE entrusted_jobs SET cancelled=1,next_at=NULL WHERE id=?').run(id);
        db.prepare("UPDATE entrusted_runs SET status='cancelled',message='취소했습니다.',updated=?,owner=NULL,lease=NULL WHERE job=? AND status IN ('queued','running','failed','review')").run(now,id);
      } else if(action==='pause' || action==='resume') {
        if(!isRecurring(s)) throw new InputError('반복 업무에서 사용할 수 있습니다.');
        if(action==='resume' && job.paused) db.prepare('UPDATE entrusted_jobs SET paused=0,next_at=? WHERE id=?').run(nextOccurrence(s,now),id);
        if(action==='pause') db.prepare('UPDATE entrusted_jobs SET paused=1,next_at=NULL WHERE id=?').run(id);
      } else if(action==='retry') {
        if(run?.status!=='failed') throw new InputError('실패한 실행만 다시 시도할 수 있습니다.');
        db.prepare("UPDATE entrusted_runs SET status='queued',not_before=0,attempts=0,updated=?,message='다시 실행을 기다립니다.' WHERE id=?").run(now,run.id);
      } else if(action==='run') {
        if(!isRecurring(s)) throw new InputError('반복 업무에서 한 번 더 실행할 수 있습니다.');
        if (run && ['queued','running','failed','review'].includes(run.status)) throw new InputError('현재 회차의 상태를 먼저 확인해 주세요.');
        enqueue(db,id,now,now);
      } else throw new InputError('맡긴 일 명령을 확인해 주세요.');
    });
    wake();return publicJob(getJob(id));
  }
  function claim() {
    return atomic(db=>{
      const now=clock();
      for(const j of db.prepare(`SELECT id,spec,next_at FROM entrusted_jobs WHERE next_at<=? AND paused=0 AND cancelled=0
        AND NOT EXISTS (SELECT 1 FROM entrusted_runs r WHERE r.job=entrusted_jobs.id AND r.status IN ${lockedStates})`).all(now)){
        const s=JSON.parse(j.spec).schedule;
        enqueue(db,j.id,j.next_at,now);
        db.prepare('UPDATE entrusted_jobs SET next_at=? WHERE id=?').run(isRecurring(s)?nextOccurrence(s,now):null,j.id);
      }
      const pending=db.prepare("SELECT id,status,pid,lease FROM entrusted_runs WHERE (status='queued' AND not_before<=?) OR status='running' ORDER BY due,rowid").all(now);
      const pick=pending.find(x=>x.status==='queued'||x.lease<=now||!alive(x.pid));
      if(!pick) return null;
      db.prepare("UPDATE entrusted_runs SET status='running',owner=?,pid=?,lease=?,updated=?,attempts=attempts+1,not_before=0,message='업무를 이어서 실행합니다.' WHERE id=?").run(worker,process.pid,now+leaseMs,now,pick.id);
      return db.prepare('SELECT * FROM entrusted_runs WHERE id=?').get(pick.id);
    });
  }
  async function processRun(run) {
    const db=database(),job=getJob(run.job),spec=JSON.parse(job.spec);
    function assertActive() {
      if(stopped || !db.prepare("SELECT 1 FROM entrusted_runs WHERE id=? AND owner=? AND status='running'").get(run.id,worker)) {
        throw Object.assign(new Error('이 실행의 소유권이 변경되었습니다.'),{code:'ENTRUSTED_LOST'});
      }
    }
    const write=(column,value)=>{
      assertActive();
      db.prepare("UPDATE entrusted_runs SET "+column+"=?,updated=? WHERE id=? AND owner=?").run(JSON.stringify(value),clock(),run.id,worker);
    };
    function finish(status,message,result,snapshot) {
      atomic(tx=>{
        assertActive();
        tx.prepare('UPDATE entrusted_runs SET status=?,message=?,result=?,updated=?,owner=NULL,pid=NULL,lease=NULL,checkpoint=NULL,prepared=NULL,snapshot=NULL WHERE id=?').run(status,message,result,clock(),run.id);
        if(snapshot)tx.prepare('UPDATE entrusted_jobs SET baseline=? WHERE id=?').run(JSON.stringify(snapshot.baseline),job.id);
      });
    }
    const heartbeat=setInterval(()=>{if(!stopped)db.prepare("UPDATE entrusted_runs SET lease=? WHERE id=? AND owner=? AND status='running'").run(clock()+leaseMs,run.id,worker);},leaseMs/3);
    heartbeat.unref();
    try {
      let snap=JSON.parse(run.snapshot||'null');
      const delivered=findCompletedWork(run.id);
      if(delivered) {finish('done','원래 대화에 결과를 전달했습니다.',delivered.task.id,snap);return;}
      if(spec.folderId && !snap) {
        snap=await snapshotFolderChanges(folderById(spec.folderId),JSON.parse(job.baseline),8-spec.attachmentIds.length,files=>write('prepared',files),JSON.parse(run.prepared||'{}'));
        if(snap.unchanged){finish('unchanged','바뀐 자료가 없어 AI 호출 없이 확인을 마쳤습니다.',null,snap);return;}
        write('snapshot',snap);
      }
      assertActive();
      const task=await execute({request:spec.request,models:spec.models,provider:spec.models[0].provider,model:spec.models[0].model,
        previousTaskId:job.anchor,attachmentIds:[...spec.attachmentIds,...(snap?.ids||[])]},run.id,{
        jobId:job.id,checkpoint:JSON.parse(run.checkpoint||'null'),save:cp=>write('checkpoint',cp),assertActive,
        progress:value=>{write('progress',value);if(value.message) db.prepare('UPDATE entrusted_runs SET message=? WHERE id=? AND owner=?').run(value.message,run.id,worker);}
      });
      finish('done','원래 대화에 결과를 전달했습니다.',task.id,snap);
    } catch(error) {
      if(stopped || error.code==='ENTRUSTED_LOST') return;
      const msg=error instanceof InputError || /[가-힣]/u.test(error.message)?String(error.message).slice(0,450):'업무를 진행하지 못했습니다. 연결 상태를 확인해 주세요.';
      const review=error.code==='ENTRUSTED_REVIEW';
      const transient=!review && /자료 폴더를 읽을 수|자료가 변경 중|네트워크|일시적|응답을 받지 못|시간이 초과|시간 초과|ECONN|EAI_AGAIN|fetch failed|오프라인|연결이 끊/u.test(error.message);
      const retry=transient && run.attempts<5;
      db.prepare("UPDATE entrusted_runs SET status=?,message=?,updated=?,owner=NULL,pid=NULL,lease=NULL,not_before=? WHERE id=? AND owner=?").run(
        review?'review':retry?'queued':'failed',msg,clock(),retry?clock()+Math.min(300000,10000*2**(run.attempts-1)):0,run.id,worker);
    } finally {clearInterval(heartbeat);}
  }
  async function tick() {
    if(stopped||working) return;
    working=true;
    try {
      while(!stopped){const run=claim();if(!run) break;await processRun(run);}
    } finally {working=false;}
  }
  function wake(){if(!stopped && timer) setImmediate(()=>void tick().catch(()=>{}));}
  function start() {if(timer) return;stopped=false;timer=setInterval(wake,tickMs);timer.unref();wake();}
  function stop() {
    stopped=true;clearInterval(timer);timer=null;
    if(working) database().prepare("UPDATE entrusted_runs SET lease=0 WHERE owner=? AND status='running'").run(worker);
  }
  return {submit,list,choose,command,start,stop,tick};
}
