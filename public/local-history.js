"use strict";

window.createLocalHistoryPanel = function({api,el,button,feedback,toDate,openTask,locked,renderMarkdown}) {
  const byId=id=>document.getElementById(id);
  const panel=byId("local-history"), list=byId("local-history-list");
  const query=byId("local-history-query"), count=byId("local-history-count");
  const more=byId("local-history-more"), retry=byId("local-history-retry");
  const providerLabel=provider=>({codex:"Codex",claude:"Claude Code",gemini:"Gemini"})[provider] || "AI";
  const sources=panel.querySelectorAll("[name=local-provider]");
  let opening=false;
  let version=0, offset=0, loading=false, debounced, openVisit=0;
  function notice(message="",isError=false) {feedback("local-history-feedback",message,isError);}
  function selectedProvider() {return [...sources].find(source=>source.checked).value;}

  async function openItem(item,action) {
    if (opening) return;
    if (locked()) {notice("현재 입력 작업이 끝난 뒤 대화를 열어 주세요.",true);return;}
    const visit=openVisit, selection=version;
    opening=true;for (const control of list.querySelectorAll("button")) control.disabled=true;
    action.textContent=item.taskId?"여는 중…":"가져오는 중…";notice();
    try {
      if (!item.taskId) {
        const data=await api("/api/local-history/import","POST",{id:item.id});
        if (typeof data.taskId!=="string" || !data.taskId) throw new Error("가져온 대화를 찾지 못했습니다.");
        item.taskId=data.taskId;
      }
      if (visit!==openVisit || selection!==version || !panel.open) return;
      await openTask(item.taskId,()=>visit===openVisit && selection===version && panel.open);
    } catch(error) {
      if (visit===openVisit && selection===version && panel.open) notice(error.message,true);
    } finally {
      opening=false;for (const control of list.querySelectorAll("button")) control.disabled=false;
      action.textContent=item.taskId?"대화 열기":"가져오기";
      action.setAttribute("aria-label",(item.title || "제목 없는 대화")+" "+action.textContent);
    }
  }
  function rowFor(item) {
    const row=el("div",null,"local-history-row");
    const info=el("div",null,"local-item-info");
    info.append(el("strong",item.title || "제목 없는 대화"));
    const details=[item.updatedAt && toDate(item.updatedAt),item.project].filter(Boolean).join(" · ");
    if (details) info.append(el("small",details));
    const action=button(item.taskId?"대화 열기":"가져오기","secondary");
    action.disabled=opening;
    action.setAttribute("aria-label",(item.title || "제목 없는 대화")+" "+action.textContent);
    action.addEventListener("click",()=>void openItem(item,action));
    row.append(info,action);
    return row;
  }
  async function load() {
    if (loading || !panel.open) return;
    const current=version, provider=selectedProvider();
    loading=true;more.disabled=true;retry.hidden=true;
    list.setAttribute("aria-busy","true");notice("기록을 불러오는 중…");
    try {
      const search=new URLSearchParams({provider,q:query.value.trim(),offset:String(offset),limit:"25"});
      const data=await api("/api/local-history?"+search);
      if (current!==version) return;
      if (!Array.isArray(data.items)) throw new Error("로컬 기록 목록을 읽지 못했습니다.");
      list.append(...data.items.map(rowFor));offset+=data.items.length;
      more.hidden=!data.hasMore || !data.items.length;
      count.textContent=offset ? (Number.isSafeInteger(data.total) ? data.total+"개 중 " : "")+offset+"개 표시" : "";
      const empty=query.value.trim() ? "일치하는 대화가 없습니다." : "이 기기에서 "+providerLabel(provider)+" 대화 기록을 찾지 못했습니다.";
      notice(offset?"":empty);
    } catch(error) {
      if (current!==version) return;
      more.hidden=true;retry.hidden=false;notice(error.message,true);
    } finally {
      if (current===version) {loading=false;more.disabled=false;list.setAttribute("aria-busy","false");}
    }
  }
  function reset(delay=0) {
    clearTimeout(debounced);version++;offset=0;loading=false;list.replaceChildren();
    more.hidden=true;retry.hidden=true;count.textContent="";notice();
    if (delay) debounced=setTimeout(()=>void load(),delay);else void load();
  }
  for (const source of sources) source.addEventListener("change",()=>reset());
  query.addEventListener("input",()=>reset(180));
  more.addEventListener("click",()=>void load());retry.addEventListener("click",()=>void load());
  panel.addEventListener("close",()=>{if(!panel.open){version++;openVisit++;clearTimeout(debounced);}});

  // Session copies are immutable. Share in-flight reads between renders and limit retained conversations.
  const cache=new Map(), reading=new Map();
  async function read(id) {
    if (cache.has(id)) return cache.get(id);
    if (reading.has(id)) return reading.get(id);
    const request=api("/api/local-history/chat/"+encodeURIComponent(id)).then(data=>{
      if (!Array.isArray(data.messages)) throw new Error("대화 내용을 읽지 못했습니다.");
      const copy={...data,messages:data.messages.filter(m=>m && ["user","assistant"].includes(m.role) && typeof m.text==="string"),visible:24};
      cache.set(id,copy);if (cache.size>4) cache.delete(cache.keys().next().value);
      return copy;
    }).finally(()=>reading.delete(id));
    reading.set(id,request);
    return request;
  }
  function messageNode(message,provider) {
    const user=message.role==="user";
    const node=el("section",null,"local-message "+(user?"local-user":"local-assistant"));
    node.dataset.localRole=message.role;
    const label=el("p",user?"나":providerLabel(provider),"local-message-label");
    if (message.at && toDate(message.at)) {
      const time=el("time",toDate(message.at));time.dateTime=message.at;
      label.append(" · ",time);
    }
    const body=user?el("div",message.text,"user-msg"):el("div",null,"response");
    if (!user) body.append(renderMarkdown(message.text));
    node.append(label,body);return node;
  }
  function transcript(task) {
    const box=el("article",null,"turn local-transcript");
    const source=providerLabel(task.localHistory.provider);
    box.setAttribute("aria-label",source+"에서 가져온 대화");
    const heading=el("p",[source+"에서 가져온 대화",task.localHistory.updatedAt && toDate(task.localHistory.updatedAt)].filter(Boolean).join(" · "),"local-origin");
    const body=el("div");box.append(heading,body);
    const fill=async()=>{
      body.replaceChildren(el("p","대화 내용을 불러오는 중…","feedback"));
      try {
        const copy=await read(task.id);
        if (!box.isConnected) return;
        const messages=copy.messages;
        body.replaceChildren();
        if (!messages.length) {body.append(el("p","표시할 메시지가 없습니다.","feedback"));return;}
        let start=Math.max(0,messages.length-copy.visible);
        const earlier=button("이전 메시지 더 보기","secondary local-earlier");
        const turns=el("div");
        const draw=(from,to)=>messages.slice(from,to).map(msg=>messageNode(msg,copy.provider));
        turns.append(...draw(start,messages.length));
        earlier.hidden=!start;
        earlier.addEventListener("click",()=>{
          const before=turns.firstElementChild;
          const top=before.getBoundingClientRect().top;
          const next=Math.max(0,start-24);
          turns.prepend(...draw(next,start));copy.visible=messages.length-next;start=next;
          earlier.hidden=!next;
          window.scrollBy(0,before.getBoundingClientRect().top-top);
          if (!next) {heading.tabIndex=-1;heading.focus({preventScroll:true});}
        });
        body.append(earlier,turns);
      } catch(error) {
        if (!box.isConnected) return;
        const again=button("다시 불러오기","secondary");again.addEventListener("click",()=>void fill());
        body.replaceChildren(el("p",error.message,"feedback error"),again);
      }
    };
    void fill();return box;
  }
  return {providerLabel,transcript,open(){openVisit++;query.value="";reset();query.focus({preventScroll:true});}};
};
