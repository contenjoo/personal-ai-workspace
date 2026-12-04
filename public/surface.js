"use strict";

const surfaceDesk = (() => {
  const $ = id => document.getElementById(id);
  const storage = "personal-agent.surface-by-turn.v1";
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem(storage) || "{}") || {}; } catch {}
  let ownerKey = "", files = [], reference = null, selectedFile = "", tab = "result";
  let fromTask = null, viewState = null, serial = 0, previewSerial = 0;
  let refreshTimer, acting = false, connecting = false, lastFile = "", macInfo = null, browserAvailable = false;
  function refKey(ref) { return ref ? ref.kind + "/" + ref.id : ""; }
  function validRef(ref) { return ref && ["browser","mac"].includes(ref.kind) && typeof ref.id==="string" && ref.id.length>0 && ref.id.length<160; }
  function keyFor(id) { return id || "new"; }
  function put(key,value) {
    saved[key] = value;
    try { sessionStorage.setItem(storage,JSON.stringify(saved)); } catch {}
  }
  function stored(key,fallback) {
    const ref=Object.hasOwn(saved,key) ? saved[key] : fallback;
    return validRef(ref) ? {kind:ref.kind,id:ref.id} : null;
  }
  function notice(id,value="",error=false) {
    const node=$(id);
    if (node.textContent!==value) node.textContent=value;
    node.classList.toggle("error",error);
  }
  function node(tag,value,className) {
    const item=document.createElement(tag);
    if (value!=null) item.textContent=value;
    if (className) item.className=className;
    return item;
  }
  function endpoint(ref,op) {
    return ref.kind==="mac" ? "/api/mac/"+op : "/api/surfaces/browser/"+encodeURIComponent(ref.id)+(op ? "/"+op : "");
  }
  function renderTabs() {
    const visible=!!reference || files.length>0;
    $("surface-desk").hidden=!visible;
    $("workspace").classList.toggle("with-desk",visible);
    for(const name of ["live","result"]) {
      const active=name===tab, control=$("desk-tab-"+name);
      control.setAttribute("aria-selected",String(active));
      control.tabIndex=active ? 0 : -1;
      $("desk-"+name).hidden=!active;
    }
    for(const b of document.querySelectorAll("[data-desk-mcp]")) b.hidden=b.dataset.deskMcp!==reference?.kind;
    $("desk-connect-start").hidden=!!reference;
    $("desk-active").hidden=!reference;
    $("desk-no-files").hidden=!!files.length;
    $("desk-file").hidden=!files.length;
  }
  function selectTab(name,focus=false) {
    const changed=tab!==name;
    tab=name;
    renderTabs();
    if (focus) $("desk-tab-"+name).focus({preventScroll:true});
    if (name==="result") void showFile();
    if (changed) restartLive(false);
  }
  for(const name of ["live","result"]) {
    const btn=$("desk-tab-"+name);
    btn.addEventListener("click",()=>selectTab(name));
    btn.addEventListener("keydown",event=>{
      const next=["ArrowRight","ArrowLeft"].includes(event.key) ? (name==="live"?"result":"live") : event.key==="Home"?"live":event.key==="End"?"result":null;
      if (next) {event.preventDefault();selectTab(next,true);}
    });
  }
  function disclosure(title,text,open=false) {
    const details=node("details",null,"desk-text");
    details.open=open;
    details.append(node("summary",title),node("pre",text));
    return details;
  }
  async function showFile() {
    const file=files.find(item=>item.id===selectedFile);
    if (!file || tab!=="result" || lastFile===file.id) return;
    const body=$("desk-file-body"), version=++previewSerial;
    lastFile=file.id;
    const base="/api/artifacts/"+encodeURIComponent(file.id);
    $("desk-download").href=base;
    $("desk-download").download=file.name;
    body.replaceChildren(node("p","미리보기를 불러오는 중…","desk-placeholder"));
    try {
      const data=await api(base+"/inspect");
      if (version!==previewSerial) return;
      body.replaceChildren();
      if (data.kind==="video") {
        const player=document.createElement("video");
        player.controls=true;player.playsInline=true;player.preload="metadata";player.src=base+"/preview";
        player.setAttribute("aria-label",file.name+" 영상 미리보기");body.append(player);
      } else if (data.kind==="image" && data.imageUrl===base+"/preview") {
        const figure=node("figure",null,"desk-page");
        const image=node("img");image.alt=file.name;image.src=data.imageUrl;
        image.addEventListener("error",()=>figure.replaceChildren(node("figcaption","이미지를 열 수 없습니다. 원본을 다운로드해 주세요.")),{once:true});
        figure.append(image);body.append(figure);
      } else if(data.kind==="document") {
        if (data.imageUrl===base+"/first-page.png") {
          const figure=node("figure",null,"desk-page");
          const img=node("img");img.alt=file.name+" 첫 페이지";
          const fallback=typeof data.text==="string" ? disclosure("문서 본문",data.text) : null;
          img.addEventListener("error",()=>{
            if (version!==previewSerial) return;
            figure.replaceChildren(node("figcaption","첫 페이지 이미지를 열 수 없습니다."));
            if(fallback) fallback.open=true;
          },{once:true});
          img.src=data.imageUrl;
          const zoom=node("a",null,"desk-page-zoom");
          zoom.href=data.imageUrl;zoom.target="_blank";zoom.rel="noopener noreferrer";
          zoom.setAttribute("aria-label",file.name+" 첫 페이지 크게 보기");
          zoom.append(img,node("span","첫 페이지 크게 보기 ↗"));
          figure.append(zoom);
          body.append(figure);
          if (fallback) body.append(fallback);
        } else body.append(node("pre",data.text || "추출할 수 있는 본문이 없습니다.","desk-source"));
      } else body.append(node("pre",data.text ?? "내용이 없습니다.","desk-source"));
    } catch(error) {
      if(version!==previewSerial) return;
      const retry=node("button","다시 불러오기","quiet");
      retry.type="button";retry.addEventListener("click",()=>{lastFile="";void showFile();});
      body.replaceChildren(node("p",error.message,"desk-placeholder"),retry);
    }
  }
  function openFile(file) {
    if(!files.some(f=>f.id===file.id)) return;
    selectedFile=file.id;$("desk-picker").value=file.id;
    selectTab("result",true);
    $("surface-desk").scrollIntoView({block:"nearest"});
  }
  $("desk-picker").addEventListener("change",()=>{selectedFile=$("desk-picker").value;void showFile();});
  function context(id,chain,run) {
    const key=keyFor(id),changed=ownerKey!==key;
    ownerKey=key;
    fromTask=chain.at(-1)?.surface;
    const next=stored(key,fromTask);
    const refChanged=refKey(next)!==refKey(reference);
    reference=next;
    const latest=[];
    for(const task of [...chain].reverse()) {
      for(const output of [...(task.artifacts || []),...(task.responses || []).flatMap(item=>item.artifacts || [])])
        if(output?.id && !latest.some(f=>f.id===output.id)) latest.push(output);
    }
    const changedFiles=latest.map(f=>f.id).join()!==files.map(f=>f.id).join();
    files=latest;
    if(changedFiles || changed) {
      const select=$("desk-picker");select.replaceChildren();
      for(const file of files) { const opt=node("option",file.name);opt.value=file.id;select.append(opt); }
      if(changed || !files.some(f=>f.id===selectedFile)) selectedFile=files[0]?.id || "";
      select.value=selectedFile;
      lastFile="";++previewSerial;
      if (!files.length) $("desk-file-body").replaceChildren();
    }
    if(changed || refChanged) tab=reference && (run || !files.length || !changed) ? "live" : "result";
    if(!reference && files.length && changedFiles) tab="result";
    renderTabs();
    if(changed || refChanged) {
      restartLive(true);
      if(reference && tab==="result") void validateReference(reference);
    }
    if(tab==="result") void showFile();
  }
  async function validateReference(ref, reportError=false) {
    if (!ref) return null;
    try {
      const raw=await api(endpoint(ref,ref.kind==="mac"?"status":""));
      const state=ref.kind==="mac" ? raw.session : raw;
      if (!state || state.id!==ref.id || controlMode(state)==="closed") detach(ref);
      else if (refKey(ref)===refKey(reference)) return ref;
    } catch(error) {
      if ([400,404,410].includes(error.status)) detach(ref);
      else if (reportError) throw error;
    }
    return null;
  }
  function attach(ref) {
    if(!validRef(ref)) return;
    put(ownerKey||"new",{kind:ref.kind,id:ref.id});reference=stored(ownerKey,ref);
    tab="live";renderTabs();restartLive(true);
  }
  function fromRun(parent,ref) {
    if(keyFor(parent)!==ownerKey || !validRef(ref) || refKey(ref)===refKey(reference) || suppressed.has(refKey(ref))) return;
    attach(ref);
    if(innerWidth<1100) $("surface-desk").scrollIntoView({block:"nearest"});
  }
  const suppressed=new Set();
  function complete(parent,task) {
    const source=keyFor(parent);
    const ref=stored(source,task.surface);
    if(validRef(task.surface) && !suppressed.has(refKey(task.surface))) put(task.id,{kind:task.surface.kind,id:task.surface.id});
    else if(ref) put(task.id,ref);
    if(source==="new") { delete saved.new; try {sessionStorage.setItem(storage,JSON.stringify(saved));}catch{} }
  }
  function detach(ref) {
    if(refKey(ref)!==refKey(reference)) return;
    suppressed.add(refKey(ref));
    put(ownerKey,null);reference=null;
    tab=files.length?"result":"live";renderTabs();restartLive(true);
    if(files.length) void showFile();
  }
  function controlMode(state) {return state.mode || state.owner;}
  function paintSession(state,ref) {
    viewState=state;
    const human=controlMode(state)==="human",web=ref.kind==="browser";
    const target=$("desk-target");
    const title=state.title || state.app || (web?"작업실 브라우저":"Mac 창");
    target.textContent=title;target.title=state.url || title;
    $("desk-owner").textContent=human?"직접 조작 중":"팀이 조작";
    $("desk-owner-btn").textContent=human?"팀에 돌려주기":"내가 조작";
    $("desk-frame").setAttribute("aria-label",human && web ? "브라우저 직접 조작. 클릭하거나 방향키, Enter를 사용할 수 있습니다." : title+" 실제 화면");
    $("desk-owner-btn").disabled=acting;
    $("desk-stop").disabled=acting;
    $("desk-human").hidden=!human;
    $("desk-web-input").hidden=!human || !web;
    $("desk-scroll").hidden=!human || !web;
    $("desk-human-hint").textContent=web?"화면을 눌러 조작하세요. 로그인 정보는 별도로 열린 브라우저 창에 입력하세요.":"선택한 Mac 앱 창에서 직접 조작하세요.";
    $("desk-frame").classList.toggle("can-input",web && human);
  }
  function paintMarker(state) {
    const svg=$("desk-marker"),a=state?.lastAction;
    const show=a && Number.isFinite(a.x) && Number.isFinite(a.y) && state.width>0 && state.height>0;
    svg.hidden=!show;svg.toggleAttribute("hidden",!show);
    if(show) {svg.setAttribute("viewBox","0 0 "+state.width+" "+state.height);svg.firstElementChild.setAttribute("transform","translate("+a.x+" "+a.y+")");}
  }
  function restartLive(clear) {
    ++serial;clearTimeout(refreshTimer);
    if(clear) {
      viewState=null;acting=false;
      $("desk-target").textContent=reference?.kind==="mac"?"Mac 창":"작업실 브라우저";
      $("desk-owner").textContent="";$("desk-pixels").replaceChildren();paintMarker(null);
      $("desk-owner-btn").disabled=true;$("desk-stop").disabled=false;$("desk-human").hidden=true;
      notice("desk-live-note",reference?"화면에 연결하는 중…":"");
    }
    if(reference && tab==="live" && !document.hidden) void poll(serial,reference);
  }
  function frameImage(url) {
    return new Promise((resolve,reject)=>{
      const img=new Image();img.alt="현재 작업 화면";img.draggable=false;
      const timeout=setTimeout(()=>{img.onload=null;img.onerror=null;reject(Error("화면을 받는 데 시간이 걸리고 있습니다."));},10000);
      img.onload=()=>{clearTimeout(timeout);resolve(img);};
      img.onerror=()=>{clearTimeout(timeout);reject(Error("화면을 불러오지 못했습니다."));};
      img.src=url+"?frame="+Date.now();
    });
  }
  async function poll(version,ref) {
    const current=()=>version===serial && tab==="live" && refKey(ref)===refKey(reference) && !document.hidden;
    if(!current()) return;
    let delay=850;
    try {
      const raw=await api(endpoint(ref,ref.kind==="mac"?"status":""));
      if(!current()) return;
      const state=ref.kind==="mac" ? raw.session : raw;
      if(!state || state.id!==ref.id || controlMode(state)==="closed") throw Object.assign(Error("이 작업 화면은 종료되었습니다."),{status:410});
      paintSession(state,ref);
      const url=ref.kind==="mac" ? "/api/mac/frame/"+encodeURIComponent(ref.id) : endpoint(ref,"frame");
      const img=await frameImage(url);
      if(!current()) return;
      $("desk-pixels").replaceChildren(img);paintMarker(state);notice("desk-live-note");
    } catch(error) {
      if(!current()) return;
      if([400,404,410].includes(error.status)) {
        detach(ref);notice("task-status","작업 화면 연결이 종료됐습니다. 커넥트에서 다시 열 수 있어요.");return;
      }
      $("desk-pixels").replaceChildren();paintMarker(null);notice("desk-live-note",error.message,true);delay=2400;
    }
    if(current()) refreshTimer=setTimeout(()=>poll(version,ref),delay);
  }
  document.addEventListener("visibilitychange",()=>restartLive(false));
  async function operate(op,payload={}) {
    const ref=reference;
    if(!ref || acting) return;
    if(op==="human" && (!viewState || controlMode(viewState)!=="human" || ref.kind!=="browser")) return;
    acting=true;clearTimeout(refreshTimer);++serial;
    $("desk-owner-btn").disabled=true;$("desk-stop").disabled=true;
    try {
      const state=await api(endpoint(ref,op),"POST",ref.kind==="mac"?{id:ref.id,...payload}:payload);
      if(refKey(ref)!==refKey(reference)) return;
      if(op==="stop") {detach(ref);notice("task-status","작업 화면 연결을 종료했습니다.");return;}
      if(state?.id===ref.id || state?.session?.id===ref.id) paintSession(state.session || state,ref);
      notice("desk-live-note");
    } catch(error) {if(refKey(ref)===refKey(reference)) notice("desk-live-note",error.message,true);}
    finally {
      if(refKey(ref)===refKey(reference)) {
        acting=false;if(viewState) paintSession(viewState,ref);$("desk-stop").disabled=false;
        if(reference && tab==="live") refreshTimer=setTimeout(()=>poll(serial,ref),500);
      }
    }
  }
  $("desk-owner-btn").addEventListener("click",()=>operate(controlMode(viewState || {})==="human"?"release":"take"));
  async function copyConfiguration(where) {
    const ref=reference;
    if(!ref) return;
    try {
      const result=await api("/api/surfaces/"+ref.kind+"/"+encodeURIComponent(ref.id)+"/mcp-config");
      if(refKey(ref)!==refKey(reference)) return;
      await navigator.clipboard.writeText(JSON.stringify(result,null,2));
      notice(where,"이 세션의 MCP 설정을 복사했습니다.");
    } catch(e) {notice(where,e.message || "설정을 복사하지 못했습니다.",true);}
  }
  $("desk-mcp").addEventListener("click",()=>copyConfiguration("task-status"));
  for(const b of document.querySelectorAll("[data-desk-mcp]")) b.addEventListener("click",()=>copyConfiguration(b.dataset.deskMcp==="mac"?"mac-connect-note":"browser-connect-note"));
  $("desk-stop").addEventListener("click",()=>operate("stop"));
  $("desk-frame").addEventListener("click",event=>{
    const img=$("desk-pixels").firstElementChild;
    if(!img || !viewState?.width || !viewState?.height) return;
    const r=img.getBoundingClientRect();
    if(event.clientX<r.left || event.clientX>=r.right || event.clientY<r.top || event.clientY>=r.bottom) return;
    const x=Math.min(viewState.width-1,Math.floor((event.clientX-r.left)/r.width*viewState.width));
    const y=Math.min(viewState.height-1,Math.floor((event.clientY-r.top)/r.height*viewState.height));
    void operate("human",{action:"click",x,y});
  });
  $("desk-frame").addEventListener("keydown",event=>{
    if(reference?.kind!=="browser" || controlMode(viewState || {})!=="human" || event.ctrlKey || event.metaKey || event.altKey) return;
    const allowed=["Enter","Backspace","Escape","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End","PageUp","PageDown"];
    // Native Tab stays available to exit the preview using a keyboard.
    if(allowed.includes(event.key)) {event.preventDefault();void operate("human",{action:"key",key:event.key});}
  });
  $("desk-web-input").addEventListener("submit",event=>{
    event.preventDefault();const input=$("desk-typing");
    if(input.value && !acting) {const text=input.value;input.value="";void operate("human",{action:"text",text});}
  });
  for(const btn of document.querySelectorAll("[data-desk-scroll]")) btn.addEventListener("click",()=>operate("human",{action:"scroll",direction:btn.dataset.deskScroll}));
  function setBusy(value) {
    connecting=value;
    $("browser-connect").disabled=value || !browserAvailable;
    $("mac-list").disabled=value || !macInfo?.available;
    $("mac-connect-form").querySelector("button").disabled=value || !$("mac-window").value;
  }
  let connectorVersion=0;
  async function loadConnectors() {
    const v=++connectorVersion;
    const [browser,mac]=await Promise.allSettled([api("/api/surfaces/browser"),api("/api/mac/status")]);
    if(v!==connectorVersion) return;
    const b=browser.value || {},m=mac.value || {};
    macInfo=m;browserAvailable=Boolean(b.available);
    $("browser-connector-badge").textContent=b.available?"사용 가능":"확인 필요";
    $("browser-connect").disabled=connecting || !b.available;
    notice("browser-connect-note",b.available?"":b.reason || browser.reason?.message || "지원하는 브라우저 설치를 확인하세요.",!b.available);
    $("mac-connector-badge").textContent=m.available?"사용 가능":m.supported?"권한 확인":m.supported===false?"macOS 14 이상":"확인 필요";
    $("mac-permissions").hidden=!m.supported || !!m.available;
    for(const btn of document.querySelectorAll("[data-mac-permission]")) btn.hidden=!!m[btn.dataset.macPermission];
    $("mac-list").disabled=connecting || !m.available;
    $("mac-list").hidden=m.supported===false;
    notice("mac-connect-note",m.available?"":m.reason || mac.reason?.message || "Mac에서 사용할 수 있습니다.");
  }
  $("desk-connector-refresh").addEventListener("click",loadConnectors);
  for(const btn of document.querySelectorAll("[data-mac-permission]")) btn.addEventListener("click",async()=>{
    btn.disabled=true;
    try { await api("/api/mac/permissions","POST",{permission:btn.dataset.macPermission});await loadConnectors();notice("mac-connect-note","시스템 설정에서 권한을 허용한 후 상태를 다시 확인하세요."); }
    catch(e) {notice("mac-connect-note",e.message,true);}
    finally {btn.disabled=false;}
  });
  $("mac-list").addEventListener("click",async()=>{
    if(connecting) return;
    setBusy(true);
    try {
      const r=await api("/api/mac/windows","POST",{});
      const select=$("mac-window");select.replaceChildren();
      const placeholder=node("option","창을 선택하세요");placeholder.value="";select.append(placeholder);
      for(const w of r.windows || []) {
        const opt=node("option",[w.app,w.title].filter(Boolean).join(" · "));opt.value=String(w.id);select.append(opt);
      }
      $("mac-connect-form").hidden=!r.windows?.length;
      notice("mac-connect-note",r.windows?.length?"":"선택할 수 있는 앱 창이 없습니다.");
      if(r.windows?.length) select.focus();
    } catch(e) {notice("mac-connect-note",e.message,true);}
    finally {setBusy(false);}
  });
  $("mac-window").addEventListener("change",()=>setBusy(false));
  async function connect(kind) {
    const msg=kind==="browser"?"browser-connect-note":"mac-connect-note", key=ownerKey;
    if(connecting) return;
    if(reference) {notice(msg,"현재 연결된 작업 화면을 먼저 종료하세요.",true);return;}
    if(status.running) {notice(msg,"진행 중인 일이 끝나면 새 화면을 연결할 수 있어요.",true);return;}
    setBusy(true);
    notice(msg,kind==="browser"?"전용 브라우저를 여는 중…":"선택한 창을 연결하는 중…");
    try {
      const web=kind==="browser";
      const url=$("browser-start-url").value.trim(), selected=$("mac-window").value;
      const state=await api(web?"/api/surfaces/browser/start":"/api/mac/connect","POST",web?(url?{url}:{}):{windowId:selected});
      const id=web?state.id:state.session?.id;
      if(!id) throw Error("연결된 화면을 찾을 수 없습니다.");
      const ref={kind,id};
      if(key!==ownerKey) {await api(endpoint(ref,"stop"),"POST",web?{}:{id});return;}
      attach(ref);notice(msg);$("connectors").close();
      $("surface-desk").scrollIntoView({block:"nearest"});$("desk-tab-live").focus({preventScroll:true});
    } catch(e){notice(msg,e.message,true);}
    finally {setBusy(false);}
  }
  $("browser-connect-form").addEventListener("submit",e=>{e.preventDefault();void connect("browser");});
  $("mac-connect-form").addEventListener("submit",e=>{e.preventDefault();void connect("mac");});
  return {context,openFile,fromRun,complete,loadConnectors,attachment:()=>reference,verifiedAttachment:()=>validateReference(reference,true)};
})();

(() => {
  const dialog = document.getElementById("connectors");
  const search = document.getElementById("connector-search");
  const clear = document.getElementById("connector-clear");
  const status = document.getElementById("connector-matches");
  const groups = Array.from(dialog.querySelectorAll("[data-connector-group]"), group => ({
    group,
    services: Array.from(group.querySelectorAll("[data-connector-terms]"), card => {
      const copy = card.querySelector(".service-copy");
      return {card, terms: normalize([copy.querySelector("strong").textContent, copy.querySelector("small").textContent, card.dataset.connectorTerms].join(" "))};
    })
  }));

  function normalize(value) {
    return value.normalize("NFKC").trim().toLowerCase();
  }

  function filter() {
    const words = normalize(search.value).split(/\s+/).filter(Boolean);
    let matches = 0;
    for (const {group, services} of groups) {
      let visible = 0;
      for (const {card, terms} of services) {
        card.hidden = !words.every(word => terms.includes(word));
        if (!card.hidden) visible++;
      }
      group.hidden = visible === 0;
      matches += visible;
    }
    clear.hidden = !search.value;
    status.textContent = words.length ? (matches ? `검색 결과 ${matches}개` : "일치하는 서비스가 없습니다.") : "";
  }

  search.addEventListener("input", filter);
  clear.addEventListener("click", () => {
    search.value = "";
    filter();
    search.focus();
  });
  dialog.addEventListener("close", () => {
    search.value = "";
    filter();
  });
})();
