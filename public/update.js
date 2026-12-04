"use strict";

window.createDesktopUpdates=function({api}) {
  const byId=id=>document.getElementById(id);
  const notice=byId("update-notice"),status=byId("update-status"),check=byId("update-check");
  const menu=byId("menu-toggle"),menuLabel=menu.getAttribute("aria-label");
  const interval=60*60*1000, storageKey="workspace.dismissed-release.v1";
  const releaseRoot="/contenjoo/personal-ai-workspace/releases/";
  const installers=new Set(["Workspace-Windows-x64-Setup.exe","Workspace-macOS-arm64.dmg","Workspace-macOS-x64.dmg"]);
  const dateFormat=new Intl.DateTimeFormat("ko-KR",{dateStyle:"medium",timeStyle:"short"});
  let dismissed="",current=null,pending=false,checkedAt=0,timer;
  try {dismissed=localStorage.getItem(storageKey) || "";} catch { /* Keep the choice for this window. */ }

  function versionLabel(value,stable=false) {
    if (typeof value!=="string" || value.length>120) return "";
    const parsed=/^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(value);
    return parsed && !(stable && parsed[2]) ? value.replace(/^v/,"") : "";
  }
  function releaseLink(raw,version,isInstaller) {
    if (!version || typeof raw!=="string") return null;
    let url;
    try {url=new URL(raw);} catch {return null;}
    if (url.origin!=="https://github.com" || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(releaseRoot)) return null;
    const parts=url.pathname.slice(releaseRoot.length).split("/");
    const tag=name=>{
      try {return versionLabel(decodeURIComponent(name),true)===version;} catch {return false;}
    };
    const valid=isInstaller
      ? parts.length===3 && ((parts[0]==="download" && tag(parts[1])) || (parts[0]==="latest" && parts[1]==="download")) && installers.has(parts[2])
      : (parts.length===2 && parts[0]==="tag" && tag(parts[1])) || (parts.length===1 && parts[0]==="latest");
    if (!valid) return null;
    const anchor=document.createElement("a");
    anchor.href=url.href;anchor.target="_blank";anchor.rel="noopener noreferrer";anchor.referrerPolicy="no-referrer";
    anchor.textContent=isInstaller?"설치 파일 다운로드":"출시 정보";
    if(isInstaller) anchor.className="update-install";
    return anchor;
  }
  function render() {
    const data=current || {},version=versionLabel(data.latestVersion,true);
    const available=data.state==="available" && Boolean(version);
    const download=available && releaseLink(data.downloadUrl,version,true);
    const notes=available && releaseLink(data.releaseUrl,version,false);
    const links=[download,notes].filter(Boolean);
    const show=available && Boolean(links.length) && dismissed!==version;
    notice.hidden=!show;
    menu.classList.toggle("has-update",show);
    menu.setAttribute("aria-label",show?menuLabel+" · 업데이트 있음":menuLabel);
    const currentVersion=versionLabel(data.currentVersion);
    byId("update-current").textContent=currentVersion?"현재 버전 "+currentVersion:"";
    byId("update-settings-links").replaceChildren(...links);
    byId("update-notice-links").replaceChildren(...(show?links.map(a=>a.cloneNode(true)):[]));
    byId("update-notice-version").textContent=show?(data.stale?"마지막 확인 버전 ":"새 버전 ")+version:"";
    check.hidden=data.state==="unsupported";
    check.disabled=pending;
    let message="";
    if (data.state==="unsupported") message="설치판에서 업데이트를 확인할 수 있습니다.";
    else if (available) message=(data.stale?"마지막으로 확인된 새 버전은 ":"새 버전은 ")+version+"입니다.";
    else if (data.state==="current") message=data.stale?"마지막 확인 당시 설치할 새 버전이 없었습니다.":"설치할 새 버전이 없습니다.";
    else if (current) message="업데이트 정보를 불러오지 못했습니다. 잠시 후 다시 확인해 주세요.";
    if (data.stale) {
      const time=Date.parse(data.checkedAt);
      message+=" "+(Number.isFinite(time)?"마지막 확인 "+dateFormat.format(time)+". ":"")+"지금은 새로 확인할 수 없습니다.";
    }
    status.textContent=pending?"업데이트를 확인하는 중…":message;
  }
  function next() {
    clearTimeout(timer);
    if (document.hidden || pending || current?.state==="unsupported") return;
    const elapsed=Date.now()-checkedAt;
    if (!checkedAt || elapsed<0 || elapsed>=interval) {void read(false);return;}
    timer=setTimeout(next,interval-elapsed);
  }
  async function read(manual) {
    if (pending) return;
    pending=true;clearTimeout(timer);render();
    try {
      const data=manual?await api("/api/desktop/updates/check","POST",{}):await api("/api/desktop/updates");
      if (!["available","current","unsupported","unavailable"].includes(data?.state)) throw new Error("invalid response");
      current=data;
    } catch {
      current=["current","available"].includes(current?.state)?{...current,stale:true}:{state:"unavailable",currentVersion:current?.currentVersion};
    } finally {
      checkedAt=Date.now();pending=false;render();next();
    }
  }
  byId("update-dismiss").addEventListener("click",()=>{
    dismissed=versionLabel(current?.latestVersion,true);
    try {localStorage.setItem(storageKey,dismissed);} catch { /* The in-memory choice still applies. */ }
    render();
    const settings=byId("side-menu").querySelector('[data-open="settings"]');
    if (settings?.getClientRects().length) settings.focus({preventScroll:true});
  });
  check.addEventListener("click",()=>void read(true));
  window.addEventListener("storage",event=>{if(event.key===storageKey){dismissed=event.newValue || "";render();}});
  for (const event of ["focus","pageshow"]) window.addEventListener(event,next);
  document.addEventListener("visibilitychange",next);
  return {start:next};
};
