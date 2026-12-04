"use strict";

const teamStatus = {waiting:"대기 중",running:"작업 중",done:"완료",failed:"작업 실패"};
const activityClock = new Intl.DateTimeFormat("ko-KR",{hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
function workAgentName(member) {
  const model = providers.find(p => p.id === member.provider)?.models?.find(m => member.model && m.id === member.model);
  return model?.label || member.model || ({codex:"ChatGPT · Codex",claude:"Claude",chatgpt:"ChatGPT"})[member.provider] || "에이전트";
}
function workActor(team,index) {
  return Number.isInteger(index) && team[index] ? teamSeatName(index) + " · " + workAgentName(team[index]) : "작업실";
}
function activityTime(when) {
  const date = new Date(when);
  return Number.isFinite(date.getTime()) ? activityClock.format(date) : "";
}
function eventRoute(event,team) {
  return Number.isInteger(event.from) && Number.isInteger(event.to)
    ? workActor(team,event.from) + " → " + workActor(team,event.to)
    : Number.isInteger(event.agentIndex) ? workActor(team,event.agentIndex) : "";
}
function addEvidence(node,event) {
  if (event.excerpt?.name && typeof event.excerpt.text === "string" && event.excerpt.text) {
    const sample = el("figure",null,"activity-excerpt");
    sample.append(el("figcaption",event.excerpt.name),el("pre",event.excerpt.text));
    node.append(sample);
  }
  if (event.preview) {
    if (event.kind==="handoff") node.append(el("small","보낸 팀원의 작업 메모","activity-note-label"));
    const preview = el("blockquote",null,"activity-preview");
    preview.append(workspaceMarkdown.render(event.preview));
    node.append(preview);
  }
  const extraFiles=(event.files || []).filter(name=>name!==event.excerpt?.name);
  if (extraFiles.length) {
    const files = el("ul",null,"activity-files");
    files.setAttribute("aria-label","관련 파일");
    for (const name of extraFiles) files.append(el("li",name));
    node.append(files);
  }
}
function makeWorkView() {
  const panel = el("section",null,"work-view");
  panel.setAttribute("aria-label","에이전트 작업 현장");
  const header = el("div",null,"work-heading");
  const title = el("h2","작업 현장");
  const state = el("span",null,"work-state");
  header.append(title,state);
  const board = el("div",null,"work-board");
  const seats = el("div",null,"work-seats");
  seats.setAttribute("role","group");
  seats.setAttribute("aria-label","담당 에이전트");
  const rail = el("div",null,"work-rail");
  const pointer = el("i",null,"work-pointer");
  pointer.setAttribute("aria-hidden","true");
  rail.append(pointer);
  board.append(seats,rail);
  const current = el("p",null,"work-current");
  current.setAttribute("role","status");
  const transfer = el("div",null,"work-transfer");
  transfer.hidden = true;
  const submitted = el("div",null,"work-submitted");
  submitted.hidden = true;
  const log = el("details",null,"work-log");
  const summary = el("summary","전체 작업 기록");
  const list = el("ol",null,"work-entries");
  log.append(summary,list);
  panel.append(header,board,current,transfer,submitted,log);
  return {panel,title,state,board,seats,rail,pointer,current,transfer,submitted,log,summary,list};
}
function syncWorkView(view,{team=[],activity=[],message="",mode="live",partial=false}) {
  const {panel,title,state,board,seats,rail,current,transfer,submitted,log,summary,list} = view;
  const last = activity.at(-1);
  // A poll can return the same state for several seconds. Preserve focus, expansion and pointer position.
  const key = JSON.stringify([mode,partial,team,last?.seq,activity.length,message]);
  if (view.key === key) return;
  view.key = key;
  panel.dataset.mode = mode;
  const moving = mode === "live" || mode === "replay";
  title.textContent = mode === "live" ? "작업 현장" : "작업 기록";
  state.textContent = mode === "live" ? "진행 중" : mode === "failed" ? "중단" : mode === "replay" ? "기록 재생" : partial ? "일부 완료" : "완료";
  board.hidden = !team.length;
  board.dataset.count = String(team.length);
  for (const [i,member] of team.entries()) {
    let seat = seats.children[i];
    if (!seat) {
      seat = el("details",null,"work-seat");
      const heading = el("summary");
      heading.append(el("span",null,"seat-icon"),el("span",null,"seat-identity"),el("span",null,"seat-state"),el("span",null,"seat-brief"));
      seat.append(heading,el("p",null,"seat-full"));
      seats.append(seat);
    }
    const task = member.assignment;
    const waitingFor = (member.dependsOn || []).map(n=>teamSeatName(n)).join(", ");
    const leadPhase = moving && i===0 && ["plan","merge"].includes(last?.kind) ? last.kind : "";
    const inSoloWork = moving && team.length===1 && last?.kind==="work";
    const seatState = leadPhase || inSoloWork ? "running" : member.status || "";
    const seatKey = JSON.stringify([member,i,team.length,leadPhase,inSoloWork]);
    if (seat.dataset.key === seatKey) continue;
    seat.dataset.key = seatKey;
    seat.dataset.state = seatState;
    const [glyph,identity,status,brief] = seat.firstElementChild.children;
    glyph.textContent = member.provider === "claude" ? "C" : ["chatgpt","codex"].includes(member.provider) ? "G" : "A";
    glyph.dataset.provider = member.provider || "";
    glyph.setAttribute("aria-hidden","true");
    identity.replaceChildren(el("small",team.length===1 ? "담당 에이전트" : teamSeatName(i)),el("strong",workAgentName(member)));
    status.textContent = leadPhase==="plan" ? "업무 분담 중" : leadPhase==="merge" ? "취합 중" : teamStatus[seatState] || "";
    brief.textContent = task || (moving ? "업무 배정 전" : "");
    seat.lastElementChild.textContent = [task,waitingFor && ("선행 담당 · " + waitingFor)].filter(Boolean).join("\n");
  }
  while (seats.children.length > team.length) seats.lastElementChild.remove();
  // The pointer follows a reported worker or an actual recipient. It does not move on a timer.
  const focused = [...activity].reverse().find(e=>Number.isInteger(e.to) || Number.isInteger(e.agentIndex));
  const seatIndex = focused?.to ?? focused?.agentIndex ?? team.findIndex(m=>m.status==="running");
  const workspaceAction = last && ["request","tool","artifact","done","failed"].includes(last.kind);
  rail.hidden = seatIndex < 0 || seatIndex >= team.length || !moving || Boolean(workspaceAction);
  current.dataset.actor = moving && workspaceAction ? "workspace" : "agent";
  rail.dataset.seat = String(seatIndex);
  current.textContent = moving ? (last?.label || message) : mode === "failed" ? message : "";
  current.hidden = !current.textContent;
  const handoff = [...activity].reverse().find(e=>e.kind==="handoff");
  transfer.hidden = !handoff;
  const contextKey = JSON.stringify(team.map(m=>[m.provider,m.model]));
  if (handoff && (view.handoffSeq !== handoff.seq || view.contextKey !== contextKey)) {
    view.handoffSeq = handoff.seq;
    const heading = el("div",null,"transfer-heading");
    heading.append(el("strong","결과 인계"),el("time",activityTime(handoff.at)));
    const route = el("div",null,"transfer-route");
    const arrow = el("span","→","transfer-arrow");
    route.append(el("span",workActor(team,handoff.from)),arrow,el("span",workActor(team,handoff.to)));
    transfer.replaceChildren(heading,route);
    if (!handoff.preview && !handoff.files?.length && handoff.label) transfer.append(el("p",handoff.label,"transfer-label"));
    addEvidence(transfer,handoff);
  }
  const latestOutput = [...activity].reverse().find(e=>["result","artifact"].includes(e.kind) && e.status!=="failed" && (e.preview || e.excerpt || e.files?.length));
  submitted.hidden = !latestOutput || (handoff && latestOutput.seq <= handoff.seq);
  if (!submitted.hidden && (view.outputSeq !== latestOutput.seq || view.contextKey !== contextKey)) {
    view.outputSeq = latestOutput.seq;
    const byline = latestOutput.kind==="artifact" ? "생성한 파일" : workActor(team,latestOutput.agentIndex) + " 제출";
    submitted.replaceChildren(el("strong",byline,"submitted-heading"));
    addEvidence(submitted,latestOutput);
  }
  log.hidden = !activity.length;
  summary.textContent = "전체 작업 기록 (" + activity.length + ")";
  if (list.children.length > activity.length || view.contextKey !== contextKey || (list.firstElementChild && list.firstElementChild.dataset.seq !== String(activity[0]?.seq))) list.replaceChildren();
  view.contextKey = contextKey;
  for (let i=list.children.length;i<activity.length;i++) {
    const event = activity[i];
    const row = el("li",null,"work-entry");
    row.dataset.kind = event.kind;
    row.dataset.seq = String(event.seq);
    const head = el("div",null,"entry-head");
    const time = el("time",activityTime(event.at));
    if (time.textContent) time.dateTime = event.at;
    head.append(el("strong",event.label),time);
    row.append(head);
    const route = eventRoute(event,team);
    if (route) row.append(el("small",route,"entry-route"));
    addEvidence(row,event);
    list.append(row);
  }
}
function taskWorkView(task) {
  if (!task.activity?.length) return null;
  const view = makeWorkView();
  const team = task.team?.length ? task.team : [{provider:task.provider,model:task.model,status:task.error?"failed":"done"}];
  syncWorkView(view,{team,activity:task.activity,mode:task.error?"failed":"done",partial:Boolean(task.issues?.length)});
  addWorkReplay(view,task,team);
  return view.panel;
}
function addWorkReplay(view,task,team) {
  const events = task.activity;
  if (events.length < 2) return;
  const actions = el("div",null,"work-replay-controls");
  const start = button("과정 다시 보기","work-replay-start");
  const back = button("이전 단계","replay-nav");
  const forward = button("다음 단계","replay-nav");
  const toggle = button("일시정지","replay-nav");
  const exit = button("끝내기","replay-nav");
  const count = el("span",null,"replay-count");
  const nav = el("div",null,"work-replay-nav");
  nav.append(count,back,forward,toggle,exit);
  nav.hidden = true;
  actions.append(start,nav);
  view.log.before(actions);
  let index = 0;
  let playing = false;
  let timer;
  function paint() {
    const prefix = events.slice(0,index+1);
    const rows = team.map(member=>({...member,assignment:"",dependsOn:[],status:"waiting"}));
    for (const event of prefix) {
      if (event.kind === "assigned") {
        const owners = Number.isInteger(event.agentIndex) ? [event.agentIndex] : rows.map((_,i)=>i);
        for (const i of owners) if (team[i]) Object.assign(rows[i],{assignment:team[i].assignment,dependsOn:team[i].dependsOn});
      }
      const row = rows[event.agentIndex];
      if (row && event.kind==="work") row.status = "running";
      if (row && event.kind==="result") row.status = event.status==="failed" ? "failed" : "done";
      if (row && event.kind==="failed") row.status = "failed";
      if (event.kind==="done") rows.forEach((row,i)=>Object.assign(row,team[i]));
    }
    syncWorkView(view,{team:rows,activity:prefix,mode:"replay"});
    back.disabled = index === 0;
    forward.disabled = index === events.length-1;
    if (forward.disabled) playing = false;
    toggle.textContent = playing ? "일시정지" : index===events.length-1 ? "처음부터" : "계속 재생";
    count.textContent = (index+1) + " / " + events.length;
    clearTimeout(timer);
    if (playing) {
      const gap = Date.parse(events[index+1].at)-Date.parse(events[index].at);
      timer = setTimeout(()=>{
        if (!view.panel.isConnected) return;
        index++; paint();
      }, Math.min(2200,Math.max(850,gap || 0)));
    }
  }
  start.addEventListener("click",()=>{
    index=0;playing=!matchMedia("(prefers-reduced-motion: reduce)").matches;
    start.hidden=true;nav.hidden=false;paint();toggle.focus({preventScroll:true});
  });
  back.addEventListener("click",()=>{playing=false;index=Math.max(0,index-1);paint();});
  forward.addEventListener("click",()=>{playing=false;index=Math.min(events.length-1,index+1);paint();});
  toggle.addEventListener("click",()=>{
    if (!playing && index===events.length-1) index=0;
    playing=!playing;paint();
  });
  exit.addEventListener("click",()=>{
    clearTimeout(timer);playing=false;nav.hidden=true;start.hidden=false;
    syncWorkView(view,{team,activity:events,mode:task.error?"failed":"done",partial:Boolean(task.issues?.length)});
    start.focus({preventScroll:true});
  });
}
