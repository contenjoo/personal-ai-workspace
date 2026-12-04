"use strict";

window.createEntrustedPanel = function({api,el,button,feedback,saveDraft,updateControls,openJob,onChange,startJob,memberName}) {
  const byId = id => document.getElementById(id);
  const toggle = byId("entrusted-mode");
  const kind = byId("entrusted-kind");
  const time = byId("entrusted-time");
  const date = byId("entrusted-date");
  const day = byId("entrusted-day");
  const statuses = {scheduled:"예약됨",queued:"실행 대기",running:"실행 중",done:"완료",paused:"일시정지",
    cancelled:"취소됨",failed:"실패",review:"확인 필요",unchanged:"변경 없음"};
  const schedules = {now:"즉시 실행",once:"한 번 예약",daily:"매일",weekdays:"평일마다",weekly:"매주"};
  const weekdays = ["일","월","화","수","목","금","토"];
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  let jobs = [];
  let folder = null;
  let version = 0;
  let draftVersion = 0;
  let busy = false;
  let selectingFolder = false;
  let scheduleChosen = false;
  let dismissedProposal = "";
  let fetching = null;
  let timer = null;
  let fingerprint = "";
  const changing = new Set();
  let confirmingCancel=null;
  const isRepeating = value => ["daily","weekdays","weekly"].includes(value);
  const formatDate = value => {
    const when = new Date(value);
    return value && Number.isFinite(when.valueOf()) ? when.toLocaleString("ko-KR",{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"}) : "";
  };
  function describe(schedule) {
    if (!schedule) return "";
    if (schedule.kind==="once") return "한 번 예약 · "+formatDate(schedule.at);
    if (!isRepeating(schedule.kind)) return schedules[schedule.kind] || "";
    const d = schedule.kind==="weekly" ? " "+(weekdays[schedule.weekday] || "")+"요일" : "";
    return schedules[schedule.kind]+d+" "+(schedule.time || "")+(schedule.timeZone && schedule.timeZone!==zone?" ("+schedule.timeZone+")":"");
  }
  function showForm() {
    byId("entrusted-options").hidden = !toggle.checked;
    const repeated = isRepeating(kind.value);
    byId("entrusted-date-wrap").hidden = kind.value!=="once";
    byId("entrusted-time-wrap").hidden = !repeated;
    byId("entrusted-day-wrap").hidden = kind.value!=="weekly";
    byId("entrusted-zone").hidden = kind.value==="now";
    byId("entrusted-zone").textContent = "시간대 · "+zone;
    byId("entrusted-folder").textContent = folder?.name || "";
    byId("entrusted-clear").hidden = !folder;
    byId("entrusted-existing-wrap").hidden = !folder;
    byId("entrusted-pick").disabled = selectingFolder || busy;
    const submit = byId("submit-task");
    submit.querySelector("span").textContent = toggle.checked?"맡기기":"보내기";
    submit.setAttribute("aria-label",toggle.checked?"백그라운드 업무 등록":"요청 보내기");
    submit.title = submit.getAttribute("aria-label");
  }
  function parseSchedule(request) {
    const rule = request.trim().match(/^(평일(?:마다)?|매일|매주\s*([월화수목금토일])(?:요일)?)[ ,]*(?:(오전|오후|아침|저녁|밤|새벽)\s*)?(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|\s*(반))?/u);
    if (!rule) return null;
    let hours = Number(rule[4]);
    const minutes = rule[6]?30:Number(rule[5] || 0);
    if ((rule[3] && (hours<1 || hours>12)) || hours>23 || minutes>59) return;
    if (rule[3]) {
      if (hours===12) hours=0;
      if (/오후|저녁|밤/u.test(rule[3])) hours+=12;
    }
    return {kind:rule[1].startsWith("평일")?"weekdays":rule[2]?"weekly":"daily",
      time:String(hours).padStart(2,"0")+":"+String(minutes).padStart(2,"0"),weekday:weekdays.indexOf(rule[2])};
  }
  function proposalFor(request){
    if(dismissedProposal===request || !/(?:만들어|정리해|확인해|알려|작성해|보내\s*줘|안내해|요약해|생성해|제작해|분석해|검토해)/u.test(request)) return null;
    return parseSchedule(request);
  }
  function inferSchedule(request) {
    const parsed=parseSchedule(request);
    const suggestion=byId("entrusted-suggestion"), proposal=proposalFor(request);
    suggestion.hidden=toggle.checked || !proposal;
    if(proposal) suggestion.textContent=describe(proposal)+" 예약으로 맡기기";
    if (!toggle.checked || scheduleChosen) return;
    kind.value=parsed?.kind || "now";
    if(parsed){time.value=parsed.time;if(parsed.weekday>=0)day.value=String(parsed.weekday);}
    showForm();
  }
  function offer(request) {
    if (toggle.checked || !proposalFor(request)) return false;
    toggle.checked=true;inferSchedule(request);showForm();saveDraft();updateControls();
    feedback("entrusted-setup-status","실행 시각과 자료 범위를 확인한 뒤 맡기기를 누르세요.");
    kind.focus();return true;
  }
  function read(value) {
    draftVersion++;
    dismissedProposal="";byId("entrusted-suggestion").hidden=true;
    toggle.checked=Boolean(value);
    kind.value=value?.kind || "now";
    date.value=value?.date || "";
    time.value=value?.time || "08:00";
    day.value=String(value?.weekday ?? 1);
    folder=value?.folder?.id?value.folder:null;
    byId("entrusted-existing").checked=Boolean(value?.includeExisting);
    scheduleChosen=Boolean(value?.scheduleChosen);
    feedback("entrusted-setup-status"); inferSchedule(byId("request").value);showForm();
  }
  function snapshot() {
    return toggle.checked?{kind:kind.value,date:date.value,time:time.value,weekday:Number(day.value),folder,
      includeExisting:byId("entrusted-existing").checked,scheduleChosen}:null;
  }
  function payload() {
    if (!folder && /폴더.{0,35}(?:새\s*(?:파일|자료)|변경(?:된|이|을))/su.test(byId("request").value)) {
      byId("entrusted-pick").focus();
      throw new Error("확인할 자료 폴더를 먼저 선택해 주세요.");
    }
    const schedule={kind:kind.value};
    if (schedule.kind==="once") {
      const when=new Date(date.value);
      if (!Number.isFinite(when.valueOf()) || when.valueOf()<=Date.now()) throw new Error("앞으로 실행할 날짜와 시각을 선택해 주세요.");
      schedule.at=when.toISOString();
    }
    if (isRepeating(schedule.kind)) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time.value)) throw new Error("실행할 시각을 선택해 주세요.");
      schedule.time=time.value; schedule.timeZone=zone;
      if (schedule.kind==="weekly") schedule.weekday=Number(day.value);
    }
    return {schedule,...(folder?{folderId:folder.id,includeExisting:byId("entrusted-existing").checked}:{})};
  }
  toggle.addEventListener("change",()=>{
    dismissedProposal=toggle.checked?"":byId("request").value;
    inferSchedule(byId("request").value);showForm();saveDraft();updateControls();
  });
  byId("entrusted-suggestion").addEventListener("click",()=>offer(byId("request").value));
  byId("request").addEventListener("input",()=>inferSchedule(byId("request").value));
  for(const target of [kind,date,time,day]) target.addEventListener("change",()=>{scheduleChosen=true;showForm();saveDraft()});
  byId("entrusted-existing").addEventListener("change",saveDraft);
  byId("entrusted-clear").addEventListener("click",()=>{folder=null;byId("entrusted-existing").checked=false;showForm();saveDraft()});
  byId("entrusted-pick").addEventListener("click",async()=>{
    if (selectingFolder || busy) return;
    const previous=draftVersion;
    selectingFolder=true;showForm();updateControls();feedback("entrusted-setup-status","폴더 선택을 기다리는 중입니다.");
    try {
      const data=await api("/api/entrusted/folder","POST",{});
      if(previous!==draftVersion) return;
      if(data.folder?.id){
        if(!folder) byId("entrusted-existing").checked=!isRepeating(kind.value);
        folder={id:data.folder.id,name:data.folder.name};saveDraft();
      }
      feedback("entrusted-setup-status",data.folder?"":"폴더 선택을 취소했습니다.");
    }catch(error){if(previous===draftVersion)feedback("entrusted-setup-status",error.message,true)}
    finally{selectingFolder=false;showForm();updateControls();}
  });
  function jobCard(job) {
    const row=el("article",null,"jobs-card");
    const heading=el("div",null,"jobs-card-head");
    heading.append(el("h3",job.request),el("span",statuses[job.status] || "상태 확인 중","jobs-badge"));
    row.append(heading);
    const summary=[describe(job.schedule),job.folderName].filter(Boolean).join(" · ");
    if (summary) row.append(el("p",summary,"jobs-meta"));
    if (job.nextRunAt && !job.paused) row.append(el("p","다음 실행 · "+formatDate(job.nextRunAt),"jobs-meta"));
    if (job.retryAt && job.status==="queued") row.append(el("p","재시도 예정 · "+formatDate(job.retryAt),"jobs-meta"));
    if (job.lastRunAt) row.append(el("p","최근 실행 · "+formatDate(job.lastRunAt),"jobs-meta"));
    if (job.message) row.append(el("p",job.message,"jobs-message"));
    const activity=job.activity?.at(-1);
    if (activity?.label && activity.label!==job.message) row.append(el("p",activity.label,"jobs-meta"));
    if (job.team?.length || job.activity?.length) {
      const detail=el("details",null,"run-details");
      detail.dataset.jobDetail=job.id;
      detail.append(el("summary","작업 과정"));
      if (job.team?.length) {
        const roster=el("ul");
        for(const member of job.team) {
          const label=[memberName(member),member.assignment].filter(Boolean).join(" · ");
          if(label)roster.append(el("li",label));
        }
        detail.append(roster);
      }
      if (job.activity?.length) {
        const log=el("ol");
        for(const item of job.activity) if (item.label) log.append(el("li",[item.label,item.preview].filter(Boolean).join(" · ")));
        detail.append(log);
      }
      row.append(detail);
    }
    const actions=el("div",null,"jobs-actions");
    function add(label,action){
      const control=button(label,action==="open"?"secondary":"quiet");
      control.dataset.job=job.id;control.dataset.action=action;
      control.disabled=changing.has(job.id);
      actions.append(control);
    }
    if (job.anchorTaskId) add(job.taskId?"대화와 결과 보기":"원래 대화 열기","open");
    const terminal=["done","cancelled","review"].includes(job.status);
    const repeating=isRepeating(job.schedule?.kind);
    if (job.status==="failed") add("다시 시도","retry");
    if (repeating && !terminal) {
      const paused=job.paused || job.status==="paused";
      add(paused?"반복 재개":"반복 일시정지",paused?"resume":"pause");
      if (!["queued","running"].includes(job.activeRunStatus || job.status) && job.status!=="failed") add("지금 한 번 실행","run");
    }
    if (!terminal || job.status==="review") {
      if (confirmingCancel===job.id) {
        row.append(el("p","이 업무를 취소할까요? 이미 만든 결과는 대화에 남습니다.","jobs-message"));
        add("계속 맡기기","keep");add("취소 확정","confirmCancel");
      } else add("업무 취소","cancel");
    }
    row.append(actions);
    return row;
  }
  function render() {
    const count=jobs.filter(job=>!["done","cancelled","unchanged"].includes(job.status) || job.nextRunAt).length;
    byId("entrusted-count").textContent=String(count);byId("entrusted-count").hidden=!count;
    if (!byId("entrusted").open) return;
    const list=byId("entrusted-list");
    const focus=document.activeElement?.closest("[data-job]");
    const expanded=new Set([...list.querySelectorAll("details[open]")].map(item=>item.dataset.jobDetail));
    list.replaceChildren(...(jobs.length?jobs.map(jobCard):[el("p","아직 맡긴 일이 없습니다.","empty")]));
    for(const detail of list.querySelectorAll("details")) detail.open=expanded.has(detail.dataset.jobDetail);
    if (focus) [...list.querySelectorAll("[data-job]")].find(b=>b.dataset.job===focus.dataset.job && b.dataset.action===focus.dataset.action)?.focus({preventScroll:true});
  }
  function schedulePoll() {
    clearTimeout(timer);
    if (document.hidden) return;
    const rapid=jobs.some(job=>["queued","running"].includes(job.activeRunStatus || job.status)) || byId("entrusted").open;
    timer=setTimeout(()=>void load(),rapid?2500:15000);
  }
  async function load() {
    if(fetching)return fetching;
    const previous=version;
    fetching=(async()=>{
      try{
        const data=await api("/api/entrusted");
        if(previous!==version || !Array.isArray(data.jobs)) return;
        const next=JSON.stringify(data.jobs);
        if(next!==fingerprint){
          jobs=data.jobs;fingerprint=next;render();
        }
        await onChange(jobs);
      }catch(error){
        if(byId("entrusted").open)feedback("entrusted-feedback",error.message,true);
      }finally{fetching=null;schedulePoll();}
    })();
    return fetching;
  }
  function accept(job) {
    if(!job?.id || !job.anchorTaskId) throw new Error("등록된 업무를 확인하지 못했습니다. 같은 요청으로 다시 시도하세요.");
    version++;
    jobs=[job,...jobs.filter(item=>item.id!==job.id)];
    fingerprint="";render();schedulePoll();
  }
  byId("entrusted-refresh").addEventListener("click",()=>{feedback("entrusted-feedback");void load()});
  byId("entrusted-new").addEventListener("click",()=>{
    byId("entrusted").close();startJob();toggle.checked=true;showForm();saveDraft();byId("request").focus();
  });
  byId("entrusted-list").addEventListener("click",async event=>{
    const control=event.target.closest("[data-job]");
    if(!control || control.disabled) return;
    const job=jobs.find(j=>j.id===control.dataset.job), action=control.dataset.action;
    if(!job || changing.has(job.id))return;
    if(action==="open"){
      try{await openJob(job);byId("entrusted").close();}
      catch(error){feedback("entrusted-feedback",error.message,true);}
      return;
    }
    if(action==="cancel" || action==="keep"){
      confirmingCancel=action==="cancel"?job.id:null;render();
      [...byId("entrusted-list").querySelectorAll("[data-job]")].find(b=>b.dataset.job===job.id && b.dataset.action===(confirmingCancel?"keep":"cancel"))?.focus();
      return;
    }
    if(action==="confirmCancel" && confirmingCancel!==job.id)return;
    confirmingCancel=null;
    changing.add(job.id);render();feedback("entrusted-feedback");
    try{const data=await api("/api/entrusted/"+encodeURIComponent(job.id)+"/"+(action==="confirmCancel"?"cancel":action),"POST",{});accept(data.job);await onChange(jobs);}
    catch(error){feedback("entrusted-feedback",error.message,true);}
    finally{changing.delete(job.id);render();void load();}
  });
  document.addEventListener("visibilitychange",()=>{if(document.hidden)clearTimeout(timer);else void load()});
  byId("entrusted").addEventListener("close",()=>{confirmingCancel=null;schedulePoll()});
  return {
    read,snapshot,payload,accept,load,offer,
    get enabled(){return toggle.checked;},
    get selecting(){return selectingFolder;},
    all:()=>jobs,
    open(){feedback("entrusted-feedback");render();void load();},
    lock(locked){busy=locked;toggle.disabled=locked;byId("entrusted-new").disabled=locked;byId("entrusted-options").querySelectorAll("button,input,select").forEach(c=>{c.disabled=locked});byId("entrusted-pick").disabled=locked||selectingFolder;},
    inline(anchors) {
      const host=byId("entrusted-chat");
      const here=jobs.filter(job=>anchors.has(job.anchorTaskId) && !["done","cancelled"].includes(job.status));
      const signature=JSON.stringify(here.map(j=>[j.id,j.status,j.message,j.nextRunAt,j.paused]));
      if(host.dataset.signature===signature)return;
      host.dataset.signature=signature;
      host.hidden=!here.length;
      host.replaceChildren(...here.map(job=>{
        const line=el("div",null,"jobs-inline");
        const detail=job.message || (job.nextRunAt?"다음 실행 · "+formatDate(job.nextRunAt):"");
        line.append(el("strong",statuses[job.status] || "맡긴 일"),el("span",detail));
        const link=button("맡긴 일 보기","quiet");
        link.addEventListener("click",()=>document.querySelector('[data-open="entrusted"]').click());
        line.append(link);return line;
      }));
    },
  };
};
