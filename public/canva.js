"use strict";

function createCanvaPanel({api, feedback, saveDraft, locked}) {
  const id = name => document.getElementById("canva-" + name);
  const panel = document.getElementById("connectors");
  const endpoint = "/api/connectors/canva";
  const start = id("start"), content = id("content"), bridge = id("claude"), check = id("check"), disconnect = id("disconnect");
  const retry = id("retry"), setup = id("setup"), form = id("config-form"), consent = id("consent");
  let state = null, busy = false, pendingUntil = 0, pendingContent = false, pollTimer;

  function say(text, error = false) { feedback("canva-status", text, error); }
  function clearPending() {
    clearTimeout(pollTimer);
    pendingUntil = 0;
    pendingContent = false;
    consent.hidden = true;
    consent.removeAttribute("href");
  }
  function updateControls() {
    for (const control of [start, content, bridge, check, disconnect, retry, id("example"), ...form.elements]) {
      control.disabled = busy || locked();
    }
    start.disabled ||= Boolean(pendingUntil);
    content.disabled ||= Boolean(pendingUntil);
  }
  function render(next) {
    state = next;
    const connected = next?.connected === true;
    if (pendingUntil && connected && next.mode === "direct" && (!pendingContent || next.contentAuthorized)) clearPending();
    const badge = id("badge");
    badge.textContent = !next ? "확인 필요" : pendingUntil ? "승인 대기" :
      connected ? (next.mode === "claude" ? "Claude로 연결됨" : next.contentAuthorized ? "편집 권한 연결됨" : "조회 권한 연결됨") :
      next.configured || next.bridgeAvailable ? "미연결" : "앱 설정 필요";
    badge.classList.toggle("connected", connected);
    bridge.hidden = !next?.bridgeAvailable || connected || Boolean(pendingUntil);
    start.hidden = !next || connected || (next.bridgeAvailable && !next.configured);
    start.textContent = next && !next.configured ? "작업실용 앱 설정" : "조회 권한으로 연결";
    content.hidden = !next?.configured || (connected && (next.mode !== "direct" || next.contentAuthorized === true));
    content.textContent = connected ? "편집·내보내기 권한 추가" : "편집·내보내기 권한으로 연결";
    check.hidden = disconnect.hidden = id("example").hidden = !connected;
    retry.hidden = Boolean(next) && !pendingUntil;
    setup.hidden = !next || connected || next.managed === true || next.source === "env";
    if (setup.hidden) setup.open = false;
    id("redirect").value = next?.redirectUri || "";
    updateControls();
  }
  async function read() {
    const next = await api(endpoint);
    if (typeof next?.connected !== "boolean" || typeof next?.configured !== "boolean") {
      throw new Error("Canva 연결 상태를 읽지 못했습니다.");
    }
    render(next);
    return next;
  }
  async function operation(action) {
    if (busy) return;
    busy = true;
    updateControls();
    try { await action(); }
    catch (error) { say(error.message, true); }
    finally { busy = false; updateControls(); }
  }
  async function open() {
    const url = new URL(location.href);
    const outcome = url.searchParams.get("canva");
    const showCard = Boolean(outcome) || url.searchParams.get("connector") === "canva";
    if (outcome) {
      clearPending();
      url.searchParams.delete("canva");
      url.searchParams.delete("reason");
      history.replaceState(history.state, "", url);
    }
    await operation(async () => {
      try { await read(); } catch (error) { render(null); throw error; }
      if (outcome === "connected" && state.connected) say(state.contentAuthorized ? "Canva 편집·내보내기 권한을 연결했습니다." : "Canva 계정을 연결했습니다.");
      else if (outcome === "cancelled") say("Canva 계정 연결을 취소했습니다.");
      else if (outcome) say("Canva 연결을 마치지 못했습니다. 계정 연결을 다시 열어 주세요.", true);
      else say("");
      if (showCard && panel.open) id("card").scrollIntoView({block:"start"});
    });
  }
  async function checkPending() {
    clearTimeout(pollTimer);
    if (!pendingUntil || !panel.open) return;
    if (Date.now() >= pendingUntil) {
      clearPending();
      render(state);
      say("승인 시간이 지났습니다. Canva 계정 연결을 다시 열어 주세요.");
      return;
    }
    if (!document.hidden && !busy) {
      await operation(async () => {
        const requestedContent = pendingContent;
        const next = await read();
        if (!pendingUntil && next.connected) say(requestedContent ? "Canva 편집·내보내기 권한을 연결했습니다." : "Canva 계정을 연결했습니다.");
      });
    }
    if (pendingUntil && panel.open) pollTimer = setTimeout(checkPending, 3500);
  }
  bridge.addEventListener("click", () => void operation(async () => {
    await api(endpoint + "/use-claude", "POST", {});
    await read();
    if (!state.connected) throw new Error("Claude의 Canva 인증 상태를 다시 확인해 주세요.");
    say("Claude에서 승인한 Canva 계정을 작업실에 연결했습니다.");
  }));
  function authorize(requestContent) {
    if (!state || locked() || busy || pendingUntil) return;
    if (!state.configured) {
      setup.open = true;
      setup.querySelector("summary").focus();
      return;
    }
    void operation(async () => {
      saveDraft();
      const result = await api(endpoint + "/start", "POST", {systemBrowser:true, content:requestContent});
      const target = new URL(result.url);
      if (!["https://www.canva.com","https://canva.com"].includes(target.origin) || target.username || target.password || target.hash) {
        throw new Error("공식 Canva 계정 연결 주소를 확인하지 못했습니다.");
      }
      if (!panel.open) return;
      pendingContent = requestContent;
      pendingUntil = Date.now() + 10 * 60_000;
      consent.href = target.href;
      consent.hidden = result.opened === true;
      render(state);
      say(result.opened ? "기본 브라우저에서 Canva 계정을 선택하고 접근을 허용하세요." : "Canva 계정 연결 화면을 열고 접근을 허용하세요.");
      pollTimer = setTimeout(checkPending, 1500);
    });
  }
  start.addEventListener("click", () => authorize(false));
  content.addEventListener("click", () => authorize(true));
  retry.addEventListener("click", () => pendingUntil ? void checkPending() : void open());
  check.addEventListener("click", () => void operation(async () => {
    const result = await api(endpoint + "/check", "POST", {});
    const count = result.toolsCount;
    if (!Number.isInteger(count) || count < 1) throw new Error("Canva에서 사용 가능한 도구를 확인하지 못했습니다.");
    say("Canva MCP에 연결했습니다. 사용 가능한 도구 " + count + "개를 확인했습니다.");
  }));
  disconnect.addEventListener("click", () => void operation(async () => {
    await api(endpoint + "/disconnect", "POST", {});
    clearPending();
    await read();
    say("이 작업실에서 Canva 연결을 해제했습니다.");
  }));
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (busy || locked() || setup.hidden || !setup.open) return;
    void operation(async () => {
      try {
        await api(endpoint + "/configure", "POST", {
          clientId:id("client-id").value.trim(), clientSecret:id("client-secret").value.trim(),
        });
      } finally { id("client-secret").value = ""; }
      id("client-id").value = "";
      setup.open = false;
      await read();
      say("앱 설정을 저장했습니다. Canva 계정으로 연결하세요.");
      if (panel.open) start.focus();
    });
  });
  id("copy-redirect").addEventListener("click", async () => {
    const input = id("redirect");
    if (!input.value) return;
    try { await navigator.clipboard.writeText(input.value); say("리디렉션 주소를 복사했습니다."); }
    catch { input.focus(); input.select(); say("선택한 주소를 복사해 Canva 개발자 포털에 등록하세요."); }
  });
  window.addEventListener("focus", checkPending);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void checkPending(); });
  panel.addEventListener("close", () => {
    if (panel.open) return;
    clearPending();
    setup.open = false;
    form.reset();
  });
  return {open, updateControls};
}
