import {importedContext} from './local-history-store.mjs';
import {WorkRecovery,reviewRequired} from './work-recovery.mjs';
import {canvaDraftDecision} from './canva-chat.mjs';
import {finishCanvaTask} from './canva-actions.mjs';
import { materializeCanvaExport } from './canva-export.mjs';
import { surfaceReference } from './surface-agent.mjs';
import { requestedModels } from './chat-models.mjs';
import { requestsEasyCutState, requestsEasyCutOpen, readEasyCutProjectState, openEasyCutArtifact } from './easycut.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { getPreferences, getTask, addTask, saveEasyCutNotice, findCompletedWork, InputError, stringField } from './store.mjs';
import { saveUpload, getInputs, materializeWork, recoverArtifact, sendArtifact, discardArtifacts } from './work-files.mjs';
import { excerpt, fileExcerpt } from './work-activity.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const isMovie = file => file.kind === 'video' && /\.mp4$/i.test(file.name);
const publicFile = ({id, name, kind, size}) => ({id, name, kind, size});

function logActivity(state,kind,label,{agentIndex,from,to,preview,files,status,excerpt:sample}={}) {
  const list=state.activity;
  const event={seq:(list.at(-1)?.seq || 0)+1,at:new Date().toISOString(),kind,label:excerpt(label,100)};
  for (const [key,index] of Object.entries({agentIndex,from,to})) {
    if (Number.isInteger(index) && index>=0 && index<3) event[key]=index;
  }
  if (['waiting','running','done','failed'].includes(status)) event.status=status;
  const short=excerpt(preview);
  if (short) event.preview=short;
  if (sample) event.excerpt=fileExcerpt([{name:sample.name,content:sample.text}],{authoredDocument:true});
  if (Array.isArray(files)) {
    const names=files.filter(name=>typeof name==='string').slice(0,8)
      .map(name=>excerpt(name.split(/[\\/]/).pop(),90)).filter(Boolean);
    if (names.length) event.files=names;
  }
  if (list.length>=80) list.splice(1,1);
  list.push(event);
  state.notify?.();
}

function contextFor(parentId, attachments) {
  const history = [];
  const ids = new Set(attachments);
  let current = parentId && getTask(parentId);
  if (parentId && !current) throw new InputError('이어갈 작업을 찾을 수 없습니다.');
  for (let depth = 0; current && depth < 4; depth++) {
    if (current.localHistory) {
      history.unshift({title:current.title, provider:current.provider, messages:importedContext(current.id)});
      break;
    }
    history.unshift({request: current.request, title: current.title, provider:current.provider, model:current.model,
      body: current.responses ? current.responses.filter(r=>!r.error).map(r=>'['+(r.model || r.provider)+'] '+r.body.slice(0,2400)).join('\n\n') : current.body.slice(0,6000),
      ...(current.canvaDraft?.state==='pending' ? {canvaDraftPending:true} : {}),
      sources:(current.sources || []).map(({title,url})=>({title,url})),
      team:current.team?.map(({provider,model,assignment,status})=>({provider,model,assignment,status})),
      skills: (current.skills || []).map(({id,name}) => ({id,name})),
      files: (current.artifacts || []).map(file => file.name)});
    for (const file of [...(current.artifacts || []), ...(current.inputs || [])]) {
      if (ids.size < 8) ids.add(file.id);
    }
    current = current.parentId && getTask(current.parentId);
  }
  return {history, ids: [...ids]};
}

async function buildOutputs(plan, inputs, state, recovery) {
  const jobs = [
    ...(plan.files || []).map(file => ({name:file.name, plan:{files:[file]}})),
    ...(plan.videos || []).map(video => ({name:video.name, plan:{videos:[video]}})),
    ...(plan.compositions || []).map(scene => ({name:scene.name, plan:{compositions:[scene],guideEvidence:plan.guideEvidence}})),
  ];
  if (jobs.length + (plan.compositions?.length || 0) + (plan.canvaExport?.urls?.length || 0) > 12) throw new InputError('한 요청에서 만들 수 있는 결과 파일은 12개입니다.');
  const artifacts = [];
  const issues = [...(plan.issues || [])];
  try {
    if (plan.canvaExport) {
      logActivity(state,'tool','Canva 내보내기 파일 다운로드',{status:'running'});
      recovery?.check();
      const files=await materializeCanvaExport(plan.canvaExport,{stableIds:recovery?.slots('canva',plan.canvaExport.urls.length)});
      artifacts.push(...files);
      logActivity(state,'artifact','Canva 내보내기 파일 저장',{files:files.map(file=>file.name),status:'done'});
    }
    for (const [index,job] of jobs.entries()) {
      recovery?.check();
      logActivity(state,'tool',job.plan.compositions || job.plan.videos ? '영상 렌더링 시작' : '결과 파일 작성 시작',{files:[job.name],status:'running'});
      try {
        const output=await materializeWork(job.plan, inputs,recovery?.slots('output'+index,job.plan.compositions?2:1));
        artifacts.push(...output);
        const sceneSource=output.find(file=>file.name.toLowerCase().endsWith('.tsx'));
        const sources=job.plan.files || (sceneSource && job.plan.compositions?.map(scene=>({name:sceneSource.name,content:scene.tsx})));
        logActivity(state,'artifact','결과 파일 생성',{files:output.map(file=>file.name),excerpt:fileExcerpt(sources,{authoredDocument:true}),status:'done'});
      } catch (error) {
        logActivity(state,'artifact','결과 파일 생성 실패',{files:[job.name],status:'failed'});
        if (!(error instanceof InputError) || error.code==='ENTRUSTED_REVIEW' || error.entrustedInterrupted) throw error;
        issues.push(job.name + ' — ' + error.message);
      }
    }
    if (jobs.length && !artifacts.length && !plan.event) throw new InputError(issues.join(' / '));
    return {artifacts, issues};
  } catch (error) {
    if (!recovery) await discardArtifacts(artifacts);
    throw error;
  }
}

export function normalizeWorkRequest(body) {
  const request = stringField(body.request,8000,'요청');
  const models = requestedModels(body);
  const previousTaskId = body.previousTaskId || undefined;
  const attachmentIds = body.attachmentIds ?? [];
  const id = body.clientRequestId ?? randomUUID();
  if (typeof id !== 'string' || !uuid.test(id) || (previousTaskId && (typeof previousTaskId !== 'string' || !uuid.test(previousTaskId))) || !Array.isArray(attachmentIds) || attachmentIds.length > 8 ||
    !attachmentIds.every(item => typeof item==='string' && uuid.test(item))) throw new InputError('대화 또는 첨부 파일 정보를 확인해 주세요.');
  const normalized = {provider:models[0].provider, request, previousTaskId, attachmentIds:[...new Set(attachmentIds)]};
  const surface=surfaceReference(body.surface);
  if (surface) normalized.surface=surface;
  if (models.length > 1) normalized.models = models;
  else if (models[0].model) normalized.model = models[0].model;
  const fingerprint = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  return {normalized,id,fingerprint};
}

export function workRoutes({runWork, google, jooShow, canva, surfaces, skillCatalog, searchPublicSkills, installSkill, date, json, readObject, openEasyCut=openEasyCutArtifact}) {
  const pending = new Map();
  const recent = new Map();
  const remember = (id, value) => {
    recent.set(id, value);
    if (recent.size > 120) recent.delete(recent.keys().next().value);
  };

  async function answer(members, request, inputs, history, state, easyCutState, surfaceTask, recovery) {
    const {provider,model} = members[0];
    state.stage = 'planning';
    state.message = '요청을 살펴보고 결과를 작성하고 있어요.';
    let plan=recovery?.data.plan && await recovery.restorePlan(canva);
    if (!plan) try {
      const snapshot=recovery?.data.settings || {today:date(),preferences:getPreferences()};
      if (recovery && !recovery.data.settings) recovery.save({settings:snapshot});
      plan = await runWork({provider, model, members, request, google, jooShow, canva:recovery?recovery.canva(canva):canva, easyCutState, surfaceTask, skillCatalog, searchPublicSkills, installSkill, ...snapshot, inputs, previous: history,recovery,
        onStage: ({phase,roles,skills,skill,label,team,agentIndex,status,from,to,preview,files,excerpt,forMerge}) => {
          if (phase === 'team-assigned') {
            state.team = team.map(row=>({...row}));
            state.team.forEach((member,index)=>logActivity(state,'assigned','과제 배정',{agentIndex:index,preview:member.assignment,status:'waiting'}));
            return;
          }
          if (phase === 'team-handoff') {
            logActivity(state,'handoff',forMerge ? '최종본에 반영할 결과 전달' : '다음 과제에 결과 전달',{from,to,preview,files,excerpt,status:'done'});
            return;
          }
          if (Number.isInteger(agentIndex) && state.team?.[agentIndex] && ['running','done','failed'].includes(status)) state.team[agentIndex].status = status;
          if (phase === 'team-member-finished') {
            logActivity(state,'result',status==='failed' ? '담당 결과를 받지 못함' : '담당 결과 작성 완료',{agentIndex,status,preview,files,excerpt}); return;
          }
          if (phase === 'team-plan') {
            state.message = '팀이 요청을 살펴보고 업무를 나누고 있어요.';
            logActivity(state,'plan','업무 분담 시작',{agentIndex:0,status:'running'}); return;
          }
          if (phase === 'team-work' || phase === 'author') {
            state.message = label || '요청에 맞는 결과를 작성하고 있어요.';
            logActivity(state,'work','작업 시작',{agentIndex,status:'running',preview:state.team?.[agentIndex]?.assignment}); return;
          }
          if (phase === 'team-merge') {
            state.message = '팀원들의 작업을 하나의 결과로 합치고 있어요.';
            logActivity(state,'merge','공동 결과 취합 시작',{agentIndex:0,status:'running'}); return;
          }
          if (phase === 'skill-search') {
            state.message = 'Vercel Skills에서 요청에 맞는 스킬을 찾고 있어요.';
            logActivity(state,'tool','Vercel Skills 검색',{status:'running'});
            return;
          }
          if (phase === 'skill-install') {
            state.message = skill + ' 스킬을 작업실에 설치하고 있어요.';
            logActivity(state,'tool','스킬 설치 시작',{preview:skill,status:'running'});
            return;
          }
          if (phase === 'skills' && skills?.length) {
            const names=skills.map(skill=>skill.name).join(' · ');
            state.message = names + ' 스킬을 적용하고 있어요.';
            logActivity(state,'tool','스킬 지침 적용',{preview:names,status:'done'});
            return;
          }
          if (phase === 'canva') {
            state.message = label || 'Canva 디자인을 조회하고 있어요.';
            logActivity(state,'tool',state.message,{status:'running'}); return;
          }
          if (phase === 'jooshow') {
            state.message = 'joo.show에서 공개 가이드 단계를 읽고 있어요.';
            logActivity(state,'tool','joo.show 공개 가이드 조회',{status:'running'}); return;
          }
          if (phase === 'google') {
            const services = roles.map(role => role === 'drive' ? 'Drive 파일' : 'Calendar 일정');
            state.message = 'Google ' + services.join(' 및 ') + ' 조회 중입니다.';
            logActivity(state,'tool','Google ' + services.join(' · ') + ' 조회',{status:'running'});
            return;
          }
          if (phase === 'research') {
            state.message = '공개 웹 자료와 출처를 확인하고 있어요.';
            logActivity(state,'tool','공개 웹 자료 조사 시작',{status:'running'}); return;
          }
          if (phase !== 'delegated') return;
          const labels = {writing:'문서',code:'코딩',data:'데이터',video:'영상'};
          const names=roles.map(role => labels[role]).join(' · ');
          state.message = names + ' 담당이 작업하고 있어요.';
          logActivity(state,'work',names+' 담당 작업 시작',{status:'running'});
        }});
      recovery?.savePlan(plan,state);
    } catch (error) {
      if (error.entrustedInterrupted || error.code==='ENTRUSTED_REVIEW') throw error;
      if (recovery?.data.effect) throw reviewRequired(recovery.data.effect);
      if (error instanceof InputError) throw error;
      const reason = typeof error.message === 'string' && /^(?:[가-힣]|ChatGPT|Codex|Claude|OpenAI)/u.test(error.message)
        ? error.message : 'AI 응답을 받지 못했습니다. 연결 상태를 확인하고 다시 시도하세요.';
      throw Object.assign(new Error(reason), {workStatus: 502});
    }
    state.stage = 'building';
    state.message = plan.compositions?.length ? 'TSX 장면을 MP4로 렌더링하고 있어요.' : '결과 파일을 만들고 확인하고 있어요.';
    const {artifacts, issues} = await buildOutputs(plan, inputs, state, recovery);
    const sources = (plan.sources || []).filter(source => {
      try {return typeof source.title === 'string' && ['https:','http:'].includes(new URL(source.url).protocol);} catch {return false;}
    }).slice(0, 40);
    let answerBody = plan.body;
    if (issues.length > (plan.issues?.length || 0) && artifacts.length) {
      answerBody = '만든 파일: ' + artifacts.map(file => file.name).join(', ') + '\n\n완료하지 못한 작업\n' + issues.map(issue => '• ' + issue).join('\n');
    }
    return {provider, model, team:plan.team, title:plan.title, body:answerBody, event:plan.event, skills:plan.skills,
      skillDiscovery:plan.skillDiscovery, canvaDraft:plan.canvaDraft, sources, issues, artifacts:artifacts.map(publicFile)};
  }

  async function openVideo(artifacts,inputs,state,recovery) {
    const candidates=artifacts.filter(isMovie);
    const choices=candidates.length ? candidates : inputs.filter(isMovie);
    if (choices.length!==1) return choices.length ? '편집할 영상 아래에서 ‘EasyCut에서 편집’을 선택하세요.' : '작업실에서 만든 MP4를 먼저 선택하세요.';
    if (recovery?.data.easyCutStarted) return '중단 전에 EasyCut 열기를 요청했는지 확인할 수 없습니다. EasyCut 창을 확인하고 필요하면 영상 아래에서 다시 여세요.';
    const video=choices[0];
    logActivity(state,'tool','EasyCut에 편집 열기 요청',{files:[video.name],status:'running'});
    recovery?.save({easyCutStarted:true});
    let handoff;
    try {handoff=await openEasyCut(video.id);}
    catch(error) {
      logActivity(state,'tool','EasyCut 열기 요청 실패',{status:'failed'});
      return error instanceof InputError ? error.message : 'EasyCut에 영상을 전달하지 못했습니다.';
    }
    logActivity(state,'tool',handoff.opened?'EasyCut에 열기 요청 전달':'EasyCut 열기 요청 확인 실패',{files:[video.name],status:handoff.opened?'done':'failed'});
    return handoff.opened ? 'EasyCut에 '+handoff.name+' 열기를 요청했습니다.' : 'EasyCut 열기를 확인하지 못했습니다.';
  }

  async function deliverReady(ready,receipt,state,recovery) {
    if (requestsEasyCutOpen(ready.request)) {
      state.activity=[...ready.activity];
      const notice=recovery.data.easyCutNotice || await openVideo(ready.artifacts,ready.inputs,state,recovery);
      recovery.save({easyCutNotice:notice});
      logActivity(state,'done',ready.issues.length?'완성된 부분 저장':'최종 결과 저장',{status:'done'});
      ready={...ready,activity:state.activity,easyCutNotice:notice};
    }
    recovery.check();
    return addTask(ready,receipt);
  }

  async function execute(body, id, fingerprint, state, recovery) {
    const {request, previousTaskId, attachmentIds} = body;
    const models = requestedModels(body);
    const decision = previousTaskId && !attachmentIds.length && canvaDraftDecision(request);
    const parent=decision && getTask(previousTaskId);
    const original=parent?.entrustedAnchor && recovery?.hooks.jobId===parent.entrustedJobId
      ? parent.parentId && getTask(parent.parentId) : parent;
    if (decision && original?.canvaDraft) {
      if (recovery?.data.effect && ['pending','committing','cancelling','unknown'].includes(original.canvaDraft.state))
        throw reviewRequired(recovery.data.effect);
      recovery?.markEffect('Canva 변경 요청');
      const updated = await finishCanvaTask(original.id, decision, canva);
      recovery?.check();
      if (recovery && ['committing','cancelling','exporting','unknown'].includes(updated.canvaDraft.state)) {
        throw reviewRequired('Canva 변경 요청');
      }
      return addTask({provider:models[0].provider, model:models[0].model, request, parentId:previousTaskId,
        title:updated.title, body:updated.body, sources:updated.sources, entrustedJobId:recovery?.hooks.jobId, artifacts:updated.artifacts || [], inputs:[]}, {id,fingerprint});
    }
    if (recovery?.data.effect && !recovery.data.plan) throw reviewRequired(recovery.data.effect);
    if (recovery?.data.ready) {
      const ready=recovery.data.ready;
      for (const file of ready.artifacts) {
        if (!await recoverArtifact(file.id,file.name)) throw reviewRequired('저장한 결과 파일');
      }
      return deliverReady(ready,{id,fingerprint},state,recovery);
    }
    const {history, ids} = contextFor(previousTaskId, attachmentIds);
    const inputs = await getInputs(ids,{verify:Boolean(recovery)});
    if (inputs.length) logActivity(state,'tool','첨부 자료 읽기 완료',{files:inputs.map(file=>file.name),status:'done'});
    let easyCutState;
    if (!recovery?.data.plan && requestsEasyCutState(request)) {
      logActivity(state,'tool','EasyCut 프로젝트 상태 조회',{status:'running'});
      easyCutState=await readEasyCutProjectState();
    }
    const surfaceTask = !recovery?.data.plan && await surfaces?.acquire(request,body.surface,id,(ref,label,agentIndex,status='running')=>{
      state.surface=ref;
      state.message=label;
      logActivity(state,'tool',label,{agentIndex,status});
    });
    let plan;
    try {
      if (surfaceTask) recovery?.markEffect('작업 화면의 동작');
      plan=await answer(models,request,inputs,history,state,easyCutState,surfaceTask,recovery);
    } finally {if (surfaceTask) surfaceTask.close();}
    if (surfaceTask || recovery?.data.surface) plan.surface=surfaceTask?.ref || recovery?.data.surface;
    const {artifacts,issues} = plan;
    const opensEasyCut = requestsEasyCutOpen(request);
    let task;
    try {
      const savedState={activity:[...state.activity]};
      if (!opensEasyCut) logActivity(savedState,'done',issues.length ? '완성된 부분 저장' : '최종 결과 저장',{status:'done'});
      const ready={...plan, activity:savedState.activity, request, issues, parentId:previousTaskId, inputs:inputs.map(publicFile), artifacts,
        entrustedJobId:recovery?.hooks.jobId};
      if (recovery) {
        recovery.save({ready});
        return await deliverReady(ready,{id,fingerprint},state,recovery);
      }
      task = addTask(ready,{id,fingerprint});
      state.activity=savedState.activity;
    } catch (error) {
      if (!recovery && plan.canvaDraft?.transactionId) {
        await canva.finishTextEdit(plan.canvaDraft.transactionId,'cancel').catch(()=>{});
      }
      if (!recovery) await discardArtifacts(artifacts);
      const winner = findCompletedWork(id);
      if (winner?.fingerprint === fingerprint) return winner.task;
      throw error;
    }
    if (opensEasyCut) {
      task.easyCutNotice=await openVideo(artifacts,inputs,state);
      logActivity(state,'done',issues.length ? '완성된 부분 저장' : '최종 결과 저장',{status:'done'});
      task.activity=state.activity;
      saveEasyCutNotice(task.id,task.easyCutNotice,task.activity);
    }
    return task;
  }

  async function handle(req, res, path, origin) {
    const status = path.match(/^\/api\/work-status\/([a-f0-9-]+)$/i);
    if (req.method === 'GET' && status) {
      const job = pending.get(status[1]) || recent.get(status[1]);
      if (job) json(res,200,{stage:job.stage,message:job.message,team:job.team,activity:job.activity,surface:job.surface,taskId:job.taskId});
      else {
        const saved=findCompletedWork(status[1])?.task;
        if (saved) json(res,200,{stage:'done',message:'완료했습니다.',team:saved.team,activity:saved.activity,surface:saved.surface,taskId:saved.id});
        else json(res,404,{error:'작업을 찾을 수 없습니다.'});
      }
      return true;
    }
    const file = path.match(/^\/api\/artifacts\/([a-f0-9-]+)(\/preview)?$/i);
    if (['GET','HEAD'].includes(req.method) && file) {
      await sendArtifact(res,file[1],{preview:!!file[2],range:req.headers.range,head:req.method==='HEAD'});
      return true;
    }
    if (req.method !== 'POST' || (path !== '/api/uploads' && path !== '/api/work')) return false;

    if (req.headers.origin !== origin) { json(res,403,{error:'이 앱의 대화에서 요청해 주세요.'}); return true; }
    const media = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (path === '/api/uploads') {
      if (media !== 'application/octet-stream') throw new InputError('첨부 파일 형식을 확인해 주세요.');
      let name;
      try {name = decodeURIComponent(req.headers['x-file-name'] || '');} catch {throw new InputError('첨부 파일 이름을 읽을 수 없습니다.');}
      json(res,201,publicFile(await saveUpload(req,name)));
      return true;
    }

    if (media !== 'application/json') {json(res,403,{error:'이 앱의 대화에서 요청해 주세요.'}); return true;}
    const body = await readObject(req);
    const {normalized,id,fingerprint}=normalizeWorkRequest(body);
    const prior = findCompletedWork(id);
    const running = pending.get(id);
    if ((prior && prior.fingerprint !== fingerprint) || (running && running.fingerprint !== fingerprint)) {
      json(res,409,{error:'이미 사용 중인 요청 번호입니다. 새 요청으로 보내 주세요.'}); return true;
    }
    if (prior) {json(res,200,prior.task); return true;}
    if (!running && pending.size >= 3) {json(res,429,{error:'세 작업이 실행 중입니다. 잠시 뒤 다시 보내 주세요.'}); return true;}
    let job = running;
    if (!job) {
      job = {fingerprint, stage:'preparing', message:'첨부 자료를 확인하고 있어요.',activity:[]};
      logActivity(job,'request','요청 접수',{status:'done'});
      pending.set(id,job);
      job.promise = execute(normalized,id,fingerprint,job).then(task => {
        remember(id,{stage:'done',message:task.issues?.length ? '일부 작업을 완료했습니다.' : '완료했습니다.',
          taskId:task.id,team:task.team,activity:task.activity,surface:task.surface});
        return task;
      }).catch(error => {
        logActivity(job,'failed','작업 종료 · 완료하지 못함',{status:'failed'});
        remember(id,{stage:'failed',message:'이 작업을 완료하지 못했습니다.',team:job.team,activity:job.activity,surface:job.surface});
        throw error;
      }).finally(() => pending.delete(id));
    }
    try {
      const task = await job.promise;
      if (!res.destroyed) json(res,running ? 200 : 201,task);
    } catch (error) {
      if (!res.destroyed) json(res,error.workStatus || (error instanceof InputError ? 400 : 500),{
        error:error.workStatus || error instanceof InputError ? error.message : '로컬 작업을 마치지 못했습니다.',
        team:job.team,activity:job.activity
      });
    }
    return true;
  }

  handle.runEntrusted=async function runEntrusted(body,runId,options) {
    const {normalized,id,fingerprint}=normalizeWorkRequest({...body,clientRequestId:runId});
    const prior=findCompletedWork(id);
    if (prior) {
      if (prior.fingerprint!==fingerprint) throw new InputError('다른 요청이 이미 이 실행 번호를 사용하고 있습니다.');
      return prior.task;
    }
    const recovery=new WorkRecovery(id,options);
    recovery.check();
    if (recovery.data.fingerprint && recovery.data.fingerprint!==fingerprint) throw new InputError('저장된 실행 조건과 현재 요청이 다릅니다.');
    if (!recovery.data.fingerprint) recovery.save({fingerprint});
    const state={activity:[...(recovery.data.activity || [])],stage:'preparing',message:'맡긴 일을 준비하고 있어요.'};
    state.notify=()=>{
      recovery.check();
      options.progress?.({stage:state.stage,message:state.message,activity:state.activity,team:state.team});
    };
    logActivity(state,'request',recovery.data.plan?'저장한 단계부터 재개':'맡긴 일 실행',{status:'done'});
    return execute(normalized,id,fingerprint,state,recovery);
  };
  return handle;
}
