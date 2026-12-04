"use strict";

function createUsagePanel({api, feedback, el}) {
  const content = document.getElementById("usage-content");
  const refreshButton = document.getElementById("usage-refresh");
  const count = new Intl.NumberFormat("ko-KR");
  const dates = new Intl.DateTimeFormat("ko-KR", {year:"numeric", month:"long", day:"numeric", hour:"numeric", minute:"2-digit"});
  const pct = new Intl.NumberFormat("ko-KR", {maximumFractionDigits:2});
  let loading = false;

  function time(value) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? dates.format(date) : "";
  }
  function manageLink(row) {
    let url;
    try { url = new URL(row.manageUrl); } catch { return null; }
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
        !/(^|\.)(openai\.com|chatgpt\.com|claude\.ai|claude\.com|anthropic\.com)$/.test(url.hostname)) return null;
    const link = el("a","공식 사용량 ↗");
    link.href = url.href; link.target = "_blank"; link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", row.label + " 공식 사용량 페이지 열기");
    return link;
  }
  function quotaCard(row) {
    const card = el("article", null, "usage-provider");
    const head = el("div", null, "usage-heading");
    head.append(el("h4", row.label));
    const link = manageLink(row);
    if (link) head.append(link);
    card.append(head);
    const windows = (row.windows || []).filter(win => Number.isFinite(win.usedPercent) && win.usedPercent >= 0 && win.usedPercent <= 100);
    for (const win of windows) {
      const part = el("div", null, "usage-window");
      const label = el("div", null, "usage-window-label");
      label.append(el("span", win.label), el("strong", pct.format(win.usedPercent) + "% 사용"));
      const bar = el("progress");
      bar.max = 100; bar.value = win.usedPercent;
      bar.setAttribute("aria-label", row.label + " " + win.label + " 사용률");
      part.append(label, bar);
      const reset = time(win.resetsAt) || win.resetLabel;
      if (reset) part.append(el("p", "한도 갱신 · " + reset, "usage-date"));
      card.append(part);
    }
    if (row.detail || !windows.length) card.append(el("p", row.detail || "구독 한도 정보를 확인할 수 없습니다.", "usage-detail"));
    return card;
  }
  function workspaceCard(label, ws) {
    const card = el("article", null, "usage-provider");
    const title = el("div", null, "usage-workspace-total");
    title.append(el("strong", label), el("span", "호출 " + count.format(ws.calls) + "회"));
    card.append(title);
    if (ws.measuredCalls > 0) {
      const list = el("dl", null, "usage-tokens");
      for (const [name,tokens] of [["입력 토큰",ws.inputTokens],["출력 토큰",ws.outputTokens]]) {
        const item = el("div");
        item.append(el("dt",name),el("dd",Number.isFinite(tokens) ? count.format(tokens) : "미제공"));
        list.append(item);
      }
      card.append(list);
    }
    if (ws.calls > 0 && ws.measuredCalls < ws.calls) {
      card.append(el("p",ws.measuredCalls
        ? count.format(ws.calls) + "회 중 " + count.format(ws.measuredCalls) + "회에서 토큰 수를 확인했습니다."
        : "이 호출의 토큰 수는 제공되지 않았습니다.", "usage-detail"));
    }
    return card;
  }
  function render(report) {
    if (!Array.isArray(report?.providers)) throw new Error("AI 사용량 응답을 읽지 못했습니다.");
    const connected = report.providers.filter(row=>row.connected);
    const body = document.createDocumentFragment();
    body.append(el("h3","구독 한도"));
    if (connected.length) body.append(...connected.map(quotaCard));
    else body.append(el("p","사용할 AI를 연결하면 구독 한도를 확인할 수 있습니다.","usage-detail"));

    const rows = report.providers.filter(row => row.workspace && (row.connected || row.workspace.calls > 0));
    const total = rows.reduce((sum,{workspace}) => {
      for (const k of ["calls","measuredCalls","inputTokens","outputTokens"]) sum[k] += workspace[k] || 0;
      return sum;
    },{calls:0,measuredCalls:0,inputTokens:0,outputTokens:0});
    body.append(el("h3","이 작업실의 사용량"));
    const first = rows.map(row => Date.parse(row.workspace.since)).filter(Number.isFinite).sort((a,b)=>a-b)[0];
    const period = first === undefined ? "계측 시작 후" : time(first) + "부터";
    body.append(el("p", period + " 이 작업실에서 기록한 호출입니다. 입력 토큰은 캐시 사용분을 포함합니다.", "usage-detail"));
    if (rows.length) {
      body.append(workspaceCard("전체", total));
      for (const row of rows) body.append(workspaceCard(row.label, row.workspace));
    } else body.append(el("p","아직 기록된 호출이 없습니다.","usage-detail"));
    content.replaceChildren(body);
    const checked = time(report.checkedAt);
    document.getElementById("usage-checked").textContent = checked ? "확인 " + checked : "";
  }
  async function refresh() {
    if (loading) return;
    loading = true;
    refreshButton.disabled = true; content.setAttribute("aria-busy","true");
    feedback("usage-feedback","연결된 AI에서 사용량을 확인하고 있어요.");
    try { render(await api("/api/usage")); feedback("usage-feedback"); }
    catch (error) { feedback("usage-feedback",error.message,true); }
    finally { loading = false; refreshButton.disabled = false; content.setAttribute("aria-busy","false"); }
  }
  refreshButton.addEventListener("click", refresh);
  return {refresh};
}
