import { SnapshotCache } from "./snapshot-cache";
import { CaptureLayout } from "./capture-layout";
import { elementFromRect, extractFromElement } from "./extract";
import { ResultOverlay } from "./overlay";
import { isSelectionShortcut } from "./shortcut";
import { captureViewportSnapshot, viewportQuestion, SnapshotCaptureError } from "./viewport-snapshot";
import { requiresRecognitionFallback } from "../core/question";
import { captureScrollingPage } from "./scroll-capture";
import { questionCaptureElement, scanPageQuestions } from "./whole-page";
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
  const imageCache = new SnapshotCache();
  const overlay = new ResultOverlay(retryAnalysis, explain, directAnswer, () => { cancelActive(); imageCache.clear(); }, loadDetails);
  let analysisSequence = 0;
  let activeRequestId: string | undefined;
  let activeScrollCapture: AbortController | undefined;
  let activePageScan: AbortController | undefined;
  let explanationPort: chrome.runtime.Port | undefined;
  const wholePageQuestions = new WeakSet<ExtractedQuestion>();
  const seenSnapshots = new WeakSet<ExtractedQuestion>();
  const captureSources = new WeakMap<ExtractedQuestion, ExtractedQuestion>();
  let domBatch: { results: PageResultsOverlay; requests: Map<string, number>; captures: Map<number, AbortController>; cancelled: boolean } | undefined;
  let selectionCaptureAuthorized = false;
  let browserCaptureAuthorized = false;
  let disabledForSite: boolean | undefined;
  let disabledStateReady = refreshDisabledState();
  const onRuntimeMessage = (message: { type?: string; settings?: PersistentSettings; captureAuthorized?: boolean } | RuntimeProgressMessage, _sender: chrome.runtime.MessageSender, sendResponse: (response: unknown) => void) => {
    if (message.type === "PING") { sendResponse({ ok: true }); return false; }
    if (message.type === "START_PAGE_SCAN") {
      if (window !== window.top) { sendResponse({ ok: false, message: "请在主网页启动识别。" }); return false; }
      void whenSiteEnabled(() => {
        // Browser commands grant activeTab; a forwarded iframe gesture does not.
        if ("captureAuthorized" in message && message.captureAuthorized === true) browserCaptureAuthorized = true;
        void analyzeWholePage(browserCaptureAuthorized);
      }).then(ok => sendResponse({ ok, message: ok ? undefined : "当前网站已禁用或扩展暂时不可用，请查看页面提示。" }));
      return true;
    }
    if (message.type === "SETTINGS_CHANGED" && "settings" in message && message.settings) {
      disabledStateReady = Promise.resolve(applyDisabledState(message.settings));
      return false;
    }
    if (message.type === "START_SELECTION") {
      void whenSiteEnabled(() => {
        if ("captureAuthorized" in message && message.captureAuthorized === true) browserCaptureAuthorized = true;
        selectionCaptureAuthorized = browserCaptureAuthorized;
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
    void whenSiteEnabled(() => window === window.top ? analyzeWholePage(browserCaptureAuthorized) : requestTopPageScan());
  }
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && (domBatch?.captures.size || domBatch?.requests.size)) { event.preventDefault(); domBatch.results.cancel(); return; }
    if (event.key === "Escape" && (activeScrollCapture || activePageScan || activeRequestId)) { event.preventDefault(); overlay.dismiss(); return; }
    // Chrome may leave a suggested command unassigned when Ctrl/Command+Shift+Y
    // conflicts with the browser or another extension.  Once this content
    // script is present (persistent optional page access or an activeTab
    // injection), keep the same gesture as a reliable in-page fallback.
    if (!isSelectionShortcut(event) || isEditable(event.target) || isExtensionNode(event.target) || disabledForSite !== false) return;
    event.preventDefault(); event.stopPropagation();
    void whenSiteEnabled(() => { selectionCaptureAuthorized = browserCaptureAuthorized; startSelection(); });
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
  async function analyzeWholePage(captureAuthorized: boolean) {
    if (selecting) cleanup();
    selectionCaptureAuthorized = false;
    cancelActive();
    imageCache.clear();
    const controller = new AbortController(); activePageScan = controller;
    overlay.loading(viewportQuestion(), captureAuthorized);
    let questions: ExtractedQuestion[];
    try { questions = await scanPageQuestions(controller.signal); }
    catch { return; }
    finally { if (activePageScan === controller) activePageScan = undefined; }
    if (controller.signal.aborted) return;
    if (questions.length > 1) { analyzeDomQuestions(questions, captureAuthorized); return; }
    const question = questions[0];
    if (question.warnings.includes("INCOMPLETE_OPTIONS")) wholePageQuestions.add(question);
    return analyze(question, undefined, captureAuthorized);
  }
  function analyzeDomQuestions(questions: ExtractedQuestion[], captureAuthorized: boolean) {
    overlay.dismiss();
    const layout = new CaptureLayout();
    const batch = { inFlight: new Set<number>(), results: undefined as unknown as PageResultsOverlay, requests: new Map<string, number>(), captures: new Map<number, AbortController>(), cancelled: false };
    const stop = () => {
      batch.cancelled = true;
      layout.dispose();
      questions.forEach(question => imageCache.delete(question));
      waiting.splice(0).forEach(resolve => resolve(false));
      batch.captures.forEach(controller => controller.abort());
      for (const requestId of batch.requests.keys()) void sendWorkerMessage({ type: "CANCEL", requestId }).catch(() => undefined);
      batch.requests.clear();
      if (domBatch === batch) domBatch = undefined;
    };
    let running = false;
    const waiting: Array<(start: boolean) => void> = [];
    const acquire = () => {
      if (!running) { running = true; return Promise.resolve(true); }
      return new Promise<boolean>(resolve => waiting.push(resolve));
    };
    const release = () => { const next = waiting.shift(); if (next) next(!batch.cancelled); else running = false; };
    const choices = new Map<number, { visionConsent: "allow" | "deny"; rememberVisionConsent: boolean }>();
    const run = async (index: number, visionConsent?: "allow" | "deny", rememberVisionConsent = false) => {
      if (batch.cancelled || batch.results.itemAt(index)?.state === "skipped" || batch.inFlight.has(index)) return;
      if (visionConsent) choices.set(index, { visionConsent, rememberVisionConsent: visionConsent === "allow" && rememberVisionConsent });
      batch.inFlight.add(index);
      // Queued retries retain only their index; acquire pixels after the slot.
      batch.results.setProgress(index, "等待处理这道题…");
      if (!await acquire()) { batch.inFlight.delete(index); return; }
      if (batch.cancelled || batch.results.itemAt(index)?.state === "skipped") { batch.inFlight.delete(index); release(); return; }
      const requestId = crypto.randomUUID();
      batch.requests.set(requestId, index);
      batch.results.setProgress(index, "正在分析这道题…");
      const question = batch.results.itemAt(index).question;
      let response: WorkerResponse;
      const original = questions[index];
      let snapshot = imageCache.get(original)?.snapshot;
      try {
        if (!snapshot && seenSnapshots.has(original) && requiresRecognitionFallback(question)) throw releasedSnapshot();
        if (!snapshot && requiresRecognitionFallback(question)) {
          const controller = new AbortController(); batch.captures.set(index, controller);
          try { snapshot = await captureScrollingPage(sendWorkerMessage, () => batch.results.suspend(), controller.signal, questionCaptureElement(original) ?? questionCaptureElement(question), layout); }
          finally { batch.captures.delete(index); }
          if (snapshot.pageRect) { question.sourceRect = snapshot.pageRect; question.sourceClipRect = snapshot.pageClipRect; question.coordinateSpace = "document"; }
          else { question.sourceRect = snapshot.rect; question.coordinateSpace = undefined; }
          if (batch.cancelled) return;
          seenSnapshots.add(original);
          imageCache.put(original, { snapshot });
        }
        if (snapshot) imageCache.alias(original, question);
        if (batch.cancelled) return;
        response = await sendWorkerMessage({ type: "ANALYZE", requestId, question, captureAuthorized: captureAuthorized || !!snapshot,
          screenshot: snapshot?.imageDataUrl, screenshotTiles: snapshot?.tiles, screenshotRect: snapshot?.pageRect ? snapshot.rect : undefined, devicePixelRatio: snapshot?.devicePixelRatio ?? window.devicePixelRatio, ...choices.get(index) });
      } catch (error) { response = analysisFailure(error); }
      finally { batch.requests.delete(requestId); batch.inFlight.delete(index); release(); }
      if (!batch.cancelled) {
        const { preview, ...result } = response;
        if (snapshot || preview) imageCache.put(original, { snapshot, preview });
        if (response.question) { captureSources.set(response.question, original); imageCache.alias(original, response.question); if (seenSnapshots.has(original)) seenSnapshots.add(response.question); }
        batch.results.setResult(index, result);
      }
    };
    batch.results = new PageResultsOverlay(questions, () => {
      void (async () => {
        for (let index = 0; index < questions.length && !batch.cancelled; index++) await run(index);
        if (!batch.cancelled) batch.results.finishScan();
      })();
    }, (index, consent, rememberSite) => {
      if (batch.cancelled || batch.inFlight.has(index)) return;
      batch.results.prepareRetry(index);
      // An explicit retry can capture again, with the old upload choice cleared.
      // A late allow/deny click must never authorize a different fresh image.
      if (consent === "retry" && !imageCache.get(questions[index])?.snapshot) {
        seenSnapshots.delete(questions[index]); choices.delete(index);
      }
      void run(index, consent === "retry" ? undefined : consent, rememberSite);
    }, stop, index => {
      const item = batch.results.itemAt(index);
      if (item?.response) {
        const retained = imageCache.get(questions[index]);
        overlay.showExisting(item.question, { ...item.response, preview: retained?.preview }, captureAuthorized || !!retained?.snapshot);
      }
    }, stop, undefined, () => {
      batch.results.dismiss();
      void whenSiteEnabled(() => { selectionCaptureAuthorized = captureAuthorized; startSelection(); });
    });
    domBatch = batch;
    batch.results.start();
  }
  function requestTopPageScan() {
    void sendWorkerMessage({ type: "START_TOP_PAGE_SCAN" }).catch(() => undefined);
  }
  function retryAnalysis(question: ExtractedQuestion, visionConsent?: "allow" | "deny", captureAuthorized = false, rememberSite = false) {
    if (visionConsent === undefined && !imageCache.get(question)?.snapshot) seenSnapshots.delete(question);
    return analyze(question, visionConsent, captureAuthorized, rememberSite);
  }
  async function analyze(question: ExtractedQuestion, visionConsent?: "allow" | "deny", captureAuthorized = false, rememberVisionConsent = false) {
    const retained = imageCache.get(question);
    cancelActive();
    if (retained) imageCache.put(question, retained);
    const sequence = ++analysisSequence, requestId = crypto.randomUUID(); activeRequestId = requestId; overlay.loading(question, captureAuthorized, visionConsent);
    let response: WorkerResponse;
    let snapshot = retained?.snapshot;
    const source = captureSources.get(question) ?? question;
    const captureElement = questionCaptureElement(source) ?? questionCaptureElement(question);
    try {
      if (!snapshot && seenSnapshots.has(question) && requiresRecognitionFallback(question)) throw releasedSnapshot();
      if (!snapshot && requiresRecognitionFallback(question) && (wholePageQuestions.has(source) || captureElement)) {
        const controller = new AbortController();
        activeScrollCapture = controller;
        try { snapshot = await captureScrollingPage(sendWorkerMessage, () => overlay.suspend(), controller.signal, captureElement); }
        finally { if (activeScrollCapture === controller) activeScrollCapture = undefined; }
        if (sequence !== analysisSequence) return;
        seenSnapshots.add(question); imageCache.put(question, { snapshot });
        question.sourceRect = snapshot.pageRect ?? snapshot.rect;
        question.sourceClipRect = snapshot.pageClipRect;
        question.coordinateSpace = snapshot.pageRect ? "document" : undefined;
      } else if (!snapshot && requiresRecognitionFallback(question)) {
        snapshot = await captureViewportSnapshot(sendWorkerMessage, () => overlay.suspend());
        if (sequence !== analysisSequence) return;
        seenSnapshots.add(question); imageCache.put(question, { snapshot });
      }
      if (sequence !== analysisSequence) return;
      response = await sendWorkerMessage({ type: "ANALYZE", requestId, question, screenshot: snapshot?.imageDataUrl, screenshotTiles: snapshot?.tiles, screenshotRect: snapshot?.pageRect ? snapshot.rect : undefined, devicePixelRatio: snapshot?.devicePixelRatio ?? window.devicePixelRatio, visionConsent, rememberVisionConsent, captureAuthorized: captureAuthorized || !!snapshot });
    } catch (error) {
      response = analysisFailure(error);
    }
    if (sequence === analysisSequence) {
      if (snapshot || response.preview) imageCache.put(question, { snapshot, preview: response.preview });
      if (response.question) { captureSources.set(response.question, source); imageCache.alias(question, response.question); if (seenSnapshots.has(question)) seenSnapshots.add(response.question); }
      activeRequestId = undefined; overlay.show(response);
    }
  }
  function releasedSnapshot() {
    return new SnapshotCaptureError("SNAPSHOT_RELEASED", "这道题的原截图已过期或因缓存容量限制被释放，尚未上传新的截图。可重新尝试以再次截图并确认授权；素材过大时请框选较小范围或手工输入题目。");
  }
  function analysisFailure(error: unknown): WorkerResponse {
    return { ok: false, code: error instanceof SnapshotCaptureError ? error.code : "UNEXPECTED", message: runtimeErrorMessage(error), recoverable: true };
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
    activePageScan?.abort(); activePageScan = undefined;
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
