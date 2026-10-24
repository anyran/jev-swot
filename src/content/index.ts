import { elementFromRect, extractFromElement } from "./extract";
import { ResultOverlay } from "./overlay";
import { isSelectionShortcut } from "./shortcut";
import type { ViewportSnapshot } from "./viewport-snapshot";
import { captureScrollingPage } from "./scroll-capture";
import { currentPageQuestions } from "./whole-page";
import { PageResultsOverlay } from "./page-results";
import { CONTEXT_REFRESH_MESSAGE, disconnectWorkerPort, extensionContextAvailable, runtimeErrorMessage, sendWorkerMessage } from "./runtime";
import type { ExtractedQuestion, PersistentSettings, ProbabilityResult, RuntimeProgressMessage, WorkerResponse } from "../shared/types";

function initializeContent() {
  const context = globalThis as typeof globalThis & { __jevSwotContent?: { active: () => boolean; dispose: () => void } };
  if (context.__jevSwotContent?.active()) return;
  try { context.__jevSwotContent?.dispose(); } catch { /* Replace a stale page instance locally. */ }
  async function getSettings(): Promise<PersistentSettings> {
    const response = await sendWorkerMessage({ type: "GET_SETTINGS" }) as { ok?: boolean; settings?: PersistentSettings };
    if (!response?.ok || !response.settings) throw new Error("无法读取扩展设置");
    return response.settings;
  }

  let selecting = false;
  let selectionBox: HTMLDivElement | null = null;
  let selectionSurface: HTMLDivElement | null = null;
  let previousFocus: HTMLElement | null = null;
  let start = { x: 0, y: 0 };
  let previousCursor = "";
  const overlay = new ResultOverlay(analyze, explain, directAnswer, cancelActive, loadDetails);
  let analysisSequence = 0;
  let activeRequestId: string | undefined;
  let activeScrollCapture: AbortController | undefined;
  let explanationPort: chrome.runtime.Port | undefined;
  const wholePageQuestions = new WeakSet<ExtractedQuestion>();
  const wholePageSnapshots = new WeakMap<ExtractedQuestion, ViewportSnapshot>();
  let domBatch: { results: PageResultsOverlay; requests: Map<string, number>; cancelled: boolean } | undefined;
  let selectionCaptureAuthorized = false;
  let disabledForSite: boolean | undefined;
  let disabledStateReady = refreshDisabledState();
  const onRuntimeMessage = (message: { type?: string; settings?: PersistentSettings } | RuntimeProgressMessage, _sender: chrome.runtime.MessageSender, sendResponse: (response: unknown) => void) => {
    if (message.type === "PING") { sendResponse({ ok: true }); return false; }
    if (message.type === "START_PAGE_SCAN") {
      if (window !== window.top) { sendResponse({ ok: false, message: "请在主网页启动识别。" }); return false; }
      void whenSiteEnabled(() => { void analyzeWholePage(); }).then(ok => sendResponse({ ok, message: ok ? undefined : "当前网站已禁用或扩展暂时不可用，请查看页面提示。" }));
      return true;
    }
    if (message.type === "SETTINGS_CHANGED" && "settings" in message && message.settings) {
      disabledStateReady = Promise.resolve(applyDisabledState(message.settings));
      return false;
    }
    if (message.type === "START_SELECTION") {
      void whenSiteEnabled(() => {
        selectionCaptureAuthorized = true;
        startSelection();
      }).then(ok => sendResponse({ ok: ok && selecting, message: ok ? undefined : "当前网站已禁用或扩展暂时不可用，请查看页面提示。" }));
      return true;
    }
    if (message.type === "ANALYZE_PROGRESS" && "requestId" in message) {
      if (message.requestId === activeRequestId) overlay.progress(message.message);
      else {
        const row = domBatch?.requests.get(message.requestId);
        if (row != null) domBatch?.results.setProgress(row, message.message);
      }
    }
  };
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  function onDoubleClick(event: MouseEvent) {
    // Do not intercept while the disabled-site setting is still loading.  A
    // sensitive site must remain untouched unless we have confirmed it is
    // enabled for this extension.
    if (!event.altKey || isEditable(event.target) || isExtensionNode(event.target) || disabledForSite !== false) return;
    // Cancel the page's double-click action synchronously; the settings check
    // below may need to await storage, which is too late for preventDefault.
    event.preventDefault(); event.stopPropagation();
    void whenSiteEnabled(() => window === window.top ? analyzeWholePage() : requestTopPageScan());
  }
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && activeScrollCapture) { event.preventDefault(); overlay.dismiss(); return; }
    // Chrome may leave a suggested command unassigned when Ctrl/Command+Shift+Y
    // conflicts with the browser or another extension.  Once this content
    // script is present (persistent optional page access or an activeTab
    // injection), keep the same gesture as a reliable in-page fallback.
    if (!isSelectionShortcut(event) || isEditable(event.target) || isExtensionNode(event.target) || disabledForSite !== false) return;
    event.preventDefault(); event.stopPropagation();
    void whenSiteEnabled(() => { selectionCaptureAuthorized = true; startSelection(); });
  }
  document.addEventListener("dblclick", onDoubleClick, true);
  document.addEventListener("keydown", onKeyDown, true);
  context.__jevSwotContent = {
    active: extensionContextAvailable,
    dispose: () => {
      if (selecting) cleanup();
      overlay.dismiss();
      document.removeEventListener("dblclick", onDoubleClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
      try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch { /* Old Chrome context may be invalid. */ }
    }
  };

  function startSelection() {
    if (selecting && selectionSurface?.isConnected) return;
    if (selecting) cleanup();
    overlay.dismiss();
    selecting = true;
    previousCursor = document.documentElement.style.cursor;
    document.documentElement.style.cursor = "crosshair";
    selectionSurface = document.createElement("div");
    selectionSurface.dataset.jevSwotRoot = "selection-surface";
    selectionSurface.tabIndex = -1;
    Object.assign(selectionSurface.style, { position: "fixed", inset: "0", zIndex: "2147483646", background: "transparent", cursor: "crosshair", touchAction: "none" });
    document.documentElement.append(selectionSurface);
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    selectionSurface.focus({ preventScroll: true });
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", cancelOnEscape, true);
  }
  function down(event: PointerEvent) {
    if (event.button !== 0 || isEditable(event.target) || (isExtensionNode(event.target) && event.target !== selectionSurface)) return; event.preventDefault(); start = { x: event.clientX, y: event.clientY };
    selectionBox = document.createElement("div"); selectionBox.dataset.jevSwotRoot = "selection";
    Object.assign(selectionBox.style, { position: "fixed", zIndex: "2147483646", border: "2px solid #3b82f6", background: "#3b82f622", pointerEvents: "none" });
    document.documentElement.append(selectionBox); document.addEventListener("pointermove", move, true); document.addEventListener("pointerup", up, true);
  }
  function move(event: PointerEvent) { if (!selectionBox) return; const x = Math.min(start.x, event.clientX), y = Math.min(start.y, event.clientY); Object.assign(selectionBox.style, { left: `${x}px`, top: `${y}px`, width: `${Math.abs(event.clientX-start.x)}px`, height: `${Math.abs(event.clientY-start.y)}px` }); }
  function up(event: PointerEvent) {
    const rect = { x: Math.min(start.x, event.clientX), y: Math.min(start.y, event.clientY), width: Math.abs(event.clientX-start.x), height: Math.abs(event.clientY-start.y) };
    const captureAuthorized = selectionCaptureAuthorized;
    selectionCaptureAuthorized = false;
    cleanup(); if (rect.width < 10 || rect.height < 10) return;
    const q = extractFromElement(elementFromRect(rect), rect); analyze(q, undefined, captureAuthorized);
  }
  function cancelOnEscape(event: KeyboardEvent) { if (event.key === "Escape") { selectionCaptureAuthorized = false; cleanup(); } }
  function cleanup() { selecting = false; selectionBox?.remove(); selectionBox = null; selectionSurface?.remove(); selectionSurface = null; document.documentElement.style.cursor = previousCursor; previousCursor = ""; if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true }); previousFocus = null; document.removeEventListener("pointerdown", down, true); document.removeEventListener("pointermove", move, true); document.removeEventListener("pointerup", up, true); document.removeEventListener("keydown", cancelOnEscape, true); }
  function analyzeWholePage() {
    if (selecting) cleanup();
    selectionCaptureAuthorized = false;
    const questions = currentPageQuestions();
    if (questions.length > 1) { analyzeDomQuestions(questions); return; }
    const question = questions[0];
    if (question.warnings.includes("INCOMPLETE_OPTIONS")) wholePageQuestions.add(question);
    return analyze(question, undefined, true);
  }
  function analyzeDomQuestions(questions: ExtractedQuestion[]) {
    overlay.dismiss();
    const batch = { results: undefined as unknown as PageResultsOverlay, requests: new Map<string, number>(), cancelled: false };
    const stop = () => {
      batch.cancelled = true;
      for (const requestId of batch.requests.keys()) void sendWorkerMessage({ type: "CANCEL", requestId }).catch(() => undefined);
      batch.requests.clear();
      if (domBatch === batch) domBatch = undefined;
    };
    const run = async (index: number) => {
      if (batch.cancelled) return;
      const requestId = crypto.randomUUID();
      batch.requests.set(requestId, index);
      batch.results.setProgress(index, "正在分析文本题…");
      const response = await sendWorkerMessage({ type: "ANALYZE", requestId, question: questions[index], captureAuthorized: false }).catch(error => ({ ok: false, code: "UNEXPECTED", message: runtimeErrorMessage(error), recoverable: true })) as WorkerResponse;
      batch.requests.delete(requestId);
      if (!batch.cancelled) batch.results.setResult(index, response);
    };
    batch.results = new PageResultsOverlay(questions, () => {
      void (async () => {
        for (let index = 0; index < questions.length && !batch.cancelled; index++) await run(index);
        if (!batch.cancelled) batch.results.finishScan();
      })();
    }, index => { void run(index); }, stop, index => {
      const item = batch.results.itemAt(index);
      if (item?.response) overlay.showExisting(item.question, item.response);
    }, stop);
    domBatch = batch;
    batch.results.start();
  }
  function requestTopPageScan() {
    void sendWorkerMessage({ type: "START_TOP_PAGE_SCAN" }).catch(() => undefined);
  }
  async function analyze(question: ExtractedQuestion, visionConsent?: "allow" | "deny", captureAuthorized = false, rememberVisionConsent = false) {
    cancelActive(); const sequence = ++analysisSequence, requestId = crypto.randomUUID(); activeRequestId = requestId; overlay.loading(question, captureAuthorized, visionConsent);
    let response: WorkerResponse;
    try {
      let snapshot = wholePageSnapshots.get(question);
      if (wholePageQuestions.has(question) && !snapshot) {
        const controller = new AbortController();
        activeScrollCapture = controller;
        try { snapshot = await captureScrollingPage(sendWorkerMessage, () => overlay.suspend(), controller.signal); }
        finally { if (activeScrollCapture === controller) activeScrollCapture = undefined; }
        if (sequence !== analysisSequence) return;
        wholePageSnapshots.set(question, snapshot);
        question.sourceRect = snapshot.rect;
      }
      if (sequence !== analysisSequence) return;
      response = await sendWorkerMessage({ type: "ANALYZE", requestId, question, screenshot: snapshot?.imageDataUrl, screenshotTiles: snapshot?.tiles, devicePixelRatio: snapshot?.devicePixelRatio ?? window.devicePixelRatio, visionConsent, rememberVisionConsent, captureAuthorized });
    } catch (error) {
      response = { ok: false, code: "UNEXPECTED", message: runtimeErrorMessage(error), recoverable: true };
    }
    if (sequence === analysisSequence) { activeRequestId = undefined; overlay.show(response); }
  }
  function explain(question: ExtractedQuestion, probability: ProbabilityResult) {
    disconnectWorkerPort(explanationPort); explanationPort = undefined; overlay.explanation("");
    let port: chrome.runtime.Port | undefined;
    try {
      if (!extensionContextAvailable()) throw new Error(CONTEXT_REFRESH_MESSAGE);
      port = chrome.runtime.connect({ name: "jev-swot-explanation" });
      explanationPort = port;
      port.onMessage.addListener((message: { type: string; chunk?: string; message?: string }) => {
        if (message.type === "chunk") overlay.explanationChunk(message.chunk ?? "");
        if (message.type === "error") overlay.explanation(`解析失败：${message.message ?? "未知错误"}`);
        if (message.type === "done" || message.type === "error") { disconnectWorkerPort(port); if (explanationPort === port) explanationPort = undefined; }
      });
      port.onDisconnect.addListener(() => {
        if (explanationPort !== port) return;
        explanationPort = undefined;
        overlay.explanation(extensionContextAvailable() ? "解析请求中断，未收到完整结果，请重试。" : CONTEXT_REFRESH_MESSAGE);
      });
      port.postMessage({ question, probability });
    } catch (error) {
      disconnectWorkerPort(port); explanationPort = undefined;
      overlay.explanation(runtimeErrorMessage(error, "解析请求失败，请重试。"));
    }
  }
  function directAnswer(question: ExtractedQuestion) {
    cancelActive();
    const sequence = ++analysisSequence, requestId = crypto.randomUUID();
    activeRequestId = requestId;
    overlay.directLoading(question);
    void sendWorkerMessage({ type: "DIRECT_ANSWER", requestId, question }).then((response: WorkerResponse) => {
      if (sequence === analysisSequence) { activeRequestId = undefined; overlay.show(response); }
    }).catch((error: unknown) => {
      if (sequence === analysisSequence) { activeRequestId = undefined; overlay.show({ ok: false, code: "DIRECT_ANSWER_FAILED", message: runtimeErrorMessage(error, "普通模型答题失败，请重试。"), recoverable: true, question }); }
    });
  }
  function loadDetails(detailToken: string) {
    cancelActive();
    const sequence = ++analysisSequence, requestId = crypto.randomUUID();
    activeRequestId = requestId;
    overlay.detailsLoading();
    void sendWorkerMessage({ type: "LOAD_DETAILS", requestId, detailToken }).then((response: WorkerResponse) => {
      if (sequence === analysisSequence) { activeRequestId = undefined; overlay.showDetails(response); }
    }).catch((error: unknown) => {
      if (sequence === analysisSequence) { activeRequestId = undefined; overlay.showDetails({ ok: false, code: "DETAILS_FAILED", message: runtimeErrorMessage(error, "题目详情识别失败，请重试。"), recoverable: true }); }
    });
  }
  function cancelActive() {
    analysisSequence++;
    activeScrollCapture?.abort(); activeScrollCapture = undefined;
    domBatch?.results.dismiss();
    if (activeRequestId) { void sendWorkerMessage({ type: "CANCEL", requestId: activeRequestId }).catch(() => undefined); activeRequestId = undefined; }
    disconnectWorkerPort(explanationPort); explanationPort = undefined;
  }
  function isEditable(target: EventTarget | null) { return target instanceof Element && (!!target.closest("input,textarea,select,[contenteditable]:not([contenteditable=false])") || document.designMode === "on"); }
  function isExtensionNode(target: EventTarget | null) { return target instanceof Element && !!target.closest("[data-jev-swot-root]"); }
  async function refreshDisabledState() {
    try {
      applyDisabledState(await getSettings());
    } catch {
      // Fail closed if storage is unavailable.  A transient settings failure
      // must not enable page interception or screenshot analysis by accident.
      stopForDisabledSite();
      disabledForSite = undefined;
    }
  }
  function applyDisabledState(settings: PersistentSettings) {
    overlay.setHintStyle(settings.hintStyle);
    const host = location.hostname.toLowerCase();
    disabledForSite = settings.disabledHosts.some((entry) => host === entry || host.endsWith(`.${entry}`));
    if (disabledForSite) stopForDisabledSite();
  }
  function stopForDisabledSite() {
    disabledForSite = true;
    selectionCaptureAuthorized = false;
    if (selecting) cleanup();
    overlay.dismiss();
  }
  async function whenSiteEnabled(action: () => void): Promise<boolean> {
    await disabledStateReady;
    const showUnavailable = (message: string) => {
      selectionCaptureAuthorized = false;
      if (selecting) cleanup();
      cancelActive();
      overlay.show({ ok: false, code: "EXTENSION_CONTEXT_INVALIDATED", message, recoverable: true });
    };
    if (!extensionContextAvailable()) { showUnavailable(CONTEXT_REFRESH_MESSAGE); return false; }
    try {
      // A stale runtime may retain its id after reload. An actual message probe
      // is required before starting work from that page's old content script.
      applyDisabledState(await getSettings());
    } catch (error) {
      showUnavailable(runtimeErrorMessage(error));
      return false;
    }
    if (disabledForSite) return false;
    try { await action(); return true; }
    catch (error) { showUnavailable(runtimeErrorMessage(error)); return false; }
  }

}
initializeContent();
