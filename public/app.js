"use strict";

const byId = (id) => document.getElementById(id);
const taskForm = byId("task-form");
const requestBox = byId("request");
const providerSelect = byId("provider");
const preferencesBox = byId("preferences");
const memoryForm = byId("memory-form");
const submitButton = byId("submit-task");
const refreshButton = byId("refresh");
const saveButton = byId("save-memory");
const status = { ready: false, loading: false, running: false, saving: false, auth: false };
const changingReminders = new Set();
const upcomingNotifications = new Set();
const examples = {
  document: "처음 AI를 쓰는 분을 위한 60분 강의안을 만들어 줘. 시간표, 실습, 마무리 질문을 넣고 워드 문서로 만들어 줘.",
  video: "‘오늘의 시작’이라는 제목이 서서히 나타나는 5초 세로 영상을 MP4로 만들어 줘.",
  code: "브라우저에서 바로 열 수 있는 5분 타이머를 HTML 파일로 만들어 줘. 시작, 일시정지, 초기화 버튼이 필요해.",
};
const dateFormat = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short" });
const storageKey = "personal-agent.chat.v1";
let saved;
try { saved = JSON.parse(sessionStorage.getItem(storageKey) || "{}") || {}; } catch { saved = {}; }
function taskFromAddress() {
  return /^#task\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.exec(location.hash)?.[1]?.toLowerCase() || null;
}
function setTaskAddress(id) {
  const url = new URL(location.href);
  url.hash = id ? "task/" + id : "";
  history.replaceState(null, "", url);
}
let activeId = taskFromAddress() || saved.activeId || null;
let drafts = saved.drafts || {};
let providers = [];
const modelStorageKey = "personal-agent.models.v1";
const primaryModel = byId("primary-model");
let modelChoices, autoTeam;
try {
  const stored = JSON.parse(localStorage.getItem(modelStorageKey) || "null");
  modelChoices = Array.isArray(stored) ? stored : stored?.choices;
  if (typeof stored?.automatic === "boolean") autoTeam = stored.automatic;
  else if (Array.isArray(stored)) autoTeam = false;
} catch { modelChoices = null; }
if (autoTeam === undefined) autoTeam = typeof saved.automaticTeam === "boolean" ? saved.automaticTeam : true;
if (!Array.isArray(modelChoices)) modelChoices = Array.isArray(saved.models) ? saved.models : [{provider:saved.provider || "", model:""}];
let tasks = [];
let savedPreferences = "";
let reminders = new Map();
let attachments = [];
let requestToken = null;
let running = null;
let uploading = 0;
let registeringJob = false;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, className) {
  const node = el("button", text, className);
  node.type = "button";
  return node;
}
function feedback(id, message = "", error = false) {
  const node = byId(id);
  if (!node) return;
  node.textContent = message;
  node.classList.toggle("error", error);
}
async function refreshDesktopTools() {
  const button=byId("desktop-tools-refresh"), list=byId("desktop-tools-list");
  if(button.disabled) return;
  button.disabled=true;
  feedback("desktop-tools-status","도구를 확인하고 있어요.");
  try {
    const {groups}=await api("/api/desktop/tools");
    const rows=groups.map(group=>{
      const row=el("li",group.name+" · "+group.tool+" · "+(group.available?"사용 가능":"설치 확인"));
      if(!group.available) {
        if(group.detail) row.append(" — "+group.detail);
        const link=el("a","설치 안내");
        link.href=group.url; link.target="_blank"; link.rel="noopener noreferrer";
        row.append(" ",link);
      }
      return row;
    });
    list.replaceChildren(...rows); feedback("desktop-tools-status","");
  } catch(error) {feedback("desktop-tools-status",error.message,true);}
  finally {button.disabled=false;}
}
byId("desktop-tool-setup").addEventListener("toggle",event=>{if(event.target.open) void refreshDesktopTools();});
byId("desktop-tools-refresh").addEventListener("click",refreshDesktopTools);
async function responseData(response) {
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error("서버 응답을 읽지 못했습니다. 연결 상태를 확인해 주세요."); }
  if (!response.ok) throw Object.assign(new Error(payload?.error || "요청을 마치지 못했습니다."), {status:response.status});
  return payload;
}
async function api(path, method = "GET", data) {
  const options = { method, cache: "no-store" };
  if (data !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  let response;
  try { response = await fetch(path, options); }
  catch { throw new Error("로컬 서버에 연결할 수 없습니다. 실행 상태를 확인해 주세요."); }
  return responseData(response);
}

const usagePanel = window.createUsagePanel?.({api, feedback, el});
const desktopUpdates=window.createDesktopUpdates?.({api});
const canvaPanel = window.createCanvaPanel?.({api, feedback, saveDraft, locked:() => status.running || uploading > 0});

const entrusted = window.createEntrustedPanel({
  api,el,button,feedback,saveDraft,updateControls,memberName:workAgentName,
  startJob:()=>switchTask(null),
  async openJob(job) {
    if(status.running || registeringJob || uploading) throw new Error("현재 입력 작업이 끝난 뒤 대화를 열어 주세요.");
    const target=job.taskId || job.anchorTaskId;
    if(!tasks.some(task=>task.id===target)) await loadDeliveredTasks();
    if(!tasks.some(task=>task.id===target)) throw new Error("대화 결과를 불러오지 못했습니다. 다시 시도해 주세요.");
    switchTask(target,true);
  },
  async onChange(jobs) {
    if (!status.ready) return;
    const membership=jobs.map(job=>job.anchorTaskId).sort().join("|");
    const changed=membership!==knownJobAnchors;
    knownJobAnchors=membership;
    if (jobs.some(job=>[job.taskId,job.anchorTaskId].some(id=>id && !tasks.some(t=>t.id===id)))) {
      await loadDeliveredTasks();
      renderTasks();
    } else if (changed) {
      renderTasks();
    } else {
      entrusted.inline(displayedAnchors);
    }
  },
});
const displayedAnchors=new Set();
let knownJobAnchors="";
async function loadDeliveredTasks() {
  const {tasks:latest}=await api("/api/state");
  if (!Array.isArray(latest)) throw new Error("대화 결과를 불러오지 못했습니다.");
  const merged=new Map(tasks.map(task=>[task.id,task]));
  for(const task of latest) if(!merged.has(task.id)) merged.set(task.id,task);
  tasks=[...merged.values()].sort(newestHistoryFirst);
}

const localHistory=window.createLocalHistoryPanel({
  api,el,button,feedback,toDate,
  renderMarkdown:text=>workspaceMarkdown.render(text),
  locked:()=>status.running || registeringJob || uploading>0,
  async openTask(id,stillSelected) {
    await loadDeliveredTasks();
    if (!stillSelected()) return;
    if (status.running || registeringJob || uploading) throw new Error("현재 입력 작업이 끝난 뒤 대화를 열어 주세요.");
    if (!tasks.some(task=>task.id===id)) throw new Error("가져온 대화를 찾지 못했습니다. 다시 열어 주세요.");
    byId("local-history").close();
    switchTask(id,true);
  },
});
function historyDate(task) {return task.localHistory?.updatedAt || task.createdAt;}
function newestHistoryFirst(a,b) {return new Date(historyDate(b))-new Date(historyDate(a));}

const skillInstallForm = byId("skill-install-form");
let skillsReadVersion = 0;
let installingSkill = false;

function validSkillRepository(value) {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}$/i.test(value) &&
    ![".", ".."].includes(value.split("/")[1]);
}
function validSkillName(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);
}

function renderSkills(skills) {
  const list = byId("skills-list");
  if (!Array.isArray(skills)) throw new Error("스킬 목록을 읽을 수 없습니다.");
  list.replaceChildren();
  for (const skill of skills) {
    const item = el("li");
    item.append(el("strong", skill.label || skill.name), el("p", skill.description));
    list.append(item);
  }
  list.removeAttribute("aria-busy");
  byId("skills-retry").hidden = true;
  feedback("skills-status", skills.length ? "" : "아직 설치된 스킬이 없습니다.");
}

async function loadSkills() {
  if (installingSkill) return;
  const version = ++skillsReadVersion;
  const list = byId("skills-list");
  list.setAttribute("aria-busy", "true");
  byId("skills-retry").hidden = true;
  feedback("skills-status", "스킬을 불러오는 중…");
  try {
    const result = await api("/api/skills");
    if (version === skillsReadVersion) renderSkills(result.skills);
  } catch (error) {
    if (version !== skillsReadVersion) return;
    list.removeAttribute("aria-busy");
    list.replaceChildren();
    feedback("skills-status", error.message, true);
    byId("skills-retry").hidden = false;
  }
}
byId("skills-retry").addEventListener("click", loadSkills);

skillInstallForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (installingSkill) return;
  const repositoryInput = byId("skill-repository");
  const skillInput = byId("skill-name");
  const repository = repositoryInput.value.trim();
  const skill = skillInput.value.trim();
  if (!validSkillRepository(repository)) {
    feedback("skill-install-status", "GitHub 저장소를 소유자/저장소 형식으로 입력하세요.", true);
    repositoryInput.focus();
    return;
  }
  if (!validSkillName(skill)) {
    feedback("skill-install-status", "스킬 이름은 영문 소문자나 숫자로 시작하며 마침표, 밑줄, 하이픈도 쓸 수 있습니다.", true);
    skillInput.focus();
    return;
  }
  installingSkill = true;
  for (const control of skillInstallForm.elements) control.disabled = true;
  feedback("skill-install-status", "스킬을 설치하는 중…");
  try {
    const result = await api("/api/skills/install", "POST", { repository, skill });
    ++skillsReadVersion;
    renderSkills(result.skills);
    const installed = result.skills.find(entry => entry.id === result.installed || entry.name === result.installed);
    feedback("skill-install-status", (installed?.label || installed?.name || skill) + " 설치를 마쳤습니다.");
    skillInstallForm.reset();
  } catch (error) {
    feedback("skill-install-status", error.message, true);
  } finally {
    installingSkill = false;
    for (const control of skillInstallForm.elements) control.disabled = false;
  }
});

const googlePanel = byId("connectors");
const googleForm = byId("google-config-form");
const googleSetup = byId("google-setup");
const googleServices = ["drive", "calendar"];
const googleExample = {drive: "드라이브에서 제안서 찾아줘", calendar: "이번 주 내 캘린더 일정 알려줘"};
const googleEndpoint = "/api/connectors/google";
const pluginEndpoint = "/api/connectors/plugins";
let googleState = null;
let googleBusy = false;
let setupService = null;
let waitingLogin = null;
let loginCheckTimer;

let creativeInfo = null;
let creativeLoad;
function showCreative(info) {
  creativeInfo = info;
  const installed = info?.easycut?.installed === true;
  const badge = byId("easycut-badge");
  badge.textContent = !info ? "확인 필요" : installed ? "설치됨" : "미설치";
  badge.classList.toggle("connected",installed);
  byId("easycut-description").textContent = !info ? "작업실에서 설치 상태를 확인하지 못했습니다." :
    installed ? "영상 결과에서 EasyCut을 열어 편집을 이어가세요." : "MP4를 내려받아 EasyCut의 미디어 가져오기로 여세요.";
  googlePanel.querySelector('[data-creative-prompt="easycut"]').hidden = !installed;
  for (const launch of document.querySelectorAll("[data-easycut-open]")) launch.hidden = !installed;
  for (const id of ["jooshow","easycut"]) {
    const server = info?.[id]?.config?.mcpServers?.[id];
    const panel = byId("plugin-" + id + "-config");
    panel.hidden = !server;
    if (panel.hidden) panel.open = false;
    byId("plugin-" + id + "-json").textContent = server ? JSON.stringify({mcpServers:{[id]:server}},null,2) : "";
  }
}
function loadCreative() {
  if (!creativeLoad) {
    byId("creative-refresh").disabled = true;
    creativeLoad = api("/api/connectors/creative").then(showCreative,()=>showCreative(null)).finally(()=>{
      creativeLoad = null;
      byId("creative-refresh").disabled = false;
    });
  }
  return creativeLoad;
}
byId("creative-refresh").addEventListener("click",loadCreative);
byId("jooshow-check").addEventListener("click",async event => {
  const check = event.currentTarget;
  check.disabled = true;
  feedback("jooshow-feedback","공개 MCP 연결을 확인하고 있어요.");
  try {
    const result = await api("/api/connectors/jooshow/check","POST",{});
    if (!result.connected) throw Error("공개 MCP에 연결하지 못했습니다.");
    byId("jooshow-badge").textContent = "연결됨";
    byId("jooshow-badge").classList.add("connected");
    feedback("jooshow-feedback","가이드 검색과 단계 조회를 사용할 수 있습니다.");
  } catch (error) {
    byId("jooshow-badge").textContent = "확인 필요";
    byId("jooshow-badge").classList.remove("connected");
    feedback("jooshow-feedback",error.message,true);
  } finally { check.disabled = false; }
});

function setGoogleControls() {
  const locked = googleBusy || status.running || uploading > 0;
  for (const node of document.querySelectorAll(".plugin-action, #google-retry, #google-open-admin, #google-admin-retry, #google-config-form input, #google-config-form button, [data-google-prompt]")) {
    node.disabled = locked;
  }
}

function showGoogleState(result) {
  googleState = result;
  for (const service of googleServices) {
    const connected = result?.[service] === true;
    const name = byId("plugin-" + service + "-title").textContent;
    const badge = byId("google-" + service + "-badge");
    badge.classList.toggle("connected", connected);
    badge.textContent = !result ? "확인 필요" : connected ? "연결됨" : "미연결";
    googlePanel.querySelector('[data-google-prompt="' + service + '"]').hidden = !connected;
    const action = googlePanel.querySelector('[data-plugin-action="' + service + '"]');
    action.hidden = !result;
    action.dataset.intent = connected ? "disconnect" : "start";
    action.textContent = connected ? "이 기기에서 연결 해제" : waitingLogin?.service === service ? "계정 선택 다시 열기" : "Google 계정으로 연결";
    action.setAttribute("aria-label", name + " " + action.textContent);
  }
  byId("google-retry").hidden = Boolean(result);
  if (result?.configured || !result) byId("google-open-admin").hidden = true;
  const managed = result?.configured && result.configSource !== "local";
  byId("google-admin-edit").hidden = !result || managed || result.connected;
  byId("google-admin-retry").hidden = Boolean(result);
  byId("google-admin-state").textContent = !result ? "Google 연결 설정을 확인할 수 없습니다." :
    managed ? "이 작업실에는 Google 로그인이 설정되어 있습니다." :
    result.connected ? "Google 계정이 연결되어 있습니다. 앱 등록 정보를 바꾸려면 커넥트에서 연결을 먼저 해제하세요." :
    result.configured ? "데스크톱 앱이 등록되어 있습니다. 등록 정보를 변경할 수 있습니다." :
    "운영자가 Google 데스크톱 앱을 한 번 등록하면 사용자는 커넥트에서 자기 계정을 선택할 수 있습니다.";
  setGoogleControls();
}

function showPluginConfigs(plugins) {
  for (const service of googleServices) {
    const plugin = plugins?.find(item => item.id === service);
    const panel = byId("plugin-" + service + "-config");
    const config = byId("plugin-" + service + "-json");
    const definition = Object.entries(plugin?.config?.mcpServers || {});
    const [name, server] = definition[0] || [];
    const valid = definition.length === 1 && typeof server?.command === "string" &&
      Array.isArray(server.args) && server.args.every(arg => typeof arg === "string");
    panel.hidden = !valid;
    if (!valid) panel.open = false;
    if (valid) {
      const entry = {command: server.command, args: server.args};
      if (typeof server.env?.GYEOT_HOME === "string") entry.env = {GYEOT_HOME: server.env.GYEOT_HOME};
      config.textContent = JSON.stringify({mcpServers: {[name]: entry}}, null, 2);
    } else config.textContent = "";
    byId("plugin-" + service + "-tool").textContent = plugin?.tool || "";
    feedback("plugin-" + service + "-copy-status");
  }
}

function googleCallbackNotice() {
  const here = new URL(location.href);
  const result = here.searchParams.get("google");
  if (!["connected", "cancelled", "failed"].includes(result)) return null;
  const reason = here.searchParams.get("reason");
  here.searchParams.delete("google");
  here.searchParams.delete("reason");
  history.replaceState(history.state, "", here);
  if (result === "cancelled") return {text: "Google 연결을 취소했습니다."};
  if (result === "failed") return {text: reason?.slice(0, 300) || "Google 연결에 실패했습니다. 다시 연결해 주세요.", error: true};
  return {success: true};
}

async function loadGoogleConnection(notice) {
  if (googleBusy) return;
  googleBusy = true;
  setGoogleControls();
  const admin = byId("settings").open;
  const feedbackId = admin ? "google-admin-status" : "google-status";
  feedback(feedbackId, admin ? "Google 로그인 설정을 확인하는 중…" : "플러그인 상태를 확인하는 중…");
  try {
    const [result, catalog] = await Promise.all([api(googleEndpoint), admin ? null : api(pluginEndpoint)]);
    if (!admin) {
      if (!Array.isArray(catalog?.plugins)) throw new Error("플러그인 목록을 읽지 못했습니다.");
      showPluginConfigs(catalog.plugins);
    }
    showGoogleState(result);
    const message = notice?.success && result.connected ? "플러그인을 연결했습니다." : notice?.text || "";
    feedback(feedbackId, message, notice?.error);
  } catch (error) {
    showGoogleState(null);
    if (!admin) showPluginConfigs([]);
    feedback(feedbackId, error.message, true);
  } finally {
    googleBusy = false;
    setGoogleControls();
  }
}

function clearLoginWait() {
  waitingLogin = null;
  clearTimeout(loginCheckTimer);
  byId("google-browser-fallback").hidden = true;
  byId("google-login-link").removeAttribute("href");
  byId("google-manual-link").value = "";
  byId("google-manual-link").hidden = true;
}

async function checkGoogleLogin() {
  const pending = waitingLogin;
  if (!pending || pending.checking || !googlePanel.open) return;
  clearTimeout(loginCheckTimer);
  if (Date.now() >= pending.expiresAt) {
    clearLoginWait();
    showGoogleState(googleState);
    feedback("google-status", "계정 선택 시간이 지났습니다. 다시 연결해 주세요.");
    return;
  }
  pending.checking = true;
  try {
    if (document.visibilityState === "visible") {
      const result = await api(googleEndpoint);
      if (waitingLogin !== pending) return;
      showGoogleState(result);
      if (result[pending.service]) {
        clearLoginWait();
        feedback("google-status", byId("plugin-" + pending.service + "-title").textContent + " 연결이 완료됐습니다.");
      }
    }
  } catch {
    // Transient server failures are retried while this consent flow remains current.
  } finally {
    pending.checking = false;
    if (waitingLogin === pending) loginCheckTimer = setTimeout(checkGoogleLogin, 4000);
  }
}

async function startGoogleLogin(service) {
  clearLoginWait();
  const result = await api(pluginEndpoint + "/" + service + "/start", "POST", {systemBrowser: true});
  const target = new URL(result.url);
  if (target.origin !== "https://accounts.google.com" || target.pathname !== "/o/oauth2/v2/auth" || target.username || target.password) {
    throw new Error("Google 로그인 주소를 확인할 수 없습니다.");
  }
  if (!googlePanel.open) return;
  saveDraft();
  if (result.opened === undefined) {
    window.location.assign(target.href);
    return;
  }
  waitingLogin = {service, expiresAt: Date.now() + 10 * 60_000, checking: false};
  showGoogleState(googleState);
  if (result.opened) {
    feedback("google-status", "기본 브라우저에서 Google 계정을 선택하세요. 연결되면 여기에 표시됩니다.");
  } else {
    byId("google-login-link").href = target.href;
    byId("google-browser-fallback").hidden = false;
    feedback("google-status", "기본 브라우저를 자동으로 열 수 없습니다.");
  }
  loginCheckTimer = setTimeout(checkGoogleLogin, 2000);
}

window.addEventListener("focus", checkGoogleLogin);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkGoogleLogin();
});
googlePanel.addEventListener("close", () => {
  if (!googlePanel.open) clearLoginWait();
});
byId("google-copy-login").addEventListener("click", async () => {
  const link = byId("google-login-link").getAttribute("href");
  if (!link || !waitingLogin) return;
  try {
    await navigator.clipboard.writeText(link);
    if (waitingLogin) feedback("google-status", "로그인 링크를 복사했습니다. 기본 브라우저 주소창에 붙여넣으세요.");
  } catch {
    if (!waitingLogin) return;
    const field = byId("google-manual-link");
    field.value = link;
    field.hidden = false;
    field.select();
    feedback("google-status", "선택한 로그인 주소를 복사해 기본 브라우저에서 여세요.");
  }
});

async function changeGoogleConnection(action, service) {
  if (googleBusy || status.running || uploading || !googleServices.includes(service)) return;
  if (action === "start" && !googleState?.configured) {
    byId("google-open-admin").dataset.service = service;
    feedback("google-status", "이 작업실에 Google 로그인을 사용하려면 운영자가 앱을 한 번 등록해야 합니다.");
    byId("google-open-admin").hidden = false;
    byId("google-open-admin").focus();
    return;
  }
  googleBusy = true;
  setGoogleControls();
  const name = byId("plugin-" + service + "-title").textContent;
  try {
    if (action === "start") {
      feedback("google-status", "Google 계정 선택 화면을 여는 중…");
      await startGoogleLogin(service);
    } else if (action === "disconnect") {
      feedback("google-status", "연결 해제 중…");
      showGoogleState(await api(pluginEndpoint + "/" + service + "/disconnect", "POST", {}));
      feedback("google-status", name + " 플러그인의 연결을 해제했습니다.");
    }
  } catch (error) {
    feedback("google-status", error.message, true);
  } finally {
    googleBusy = false;
    setGoogleControls();
  }
}

byId("google-open-admin").addEventListener("click", () => {
  googlePanel.close();
  openDialog("settings", byId("google-open-admin").dataset.service);
  googleSetup.open = true;
  googleSetup.querySelector("summary").focus();
});

googleForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (googleBusy || status.running || uploading || byId("google-admin-edit").hidden) return;
  googleBusy = true;
  setGoogleControls();
  const service = setupService;
  let feedbackId = "google-admin-status";
  feedback(feedbackId, "설정을 저장하는 중…");
  try {
    const result = await api(googleEndpoint + "/config", "POST", {
      clientId: byId("google-client-id").value.trim(),
      clientSecret: byId("google-client-secret").value.trim(),
    });
    googleForm.reset();
    showGoogleState(result);
    feedback(feedbackId, "Google 로그인 설정을 저장했습니다.");
    if (service && service === setupService && byId("settings").open) {
      byId("settings").close();
      openDialog("connectors");
      feedbackId = "google-status";
      feedback(feedbackId, "Google 계정 선택 화면을 여는 중…");
      await startGoogleLogin(service);
    }
  } catch (error) {
    feedback(feedbackId, error.message, true);
  } finally {
    googleBusy = false;
    setGoogleControls();
  }
});

byId("google-json").addEventListener("change", async (event) => {
  const field = event.currentTarget;
  const file = field.files?.[0];
  field.value = "";
  if (!file || googleBusy) return;
  try {
    if (file.size > 65536) throw new Error("설정 파일이 너무 큽니다. Google이 발급한 데스크톱 앱 JSON을 선택하세요.");
    const installed = JSON.parse(await file.text())?.installed;
    if (typeof installed?.client_id !== "string" || !installed.client_id || typeof installed?.client_secret !== "string" || !installed.client_secret) {
      throw new Error("데스크톱 앱용 클라이언트 ID와 보안 비밀번호를 포함한 JSON을 선택하세요.");
    }
    if (!byId("settings").open || !googleSetup.open || byId("google-admin-edit").hidden) return;
    byId("google-client-id").value = installed.client_id;
    byId("google-client-secret").value = installed.client_secret;
    feedback("google-admin-status", "설정 파일을 읽었습니다. 이 기기에 설정을 저장하세요.");
  } catch (error) {
    feedback("google-admin-status", error instanceof SyntaxError ? "JSON 파일 형식을 확인해 주세요." : error.message, true);
  }
});
for (const action of googlePanel.querySelectorAll("[data-plugin-action]")) {
  action.addEventListener("click", () => changeGoogleConnection(action.dataset.intent, action.dataset.pluginAction));
}
for (const copy of googlePanel.querySelectorAll("[data-plugin-copy]")) {
  copy.addEventListener("click", async () => {
    const service = copy.dataset.pluginCopy;
    const config = byId("plugin-" + service + "-json");
    const statusId = "plugin-" + service + "-copy-status";
    try {
      await navigator.clipboard.writeText(config.textContent);
      feedback(statusId, "MCP 설정을 복사했습니다.");
    } catch {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(config);
      selection?.removeAllRanges();
      selection?.addRange(range);
      config.focus({preventScroll: true});
      feedback(statusId, "선택한 설정을 직접 복사하세요.");
    }
  });
}
byId("google-retry").addEventListener("click", () => loadGoogleConnection());
googleSetup.addEventListener("toggle", () => {
  if (googleSetup.open && byId("settings").open) loadGoogleConnection();
});
byId("google-admin-retry").addEventListener("click", () => loadGoogleConnection());
byId("settings").addEventListener("close", () => {
  if (byId("settings").open) return;
  setupService = null;
  googleForm.reset();
  googleSetup.open = false;
  feedback("google-admin-status");
});
googlePanel.addEventListener("click", (event) => {
  const choice = event.target.closest("[data-google-prompt], [data-creative-prompt]");
  if (!choice || choice.disabled || (choice.dataset.googlePrompt && !googleState?.[choice.dataset.googlePrompt])) return;
  const example = choice.dataset.creativePrompt ? choice.firstChild.textContent.trim() : googleExample[choice.dataset.googlePrompt];
  requestBox.value = requestBox.value.trim() ? requestBox.value.trimEnd() + "\n" + example : example;
  googlePanel.close();
  requestBox.dispatchEvent(new Event("input"));
  requestBox.focus();
});

function persist() {
  try { sessionStorage.setItem(storageKey, JSON.stringify({ activeId, drafts, provider: providerSelect.value || saved.provider, models:modelChoices, automaticTeam:autoTeam })); }
  catch { /* The current page remains usable without session storage. */ }
}
function saveDraft() {
  if (status.running) return;
  const key = activeId || "new";
  const files = attachments.filter((item) => item.id).map(({ id, name, size, kind }) => ({ id, name, size, kind }));
  const background=entrusted.snapshot();
  if (requestBox.value || files.length || requestToken || background) drafts[key] = { text: requestBox.value, files, requestToken, background };
  else delete drafts[key];
  persist();
}
function readDraft() {
  const draft = drafts[activeId || "new"];
  requestBox.value = draft?.text || "";
  attachments = (draft?.files || []).map((item) => ({ ...item, localId: item.id }));
  requestToken = draft?.requestToken || null;
  entrusted.read(draft?.background);
  renderAttachments();
}
function formatSize(size) {
  if (!Number.isFinite(size)) return "";
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return Math.ceil(size / 1024) + " KB";
  return (size / (1024 * 1024)).toLocaleString("ko-KR", { maximumFractionDigits: 1 }) + " MB";
}
function fileIcon(name) {
  const extension = (name || "").split(".").pop().toUpperCase();
  return el("span", extension.length <= 5 && name.includes(".") ? extension : "FILE", "file-icon");
}
function updateControls() {
  const connected = providers.some((p) => p.available);
  const locked = status.loading || status.auth;
  const blocked = status.running || registeringJob || uploading > 0;
  providerSelect.hidden = status.ready && !connected;
  byId("connect-provider").hidden = !status.ready || connected;
  byId("manage-providers").hidden = status.ready && !connected;
  providerSelect.disabled = !status.ready || locked || blocked || !connected;
  byId("chat-models").hidden = !status.ready || !connected;
  byId("team-mode").textContent = autoTeam ? "자동" : "직접 구성";
  byId("intro-team-state").textContent = !status.ready ? "AI 연결을 확인하고 있어요." : connected ?
    "AI 팀 " + modelChoices.length + "명 · " + (autoTeam ? "자동 구성" : "직접 구성") : "첫 작업을 맡기려면 AI 구독을 연결하세요.";
  const teamAction = byId("intro-team-action");
  teamAction.hidden = !status.ready;
  teamAction.textContent = connected ? "팀 보기" : "구독 연결";
  for (const control of byId("chat-models").querySelectorAll("input,select,button")) control.disabled = providerSelect.disabled;
  submitButton.disabled = !status.ready || !providers.some((p) => p.available && p.id === providerSelect.value)
    || !requestBox.value.trim() || locked || blocked || entrusted.selecting || status.saving || attachments.some((item) => !item.id);
  entrusted.lock(blocked || locked);
  requestBox.readOnly = status.running || registeringJob;
  byId("attach").disabled = status.running || registeringJob;
  byId("new-chat").disabled = blocked;
  refreshButton.disabled = locked || blocked || status.saving || changingReminders.size > 0;
  refreshButton.textContent = status.loading ? "확인 중…" : "새로고침";
  preferencesBox.disabled = !status.ready || status.saving;
  saveButton.disabled = !status.ready || locked || blocked || status.saving || savedPreferences === preferencesBox.value;
  for (const b of document.querySelectorAll("[data-example], [data-task-id], [data-new]")) b.disabled = blocked;
  for (const b of document.querySelectorAll("[data-auth]")) b.disabled = locked || blocked || status.saving;
  setGoogleControls();
  canvaPanel?.updateControls();
  taskForm.setAttribute("aria-busy", String(status.running));
  document.querySelector(".provider-dot").classList.toggle("online", connected);
}

function availableModels() {
  return providers.filter(p => p.available).flatMap(p => {
    const models = p.models?.length ? p.models : [{id:"",label:"구독 기본 모델"}];
    return models.map(model => ({provider:p.id, model:model.id, label:model.label || model.id || "구독 기본 모델"}));
  });
}
function sameModel(a,b) { return a?.provider === b?.provider && a?.model === b?.model; }
function saveModels() {
  try { localStorage.setItem(modelStorageKey,JSON.stringify({choices:modelChoices,automatic:autoTeam})); } catch { /* Current tab keeps the selection. */ }
  persist();
}
function renderModelChoices() {
  const choices = availableModels();
  byId("auto-team").checked = autoTeam;
  const primary = choices.find(c => sameModel(c,modelChoices[0])) ||
    choices.find(c => c.provider === modelChoices[0]?.provider) || choices[0];
  primaryModel.replaceChildren();
  const comparisons = byId("comparison-models");
  comparisons.replaceChildren();
  if (!primary) return;
  providerSelect.value = primary.provider;
  const selected = [primary];
  const family = provider => provider === "chatgpt" ? "codex" : provider;
  if (autoTeam) {
    for (const choice of choices) {
      if (selected.length >= 3) break;
      if (!selected.some(c => family(c.provider) === family(choice.provider))) selected.push(choice);
    }
    if (selected.length === 1) selected.push(primary);
  } else {
    for (const previous of modelChoices.slice(1,3)) {
      const match = choices.find(c => sameModel(c,previous));
      if (match) selected.push(match);
    }
  }
  modelChoices = selected.map(({provider,model}) => ({provider,model}));
  for (const model of choices.filter(c => c.provider === primary.provider)) {
    primaryModel.append(new Option(model.label,model.model));
  }
  primaryModel.value = primary.model;
  modelChoices.slice(1).forEach((model, i) => {
    const role = "팀원 " + (i+2) + " 모델";
    const selectId = "team-model-" + (i + 2);
    const label = el("label",role,"model-role");
    label.htmlFor = selectId;
    const row = el("div",null,"model-choice");
    const select = el("select",null,"model-select");
    select.id = selectId;
    choices.forEach((c,index) => {
      const option = new Option(providerName(c.provider) + " · " + c.label,String(index));
      option.selected = sameModel(c,model);
      select.append(option);
    });
    select.addEventListener("change",() => {
      const choice = choices[Number(select.value)];
      autoTeam = false;
      modelChoices[i+1] = {provider:choice.provider,model:choice.model};
      renderModelChoices(); saveModels(); updateControls();
      comparisons.querySelectorAll("select")[i]?.focus();
    });
    const remove = el("button","×","model-remove");
    remove.type = "button";
    remove.setAttribute("aria-label",role + " 제외");
    remove.addEventListener("click",() => {
      autoTeam = false; modelChoices.splice(i+1,1); renderModelChoices(); saveModels(); updateControls();
      (comparisons.querySelectorAll("select")[i] || byId("add-model")).focus();
    });
    row.append(select,remove); comparisons.append(label,row);
  });
  byId("add-model").hidden = selected.length >= 3;
}
byId("auto-team").addEventListener("change",event => {
  autoTeam = event.currentTarget.checked;
  if (!autoTeam) modelChoices = modelChoices.slice(0,1);
  renderModelChoices(); saveModels(); updateControls();
});
byId("add-model").addEventListener("click",() => {
  const candidates = availableModels();
  const next = candidates.find(c => !modelChoices.some(current => current.provider === c.provider)) ||
    candidates.find(c => !modelChoices.some(current => sameModel(current,c))) || candidates[0];
  if (!next || modelChoices.length >= 3) return;
  autoTeam = false;
  modelChoices.push({provider:next.provider,model:next.model});
  renderModelChoices(); saveModels(); updateControls();
  byId("comparison-models").lastElementChild?.querySelector("select")?.focus();
});
function renderProviders() {
  const list = byId("provider-list");
  list.replaceChildren();
  providerSelect.replaceChildren();
  if (providers.length === 0) list.append(el("p", "설정된 AI가 없습니다.", "hint"));
  for (const provider of providers) {
    const row = el("div", null, "credential");
    const title = el("div", null, "credential-title");
    const connected = provider.connected ?? provider.available;
    const badge = provider.available ? "사용 가능" : connected ? "작업 권한 필요" : "미연결";
    title.append(el("strong", provider.label), el("span", badge, provider.available ? "badge connected" : "badge"));
    row.append(title);
    if (provider.detail) row.append(el("p", provider.detail));
    if (provider.id === "chatgpt") {
      const controls = el("div", null, "auth-actions");
      if (!provider.available) {
        const login = el("button", "ChatGPT로 계속하기", "secondary");
        login.type = "button";
        login.dataset.auth = "start";
        controls.append(login);
      }
      if (connected) {
        const disconnect = el("button", "연결 해제", "quiet");
        disconnect.type = "button";
        disconnect.dataset.auth = "disconnect";
        controls.append(disconnect);
      }
      const usage = el("a", "ChatGPT 사용량 관리");
      usage.href = "https://chatgpt.com/settings/usage";
      usage.target = "_blank";
      usage.rel = "noopener noreferrer";
      controls.append(usage);
      const note = el("p", null, "feedback");
      note.id = "auth-status";
      note.setAttribute("role", "status");
      row.append(controls, note);
    }
    if (provider.id==="gemini" && !provider.available) {
      const controls=el("div",null,"auth-actions");
      if (provider.installed) {
        const signIn=button("Google 계정 연결","secondary");
        signIn.dataset.auth="gemini-start";
        controls.append(signIn);
      } else {
        const guide=el("a","Antigravity CLI 설치 안내");
        guide.href="https://antigravity.google/docs/getting-started?tab=cli";
        guide.target="_blank";guide.rel="noopener noreferrer";
        controls.append(guide);
      }
      const note=el("p",null,"feedback");note.id="gemini-auth-status";
      note.setAttribute("role","status");
      row.append(controls,note);
    }
    if (provider.loginCommand && !provider.available) row.append(el("code", provider.loginCommand));
    list.append(row);
    if (provider.available) {
      const option = el("option", provider.label);
      option.value = provider.id;
      providerSelect.append(option);
    }
  }
  if (!providerSelect.options.length) {
    const option = el("option", "구독 연결 필요");
    option.value = "";
    providerSelect.append(option);
  }
  renderModelChoices();
}

function renderAttachments() {
  const list = byId("file-list");
  list.replaceChildren();
  for (const item of attachments) {
    const row = el("div", null, "attachment");
    const about = el("div", null, "file-copy");
    about.append(el("strong", item.name), el("small", item.error || (item.id ? formatSize(item.size) : "첨부 중…")));
    row.append(fileIcon(item.name), about);
    if (item.error && item.file) {
      row.classList.add("failed");
      const retry = button("재시도", "file-action");
      retry.dataset.retryFile = item.localId;
      row.append(retry);
    }
    const remove = button("×", "file-action");
    remove.dataset.removeFile = item.localId;
    remove.disabled = status.running;
    remove.setAttribute("aria-label", item.name + " 첨부 해제");
    row.append(remove);
    list.append(row);
  }
}
async function upload(item) {
  item.error = "";
  uploading += 1;
  renderAttachments();
  updateControls();
  try {
    const response = await fetch("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(item.file.name) },
      body: item.file,
    });
    const result = await responseData(response);
    Object.assign(item, { id: result.id, name: result.name, kind: result.kind, size: result.size });
  } catch (error) {
    item.error = error instanceof TypeError ? "업로드 연결을 확인해 주세요." : error.message;
  } finally {
    uploading -= 1;
    saveDraft();
    renderAttachments();
    updateControls();
  }
}
byId("attach").addEventListener("click", () => byId("files").click());
byId("files").addEventListener("change", async (event) => {
  const selected = [...event.target.files];
  event.target.value = "";
  if (status.running) return;
  const additions = [];
  for (const file of selected) {
    const fingerprint = [file.name, file.size, file.lastModified].join("/");
    if (attachments.some((item) => item.fingerprint === fingerprint)) continue;
    const item = { file, name: file.name, size: file.size, fingerprint, localId: crypto.randomUUID() };
    additions.push(item);
    attachments.push(item);
  }
  for (const item of additions) {
    if (attachments.includes(item)) await upload(item);
  }
});
byId("file-list").addEventListener("click", (event) => {
  if (status.running) return;
  const retry = event.target.closest("[data-retry-file]");
  if (retry) {
    const item = attachments.find((f) => f.localId === retry.dataset.retryFile);
    if (item?.error) upload(item);
    return;
  }
  const remove = event.target.closest("[data-remove-file]");
  if (!remove) return;
  attachments = attachments.filter((item) => item.localId !== remove.dataset.removeFile);
  saveDraft();
  renderAttachments();
  updateControls();
});
function bubble(text, inputs) {
  const row = el("div", null, "user-msg");
  row.append(el("p", text));
  if (inputs?.length) row.append(el("small", inputs.map((f) => f.name).join(" · "), "input-names"));
  return row;
}
function toDate(date) {
  const when = new Date(date);
  return Number.isFinite(when.getTime()) ? dateFormat.format(when) : "";
}
function providerName(provider) {
  return provider === "native-mcp" ? "연결한 AI 앱" : providers.find((p) => p.id === provider)?.label || (provider==="gemini" ? "Gemini" : provider) || "AI";
}
const discoveryMessages = new Map([
  ["installed", "요청에 맞는 스킬을 찾아 설치했습니다."],
  ["already-installed", "검색한 스킬이 이미 설치되어 있습니다."],
  ["no-match", "Vercel Skills에서 요청에 맞는 스킬을 찾지 못했습니다."],
  ["search-failed", "Vercel Skills 검색에 실패했습니다."],
  ["install-failed", "찾은 스킬을 설치하지 못했습니다."],
  ["selection-failed", "검색 결과에서 사용할 스킬을 고르지 못했습니다."],
  ["load-failed", "찾은 스킬의 작업 지침을 읽지 못했습니다."],
  ["query-withheld", "외부에 보낼 검색어를 만들 수 없어 스킬 검색을 건너뛰었습니다."],
]);
function discoveryNote(discovery) {
  const message = discoveryMessages.get(discovery?.status);
  if (!message) return null;
  const note = el("p", message, "skill-discovery");
  const {repository, skill} = discovery;
  if (validSkillRepository(repository) && validSkillName(skill)) {
    const source = el("a", repository + "/" + skill);
    source.href = "https://skills.sh/" + repository + "/" + skill;
    source.target = "_blank";
    source.rel = "noopener noreferrer";
    note.append(" ", source);
  }
  return note;
}

function mp4Artifact(file) {
  const base = "/api/artifacts/" + encodeURIComponent(file.id);
  const frame = el("figure",null,"video-artifact");
  const player = el("video");
  player.controls = true;
  player.playsInline = true;
  player.preload = "metadata";
  player.src = base + "/preview";
  player.setAttribute("aria-label",file.name + " 영상 미리보기");
  const caption = el("figcaption");
  const name = el("div",null,"file-copy");
  name.append(el("strong",file.name),el("small",formatSize(file.size)));
  const actions = el("div",null,"video-actions");
  const download = el("a","MP4 다운로드","secondary");
  download.href = base;
  download.download = file.name;
  const launch = button("EasyCut에서 편집","secondary");
  launch.dataset.easycutOpen = file.id;
  launch.hidden = !creativeInfo?.easycut?.installed;
  if (!creativeInfo) void loadCreative();
  const notice = el("p",null,"feedback");
  notice.setAttribute("role","status");
  player.addEventListener("error",()=>{
    notice.textContent = "채팅에서 재생할 수 없습니다. MP4를 내려받아 확인하세요.";
  });
  launch.addEventListener("click",async ()=>{
    launch.disabled = true;
    notice.textContent = "EasyCut에 영상을 전달하고 있어요.";
    try {
      const result = await api("/api/connectors/easycut/open","POST",{id:file.id});
      if (!result.opened) throw Error("EasyCut으로 영상을 보내지 못했습니다.");
      notice.textContent = "EasyCut에 영상을 전달했습니다.";
    } catch (error) { notice.textContent = error.message; }
    finally { launch.disabled = false; }
  });
  actions.append(download,launch);
  caption.append(name,actions,notice);
  frame.append(player,caption);
  return frame;
}

function taskNode(task) {
  if (task.localHistory) return localHistory.transcript(task);
  const turn = el("article", null, "turn");
  if (task.entrustedJobId && !task.entrustedAnchor) turn.append(el("p","맡긴 일 결과 · "+toDate(task.createdAt),"jobs-meta"));
  else turn.append(bubble(task.request, task.inputs));
  const work = taskWorkView(task);
  if (work) turn.append(work);
  if (task.responses?.length) {
    task.responses.forEach((item,index) => turn.append(responseNode({...item,id:task.id,createdAt:task.createdAt},index)));
  } else {
    turn.append(responseNode(task));
  }
  if (typeof task.easyCutNotice === "string" && task.easyCutNotice) turn.append(el("p",task.easyCutNotice,"easycut-notice"));
  return turn;
}
function teamSeatName(index) { return index === 0 ? "팀 조율" : "팀원 " + (index+1); }
function modelChoiceName(choice) {
  const model = providers.find(p => p.id === choice.provider)?.models?.find(m => m.id === choice.model);
  return [providerName(choice.provider), model?.label || choice.model].filter(Boolean).join(" · ");
}
const canvaReviewRequests = new Map();
let canvaRetryTimer;
let canvaRetryAt=Infinity;
function canvaReviewControls(task) {
  const {state,format,retryAfter}=task.canvaDraft;
  const delay=retryAfter-Date.now();
  const staleExport=state==="exporting" && Number.isFinite(delay) && delay<=0;
  if(state==="exporting" && delay>0 && retryAfter<canvaRetryAt) {
    clearTimeout(canvaRetryTimer);
    canvaRetryAt=retryAfter;
    canvaRetryTimer=setTimeout(renderTasks,delay+100);
  }
  const actions=state==="pending" ? [["commit","변경 적용"],["cancel","취소"]]
    : format && (["export_failed","saved"].includes(state) || staleExport) ? [["export","파일 다시 받기"]] : [];
  let original;
  if (["committing","cancelling","unknown"].includes(state)) {
    original=(task.sources || []).find(source=>{
      try {
        const url=new URL(source.url);
        if (source.url.length>2400 || url.protocol!=="https:" || url.port || url.username || url.password) return false;
        if (url.hostname==="canva.link") return /^\/[\w-]+\/?$/.test(url.pathname);
        return ["www.canva.com","canva.com"].includes(url.hostname) && /^\/(?:design|d)\/[\w-]+(?:\/|$)/.test(url.pathname);
      } catch {return false;}
    });
  }
  if (!actions.length && !original) return;
  const box=el("div", null, "canva-review-controls");
  box.setAttribute("role","group");
  box.setAttribute("aria-label","Canva 변경 확인");
  if (original) {
    const link=el("a","Canva 원본 보기","auth-link");
    link.href=original.url;link.target="_blank";link.rel="noopener noreferrer";box.append(link);
  }
  const feedback=el("p", null, "feedback");
  feedback.setAttribute("role","status");
  const activity=canvaReviewRequests.get(task.id);
  if (activity) {
    feedback.textContent=activity.message;
    feedback.classList.toggle("error", Boolean(activity.error));
  }
  for (const [action,label] of actions) {
    const control=button(label, action==="cancel" ? "secondary" : "canva-review-confirm");
    control.disabled=Boolean(activity?.busy);
    control.addEventListener("click", async()=>{
      if (canvaReviewRequests.get(task.id)?.busy) return;
      const message=action==="commit" ? "변경 내용을 적용하고 있어요." : action==="cancel" ? "초안을 취소하고 있어요." : "파일을 받고 있어요.";
      canvaReviewRequests.set(task.id,{busy:true,message});
      for(const member of box.querySelectorAll("button")) member.disabled=true;
      feedback.classList.remove("error");
      feedback.textContent=message;
      try {
        const result=await api("/api/tasks/"+encodeURIComponent(task.id)+"/canva","POST",{action});
        if (result?.task?.id!==task.id || !result.task.canvaDraft?.state) throw new Error("Canva 작업 상태를 확인하지 못했습니다. 대화를 다시 열어 주세요.");
        tasks=tasks.map(item=>item.id===task.id ? result.task : item);
        canvaReviewRequests.delete(task.id);
      } catch(error) {
        canvaReviewRequests.set(task.id,{error:true,message:error.message});
      }
      renderTasks();
    });
    box.append(control);
  }
  box.append(feedback);
  return box;
}

function responseNode(task, responseIndex) {
  const compare = Number.isInteger(responseIndex);
  const response = el("div",null,compare ? "response model-answer" : "response");
  const modelName = modelChoiceName(task);
  if (compare || (task.model && !task.team?.length)) response.append(el("p",modelName,"response-model"));
  if (task.error) {
    response.append(el("h2","응답을 받지 못했습니다"), el("p",task.error,"result-text"));
    return response;
  }
  const title = el("h2");
  title.append(workspaceMarkdown.render(task.title || "작업 결과",true));
  response.append(title, workspaceMarkdown.render(task.body));
  if (!compare && task.canvaDraft) {
    const controls=canvaReviewControls(task);
    if (controls) response.append(controls);
  }
  for (const file of task.artifacts || []) {
    if (file.kind === "video" && /\.mp4$/i.test(file.name)) {
      response.append(mp4Artifact(file));
      continue;
    }
    const link = el("a", null, "artifact");
    link.href = "/api/artifacts/" + encodeURIComponent(file.id);
    link.download = file.name;
    const info = el("span", null, "file-copy");
    info.append(el("strong", file.name), el("small", [formatSize(file.size), "다운로드"].filter(Boolean).join(" · ")));
    const arrow = el("span", "↓", "download-mark");
    arrow.setAttribute("aria-hidden", "true");
    link.append(fileIcon(file.name), info, arrow);
    const group = el("div",null,"result-file-row");
    const inspect = button("미리보기","preview-link");
    inspect.setAttribute("aria-label",file.name+" 미리보기");
    inspect.addEventListener("click",()=>surfaceDesk.openFile(file));
    group.append(link,inspect);
    response.append(group);
  }
  if (task.event) {
    const { title, date, start, end, location } = task.event;
    const box = el("div", null, "calendar");
    box.append(el("strong", title), el("p", [date, [start, end].filter(Boolean).join("–"), location].filter(Boolean).join(" · ")));
    const link = el("a", "일정 파일 받기 (.ics)");
    const base = "/api/tasks/" + encodeURIComponent(task.id);
    link.href = base + (compare ? "/responses/" + responseIndex : "") + "/calendar.ics";
    link.download = "";
    const remind = el("div", null, "reminder-actions");
    remind.dataset.reminderTask = task.id;
    remind.dataset.startTime = String(new Date(date + "T" + start).getTime());
    const note = el("p", null, "feedback");
    note.id = "reminder-note-" + task.id;
    note.setAttribute("role", "status");
    box.append(link);
    if (!compare) box.append(remind,note);
    response.append(box);
  }
  const sources = el("ul", null, "sources");
  for (const source of task.sources || []) {
    let url;
    try { url = new URL(source.url); } catch { continue; }
    if (!["http:", "https:"].includes(url.protocol)) continue;
    const item = el("li");
    const link = el("a", source.title || url.hostname);
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    item.append(link);
    sources.append(item);
  }
  if (sources.childElementCount) {
    const sourceDetails = el("details", null, "run-details");
    sourceDetails.append(el("summary", "참고한 출처 " + sources.childElementCount + "개"), sources);
    response.append(sourceDetails);
  }
  const issues = (task.issues || []).filter((issue) => typeof issue === "string" && issue.trim());
  if (issues.length) {
    const partial = el("details", null, "run-details partial");
    const list = el("ul", null, "sources");
    for (const issue of issues) list.append(el("li", issue));
    partial.append(el("summary", "일부 작업 확인 필요"), list);
    response.append(partial);
  }
  const discovery = discoveryNote(task.skillDiscovery);
  if (discovery) response.append(discovery);
  const skillNames = (task.skills || []).map(skill => typeof skill === "string" ? skill : skill?.label || skill?.name).filter(Boolean);
  if (skillNames.length) {
    const applied = el("p", null, "applied-skills");
    applied.append(el("strong", "적용한 스킬"), document.createTextNode(" " + skillNames.join(" · ")));
    response.append(applied);
  }
  const details = el("details", null, "run-details");
  details.append(el("summary", "실행 정보"), el("p", [providerName(task.provider), toDate(task.createdAt)].filter(Boolean).join(" · ")));
  if (task.team?.length && !task.activity?.length) {
    const members = el("ul",null,"team-members");
    members.setAttribute("aria-label","작업에 참여한 에이전트");
    for (const [index,member] of task.team.entries()) {
      const modelLabel = modelChoiceName(member);
      const role = teamSeatName(index);
      const row = el("li");
      row.append(el("strong",role + " · " + modelLabel));
      if (member.assignment) row.append(el("p",member.assignment));
      if (member.status === "failed") row.append(el("span","참여 실패"));
      members.append(row);
    }
    details.append(members);
  }
  response.append(details);
  return response;
}
function renderTasks() {
  clearTimeout(canvaRetryTimer);
  canvaRetryAt=Infinity;
  const messages = byId("messages");
  messages.replaceChildren();
  const chain = [];
  const seen = new Set();
  const byTask = new Map(tasks.map((task) => [task.id, task]));
  let current = byTask.get(activeId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    current = byTask.get(current.parentId);
  }
  // Scheduled runs attach to the same conversation anchor, including when two runs
  // finish while the window is closed. Preserve ordinary branch navigation.
  displayedAnchors.clear();
  const chainIds=new Set(chain.map(task=>task.id));
  for (const job of entrusted.all()) {
    if (chainIds.has(job.anchorTaskId) || (job.previousTaskId && chainIds.has(job.previousTaskId))) {
      displayedAnchors.add(job.anchorTaskId);
    }
  }
  for (const task of chain) if (task.entrustedAnchor) displayedAnchors.add(task.id);
  const additional=tasks.filter(task=>!chainIds.has(task.id) &&
    (displayedAnchors.has(task.id) || (task.entrustedJobId && displayedAnchors.has(task.parentId))));
  if (additional.length) {
    chain.push(...additional);
    chain.sort((a,b)=>new Date(a.createdAt)-new Date(b.createdAt));
  }
  for (const task of chain) messages.append(taskNode(task));
  entrusted.inline(displayedAnchors);
  surfaceDesk.context(activeId,chain,running);
  const showFailure = interruptedRun && interruptedRun.parent === activeId;
  const inChat = Boolean(chain.length || running || showFailure);
  byId("workspace").classList.toggle("in-chat", inChat);
  byId("intro").hidden = inChat;
  byId("thread").hidden = !inChat;
  byId("conversation-heading").textContent = chain[0]?.title || (running ? "진행 중인 대화" : "새 대화");
  byId("pending").hidden = !(running || showFailure);
  document.querySelector(".examples").hidden = inChat;
  requestBox.placeholder = inChat ? "이어서 맡길 일을 적어 주세요." : "할 일을 한 줄로 적거나 파일을 첨부하세요.";
  const recent = byId("recent-tasks");
  recent.replaceChildren();
  const parentIds = new Set(tasks.map(task => task.parentId));
  const jobsById=new Map(entrusted.all().map(job=>[job.id,job]));
  const leaves=tasks.filter(item=>{
    if (parentIds.has(item.id)) return false;
    const job=jobsById.get(item.entrustedJobId);
    return !job?.taskId || item.entrustedAnchor || job.taskId===item.id;
  });
  for (const task of leaves.slice(0, 6)) {
    const label = jobsById.get(task.entrustedJobId)?.request || task.title || task.request;
    const row = button(label, "recent-row");
    let origin=task;
    const visited=new Set();
    while(origin && !origin.localHistory && origin.parentId && !visited.has(origin.id)) {
      visited.add(origin.id);origin=byTask.get(origin.parentId);
    }
    if (origin?.localHistory) {
      const labelNode=el("span",label,"recent-import-title");
      const source=localHistory.providerLabel(origin.localHistory.provider)+" 기록";
      row.replaceChildren(labelNode,el("small",source,"recent-import-source"));
    }
    row.title = label;
    row.dataset.taskId = task.id;
    if (task.id === activeId) row.setAttribute("aria-current", "true");
    recent.append(row);
  }
  if (!recent.childElementCount) recent.append(el("p", "아직 저장된 대화가 없어요.", "recent-empty"));
  renderHistory();
  updateReminders();
  updateControls();
}
function renderHistory() {
  const history = byId("task-list");
  const query = byId("history-query").value.trim().normalize("NFC").toLocaleLowerCase("ko");
  const matches = query ? tasks.filter(task => [task.title, task.request, task.localHistory && localHistory.providerLabel(task.localHistory.provider)].some(value =>
    String(value ?? "").normalize("NFC").toLocaleLowerCase("ko").includes(query))) : tasks;
  history.replaceChildren();
  byId("history-count").textContent = query ? "검색 결과 " + matches.length + "개" : "";
  if (!matches.length) history.append(el("p", query ? "일치하는 대화가 없습니다. 다른 단어로 찾아보세요." : "아직 저장한 대화가 없습니다.", "empty"));
  for (const task of matches) {
    const row = button(null, "history-row");
    row.dataset.taskId = task.id;
    if (task.id === activeId) row.setAttribute("aria-current", "true");
    const info = el("div");
    const metadata=[task.localHistory && localHistory.providerLabel(task.localHistory.provider)+" 기록",toDate(historyDate(task))].filter(Boolean);
    info.append(el("strong", task.title || task.request), el("small", metadata.join(" · ")));
    row.append(info, el("span", "›", "history-chevron"));
    row.disabled = status.running || uploading > 0;
    history.append(row);
  }
}
function switchTask(id, fromLink = false) {
  if (status.running || registeringJob || uploading) return;
  saveDraft();
  activeId = id;
  setTaskAddress(id);
  readDraft();
  feedback("task-status");
  renderTasks();
  persist();
  if (byId("history").open) byId("history").close();
  if (mobileNav.open) closeMobileMenu();
  if (fromLink) {
    byId("messages").lastElementChild?.scrollIntoView({block:"start"});
    return;
  }
  requestBox.focus({preventScroll: true});
  if (id) byId("compose-area").scrollIntoView({ block: "end" });
  else window.scrollTo(0, 0);
}
function renderReminderLinks() {
  const list = byId("reminder-links");
  const signature = [...reminders].map(([id, item]) => id + "/" + item.dueAt + "/" + (Date.parse(item.dueAt) <= Date.now())).join("|");
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.replaceChildren();
  for (const [id, item] of reminders) {
    const task = tasks.find((result) => result.id === id);
    if (!task) continue;
    const label = (Date.parse(item.dueAt) <= Date.now() ? "확인할 일정 · " : "예약 · ") + (task.event?.title || task.title);
    const link = button(label, "reminder-link");
    link.dataset.taskId = task.id;
    list.append(link);
  }
}

function updateReminders() {
  const now = Date.now();
  let dueCount = 0;
  for (const [id, item] of reminders) {
    const due = new Date(item.dueAt).getTime();
    if (due > now) {
      upcomingNotifications.add(id);
      continue;
    }
    if (!Number.isFinite(due)) continue;
    dueCount += 1;
    // An overdue item first seen on startup belongs in the history, without a popup.
    if (upcomingNotifications.delete(id) && window.Notification?.permission === "granted") {
      try { new Notification("일정 시작 시간입니다", { tag: "schedule-" + id }); }
      catch { /* The in-page reminder remains available on browsers without desktop notifications. */ }
    }
  }
  for (const id of upcomingNotifications) {
    if (!reminders.has(id)) upcomingNotifications.delete(id);
  }
  const summary = byId("reminder-summary");
  summary.hidden = reminders.size === 0;
  byId("reminder-dot").hidden = dueCount === 0;
  renderReminderLinks();
  const upcoming = reminders.size - dueCount;
  const count = [dueCount ? "확인할 알림 " + dueCount + "개" : "", upcoming ? "예약된 알림 " + upcoming + "개" : ""].filter(Boolean).join(" · ");
  if (byId("reminder-count").textContent !== count) byId("reminder-count").textContent = count;
  const permission = window.Notification?.permission;
  byId("notification-permission").hidden = !upcoming || permission !== "default";
  for (const row of document.querySelectorAll("[data-reminder-task]")) {
    const id = row.dataset.reminderTask;
    const item = reminders.get(id);
    const phase = item ? (new Date(item.dueAt).getTime() <= now ? "due" : "pending")
      : Number(row.dataset.startTime) > now ? "future" : "past";
    if (row.dataset.phase !== phase) {
      row.dataset.phase = phase;
      row.replaceChildren();
      if (phase !== "past") {
        if (item) row.append(el("span", phase === "due" ? "시작 시간이 되었습니다." : "시작 알림 예약됨"));
        const label = phase === "due" ? "확인 완료" : phase === "pending" ? "알림 취소" : "시작 시간에 알림";
        const button = el("button", label, "secondary");
        button.type = "button";
        button.dataset.reminderMethod = item ? "DELETE" : "POST";
        row.append(button);
      }
    }
    const button = row.querySelector("button");
    if (button) button.disabled = changingReminders.has(id) || status.loading;
  }
}

byId("messages").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-reminder-method]");
  if (!button || button.disabled) return;
  const id = button.closest("[data-reminder-task]").dataset.reminderTask;
  const note = "reminder-note-" + id;
  const method = button.dataset.reminderMethod;
  changingReminders.add(id);
  button.disabled = true;
  updateControls();
  feedback(note, "저장 중…");
  try {
    const item = await api("/api/tasks/" + encodeURIComponent(id) + "/reminder", method, {});
    if (method === "POST") {
      reminders.set(id, item);
      feedback(note, "이 컴퓨터에 알림을 저장했습니다.");
    } else {
      reminders.delete(id);
      feedback(note, "알림을 정리했습니다.");
    }
  } catch (error) {
    feedback(note, error.message, true);
  } finally {
    changingReminders.delete(id);
    updateReminders();
    updateControls();
  }
});

byId("notification-permission").addEventListener("click", async () => {
  try {
    const permission = await Notification.requestPermission();
    const message = permission === "granted" ? "브라우저 알림을 켰습니다." : "예약을 유지합니다. 작업 기록에서 알림을 확인할 수 있습니다.";
    feedback("notification-status", message);
  } catch {
    feedback("notification-status", "브라우저 알림을 켤 수 없습니다. 일정은 작업 기록에서 알려드립니다.");
  }
  updateReminders();
});
setInterval(updateReminders, 5000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) updateReminders(); });

async function refresh() {
  if (status.loading || status.running) return;
  status.loading = true;
  feedback("connection-status");
  updateControls();
  try {
    const state = await api("/api/state");
    const keepEdits = status.ready && preferencesBox.value !== savedPreferences;
    providers = state.providers || [];
    const config = state.nativeConfig;
    const hasConfig = Boolean(config?.mcpServers && Object.keys(config.mcpServers).length);
    byId("native-config").hidden = !hasConfig;
    byId("native-config-value").textContent = hasConfig ? JSON.stringify(config, null, 2) : "";
    byId("copy-native").hidden = !navigator.clipboard?.writeText;
    feedback("native-status");
    tasks = [...(state.tasks || [])].sort(newestHistoryFirst);
    reminders = new Map((state.reminders || []).filter((item) => !item.dismissed).map((item) => [item.taskId, item]));
    savedPreferences = state.preferences || "";
    if (!keepEdits) preferencesBox.value = savedPreferences;
    const linkedId = taskFromAddress();
    const missingLink = linkedId && !tasks.some(task => task.id === linkedId);
    if (linkedId && linkedId !== activeId && !missingLink) {
      if (status.ready) saveDraft();
      activeId = linkedId;
      readDraft();
    }
    if (activeId && !tasks.some((task) => task.id === activeId)) { activeId = null; readDraft(); }
    if (missingLink) setTaskAddress(activeId);
    status.ready = true;
    renderProviders();
    renderTasks();
    feedback("task-status", missingLink ? "이 대화를 찾을 수 없습니다." : "", Boolean(missingLink));
    if (linkedId && !missingLink) byId("messages").lastElementChild?.scrollIntoView({block:"start"});
    if (!missingLink && !providers.some((item) => item.available)) {
      feedback("task-status", providers.some((item) => item.connected) ? "메뉴에서 AI 구독의 실행 권한을 확인해 주세요." : "메뉴에서 사용할 AI 구독을 연결하세요.");
    }
  } catch (error) {
    feedback("connection-status", error.message, true);
    feedback("task-status", error.message, true);
    if (!status.ready) {
      byId("task-list").replaceChildren(el("p", "기록을 불러오지 못했습니다.", "empty"));
      byId("recent-tasks").replaceChildren(el("p", "기록을 불러오지 못했습니다.", "recent-empty"));
    }
  } finally {
    status.loading = false;
    updateControls();
    updateReminders();
  }
}

const runningKey = "personal-agent.active-run.v1";
let interruptedRun = null;
function rememberRun(data) {
  try {
    if (data) sessionStorage.setItem(runningKey,JSON.stringify(data));
    else sessionStorage.removeItem(runningKey);
  } catch { /* Storage can be unavailable in a private tab. */ }
}
function displayRun(run,update={}) {
  run.latest = update;
  if (update.surface) surfaceDesk.fromRun(run.parent,update.surface);
  const mode = update.stage==="failed" ? "failed" : update.stage==="done" ? "done" : "live";
  const team = update.team?.length ? update.team : run.members;
  syncWorkView(run.view,{team,activity:update.activity || [],message:update.message || "요청을 보내는 중…",mode});
}
function beginRun(savedRun) {
  const run = {...savedRun,view:makeWorkView(),latest:null};
  interruptedRun = null;
  running = run;
  status.running = true;
  byId("pending").replaceChildren(bubble(run.request,run.inputs),run.view.panel);
  displayRun(run);
  renderTasks();
  return run;
}
function completeRun(run,task) {
  if (!task?.id) throw new Error("완료된 결과를 불러올 수 없습니다.");
  tasks = [task,...tasks.filter(item=>item.id!==task.id)];
  if (byId("skills").open && [task,...(task.responses || [])].some(t => ["installed","already-installed"].includes(t.skillDiscovery?.status))) loadSkills();
  delete drafts[run.parent || "new"];
  surfaceDesk.complete(run.parent,task);
  activeId = task.id;
  setTaskAddress(activeId);
  requestBox.value = "";
  attachments = [];
  requestToken = null;
  persist();
  feedback("task-status");
}
function endRun(run,error) {
  if (running !== run) return;
  if (error) {
    interruptedRun = run;
    displayRun(run,{...run.latest,stage:"failed",message:error.message});
    requestBox.value = run.request;
    feedback("task-status",error.message,true);
  } else {
    byId("pending").replaceChildren();
  }
  running = null;
  status.running = false;
  rememberRun(null);
  renderAttachments();
  renderTasks();
  saveDraft();
}
async function watchWork(run,reconnected=false) {
  let misses = 0;
  while (running === run) {
    await new Promise(resolve=>setTimeout(resolve,1000));
    if (running !== run) return;
    try {
      const update = await api("/api/work-status/" + encodeURIComponent(run.id));
      if (running !== run) return;
      displayRun(run,update);
      if (reconnected && update.stage==="failed") {
        endRun(run,new Error(update.message || "작업을 완료하지 못했습니다."));
        return;
      }
      if (reconnected && update.stage==="done") {
        const task = tasks.find(item=>item.id===update.taskId) || (await api("/api/state")).tasks?.find(item=>item.id===update.taskId);
        if (running!==run) return;
        completeRun(run,task);endRun(run);return;
      }
      misses = 0;
    } catch (error) {
      if (reconnected && (error.status===404 || ++misses>=3)) {endRun(run,error);return;}
    }
  }
}
async function restoreWork() {
  let prior;
  try { prior = JSON.parse(sessionStorage.getItem(runningKey) || "null"); } catch { return; }
  if (running || !prior?.id || prior.parent!==activeId || !Array.isArray(prior.members)) return;
  let update;
  try { update=await api("/api/work-status/"+encodeURIComponent(prior.id)); }
  catch (error) {if(error.status===404) rememberRun(null);return;}
  if (running || prior.parent!==activeId) return;
  const run=beginRun(prior);
  requestBox.value="";
  displayRun(run,update);
  if (update.stage==="failed") {endRun(run,new Error(update.message || "작업을 완료하지 못했습니다."));return;}
  if (update.stage==="done") {
    const task=tasks.find(item=>item.id===update.taskId);
    if (task) {completeRun(run,task);endRun(run);return;}
  }
  void watchWork(run,true);
}

let resolvingSurface = false;
taskForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (status.running || registeringJob || submitButton.disabled || resolvingSurface) return;
  const request = requestBox.value.trim();
  if (entrusted.offer(request)) return;
  const parent = activeId;
  let ref = null;
  if (entrusted.enabled && surfaceDesk.attachment()) {
    feedback("task-status","브라우저나 Mac 창 연결을 종료한 뒤 백그라운드로 맡겨 주세요. 자료 파일은 함께 맡길 수 있습니다.",true);return;
  }
  if (surfaceDesk.attachment()) {
    resolvingSurface = true;
    try { ref = await surfaceDesk.verifiedAttachment(); }
    catch (error) { feedback("task-status",error.message,true); return; }
    finally { resolvingSurface = false; }
    if (parent !== activeId || request !== requestBox.value.trim() || status.running || submitButton.disabled) return;
  }
  const data = { provider:providerSelect.value, model:primaryModel.value, request, attachmentIds:attachments.map(f => f.id) };
  if (modelChoices.length > 1) data.models = modelChoices.map(({provider,model}) => ({provider,model}));
  if (parent) {
    const parentJob=entrusted.all().find(job=>job.anchorTaskId===parent);
    data.previousTaskId=parentJob?.taskId || parent;
  }
  if (ref) data.surface = ref;
  if (entrusted.enabled) {
    try {Object.assign(data,entrusted.payload());}
    catch(error){feedback("task-status",error.message,true);return;}
  }
  const signature = JSON.stringify(data);
  if (requestToken?.signature !== signature) requestToken = { signature, id: crypto.randomUUID() };
  data.clientRequestId = requestToken.id;
  saveDraft();
  if (entrusted.enabled) {
    registeringJob=true;
    updateControls();
    feedback("task-status","업무를 이 기기에 저장하고 있어요.");
    try {
      const {job,task}=await api("/api/entrusted","POST",data);
      if (!task?.id || job?.anchorTaskId!==task.id) throw new Error("저장한 업무의 대화를 확인하지 못했습니다. 같은 요청으로 다시 시도하세요.");
      entrusted.accept(job);
      tasks=[task,...tasks.filter(item=>item.id!==task.id)];
      delete drafts[parent || "new"];
      activeId=task.id;
      setTaskAddress(activeId);
      readDraft();
      persist();
      renderTasks();
      feedback("task-status","맡긴 일을 저장했습니다.");
      void entrusted.load();
    } catch(error) {
      feedback("task-status",error.message,true);
    } finally {registeringJob=false;updateControls();}
    return;
  }
  const snapshot = {id:data.clientRequestId,parent,request,inputs:attachments.map(({id,name})=>({id,name})),
    members:(data.models || [{provider:data.provider,model:data.model}]).map(member=>({...member,status:"waiting"}))};
  rememberRun(snapshot);
  const run=beginRun(snapshot);
  requestBox.value="";
  feedback("task-status");
  byId("pending").scrollIntoView({block:"nearest"});
  void watchWork(run);
  try {
    const task=await api("/api/work","POST",data);
    completeRun(run,task);endRun(run);
  } catch (error) {
    let update;
    try { update=await api("/api/work-status/"+encodeURIComponent(run.id)); } catch { /* The original error is still available. */ }
    if (update && update.stage!=="failed") {
      displayRun(run,update);void watchWork(run,true);return;
    }
    if (update) displayRun(run,update);
    endRun(run,error);
  }
  byId("compose-area").scrollIntoView({block:"nearest"});
  requestBox.focus({preventScroll:true});
});

const sidebar = byId("side-menu");
const mobileNav = byId("mobile-nav");
const menuToggle = byId("menu-toggle");
const narrowScreen = window.matchMedia("(max-width: 760px)");
function arrangeSidebar() {
  if (narrowScreen.matches) {
    if (sidebar.contains(document.activeElement)) menuToggle.focus();
    mobileNav.append(sidebar);
  } else {
    const focused = document.activeElement;
    if (mobileNav.open) closeMobileMenu();
    document.querySelector(".shell").prepend(sidebar);
    if (focused === menuToggle || focused === byId("menu-close")) byId("new-chat").focus();
  }
}
arrangeSidebar();
narrowScreen.addEventListener("change", arrangeSidebar);

menuToggle.addEventListener("click", () => {
  if (mobileNav.open) return;
  mobileNav.showModal();
  menuToggle.setAttribute("aria-expanded", "true");
  byId("menu-close").focus();
});
byId("intro-team-action").addEventListener("click", () => {
  if (byId("chat-models").hidden) return openDialog("connections");
  if (narrowScreen.matches && !mobileNav.open) menuToggle.click();
  const team = byId("chat-models");
  team.open = true;
  team.querySelector("summary").focus();
  team.scrollIntoView({block:"nearest"});
});
function closeMobileMenu() {
  mobileNav.close();
  menuToggle.setAttribute("aria-expanded", "false");
}
byId("menu-close").addEventListener("click", closeMobileMenu);
mobileNav.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeMobileMenu();
});
mobileNav.addEventListener("close", () => menuToggle.setAttribute("aria-expanded", String(mobileNav.open)));

function openDialog(id, returnService = null) {
  const dialog = byId(id);
  if (!dialog || dialog.open) return;
  if (mobileNav.open) {
    closeMobileMenu();
    menuToggle.focus({preventScroll:true});
  }
  if (id==="local-history" && byId("history").open) byId("history").close();
  dialog.showModal();
  if (id==="local-history") localHistory.open();
  if (id === "history") {
    byId("history-query").value = "";
    renderHistory();
    byId("history-query").focus({preventScroll:true});
  }
  if (id === "connectors") {
    clearLoginWait();
    setupService = null;
    byId("google-open-admin").hidden = true;
    loadGoogleConnection(googleCallbackNotice());
    void loadCreative();
    void surfaceDesk.loadConnectors();
    if (canvaPanel) void canvaPanel.open();
    else feedback("canva-status", "작업실을 다시 연 뒤 연결 상태를 확인하세요.", true);
  }
  if (id === "entrusted") entrusted.open();
  if (id === "usage") {
    if (usagePanel) void usagePanel.refresh();
    else feedback("usage-feedback", "작업실을 다시 연 뒤 사용량을 확인하세요.", true);
  }
  if (id === "skills") loadSkills();
  if (id === "settings") setupService = returnService;
}
for (const link of document.querySelectorAll("[data-open]")) link.addEventListener("click", () => openDialog(link.dataset.open));
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.querySelector("[data-close]")?.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      if (dialog === mobileNav) closeMobileMenu(); else dialog.close();
    }
  });
}
byId("local-history").addEventListener("close",()=>{
  if (!byId("local-history").open && location.hash==="#local-history") setTaskAddress(activeId);
});
const panelIds = ["entrusted", "history", "local-history", "connections", "connectors", "skills", "settings", "usage"];
function openHash(event) {
  const name = location.hash.slice(1);
  const hasPanel = panelIds.includes(name);
  const linkedId = taskFromAddress();
  if (!linkedId && !hasPanel && !(event && panelIds.includes(new URL(event.oldURL).hash.slice(1)))) return;
  for (const id of panelIds) {
    const panel = byId(id);
    if (panel.open && id !== name) panel.close();
  }
  if (hasPanel) openDialog(name);
  if (linkedId && status.ready && !status.running) {
    if (tasks.some(task => task.id === linkedId)) switchTask(linkedId, true);
    else void refresh();
  }
}
for (const list of [byId("history"), byId("recent-tasks")]) {
  list.addEventListener("click", (event) => {
    const selected = event.target.closest("[data-task-id]");
    if (selected && !selected.disabled) switchTask(selected.dataset.taskId);
  });
}
byId("new-chat").addEventListener("click", () => switchTask(null));
byId("history-query").addEventListener("input", renderHistory);
byId("history-shortcut").textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K";
document.addEventListener("keydown", event => {
  if ((!event.metaKey && !event.ctrlKey) || event.key.toLowerCase() !== "k" ||
      event.altKey || event.shiftKey || event.isComposing || document.querySelector("dialog[open]:not(#mobile-nav):not(#history)")) return;
  event.preventDefault();
  openDialog("history");
  byId("history-query").focus({preventScroll:true});
});
window.addEventListener("hashchange", openHash);
requestBox.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  if (window.matchMedia("(pointer: coarse)").matches && !event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  if (!submitButton.disabled) taskForm.requestSubmit();
});
memoryForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (saveButton.disabled) return;
  status.saving = true;
  updateControls();
  feedback("memory-status", "저장 중…");
  try {
    const value = preferencesBox.value;
    const result = await api("/api/preferences", "PUT", { preferences: value });
    savedPreferences = typeof result?.preferences === "string" ? result.preferences : value;
    preferencesBox.value = savedPreferences;
    feedback("memory-status", "저장했습니다.");
  } catch (error) {
    feedback("memory-status", error.message, true);
  } finally {
    status.saving = false;
    updateControls();
  }
});

byId("provider-list").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-auth]");
  if (!button || button.disabled) return;
  status.auth = true;
  updateControls();
  const action = button.dataset.auth;
  const note=action==="gemini-start" ? "gemini-auth-status" : "auth-status";
  feedback(note, action==="disconnect" ? "연결 해제 중…" : "로그인 화면을 여는 중입니다.");
  try {
    if (action==="gemini-start") {
      const result=await api("/api/auth/gemini/start","POST",{});
      if (result?.opened!==true) throw new Error("Gemini 로그인 화면을 열지 못했습니다. 연결 상태를 새로고침해 주세요.");
      feedback(note,"열린 터미널 또는 브라우저에서 Google 계정으로 로그인한 뒤 이 창에서 새로고침을 눌러 주세요.");
      return;
    }
    const result = await api("/api/auth/chatgpt/" + action, "POST", {});
    if (action === "start") {
      const target = new URL(result.url);
      if (target.origin !== "https://auth.openai.com") throw new Error("로그인 주소를 확인할 수 없습니다.");
      window.location.assign(target.href);
      return;
    }
    await refresh();
    const warning = result?.warning;
    feedback(byId("auth-status") ? "auth-status" : "connection-status", result?.message || warning || "연결을 해제했습니다.", result?.revoked === false || Boolean(warning));
  } catch (error) {
    feedback(byId(note) ? note : "connection-status", error.message, true);
  } finally {
    status.auth = false;
    updateControls();
  }
});

byId("copy-native").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(byId("native-config-value").textContent);
    feedback("native-status", "설정을 복사했습니다.");
  } catch {
    feedback("native-status", "클립보드에 복사할 수 없습니다. 위의 설정을 선택해 복사하세요.", true);
  }
});

for (const item of document.querySelectorAll("[data-example]")) {
  item.addEventListener("click", () => {
    const sample = examples[item.dataset.example];
    requestBox.value = requestBox.value.trim() ? requestBox.value.trimEnd() + "\n" + sample : sample;
    saveDraft();
    updateControls();
    requestBox.focus();
  });
}
preferencesBox.addEventListener("input", () => { feedback("memory-status"); updateControls(); });
requestBox.addEventListener("input", () => { feedback("task-status"); saveDraft(); updateControls(); });
providerSelect.addEventListener("change", () => {
  autoTeam = false;
  modelChoices[0] = {provider:providerSelect.value, model:""};
  renderModelChoices(); saveModels(); updateControls();
});
primaryModel.addEventListener("change", () => {
  autoTeam = false;
  modelChoices[0] = {provider:providerSelect.value, model:primaryModel.value};
  renderModelChoices(); saveModels(); updateControls();
});
refreshButton.addEventListener("click", refresh);
readDraft();
openHash();
desktopUpdates?.start();
void refresh().then(()=>{void entrusted.load();return restoreWork();});
