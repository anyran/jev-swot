import { askJev } from "../core/typesafe";
import { AnswerConsistencyError, LlmError, LlmOutputError, LlmTimeoutError, answerWithLlm, answerWithRawText, answerWithVision, directAnswerFromLabels, recognizeWithVision, streamExplanation, structureOcrText } from "../core/llm";
import { groupOcrBoxes, hasQuestionTextConflict, parseOptionLine, parseQuestionText, requiresRecognitionFallback, sanitizeDomQuestion, validateQuestion } from "../core/question";
import { hasOcrBoundaryEvidence, hasStructuredQuestionFields, normalizeParsed } from "../core/recognition";
import { getSecrets, getSettings, getVisionUploadOrigins, setSecrets, setVisionUploadOrigin, websiteOrigin } from "../shared/storage";
import type { AnalysisProgressStage, DirectAnswerResult, ExtractedQuestion, OcrTextBox, RecognitionPreview, VisionImage, WorkerRequest, WorkerResponse } from "../shared/types";
import { activateCurrentTab, type ActivationType } from "./activation";
import { whileWorkerActive } from "./keep-alive";
import { testModelConnections } from "./connection-tests";
import { DetailCache } from "./detail-cache";

const activeRequests = new Map<string, AbortController>();
type PendingDetails = {
  kind: "vision" | "ocr";
  imageDataUrl: string;
  visionImages?: VisionImage[];
  width: number;
  height: number;
  baseQuestion: ExtractedQuestion;
  directAnswer: DirectAnswerResult;
  ocrText?: string;
  ocrBoxes?: OcrTextBox[];
};
const pendingDetails = new DetailCache<PendingDetails>();
const PAGE_ORIGINS = ["http://*/*", "https://*/*"] as const;
const CONTENT_SCRIPT_ID = "jev-swot-content";

// Keep session secrets confined to trusted extension contexts.  Content
// scripts do not need API keys; making the access level explicit protects
// against accidental exposure if a future content-script path reads storage.
void Promise.all([
  chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
  chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
]).catch(() => undefined);

void syncPersistentContentScript();
chrome.permissions.onAdded.addListener((permissions) => {
  if (permissions.origins?.some((origin) => PAGE_ORIGINS.includes(origin as typeof PAGE_ORIGINS[number]))) void registerPersistentContentScript();
});
chrome.permissions.onRemoved.addListener((permissions) => {
  if (permissions.origins?.some((origin) => PAGE_ORIGINS.includes(origin as typeof PAGE_ORIGINS[number]))) void unregisterPersistentContentScript();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes.settings) return;
  void getSettings().then((settings) => chrome.tabs.query({}).then((tabs) => Promise.all(tabs
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => tab.id != null)
    .map((tab) => notifyTabFrames(tab.id, settings)))))
    .catch(() => undefined);
});

async function notifyTabFrames(tabId: number, settings: Awaited<ReturnType<typeof getSettings>>) {
  let frameIds = [0];
  try {
    const frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => true });
    frameIds = frames.map(({ frameId }) => frameId);
  } catch { /* Restricted tabs still get the best-effort main-frame update. */ }
  await Promise.all(frameIds.map((frameId) => chrome.tabs.sendMessage(tabId, { type: "SETTINGS_CHANGED", settings }, { frameId }).catch(() => undefined)));
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === "select-question" || command === "select-question-alt") await startSelection(tab);
  if (command === "capture-page") await startSelection(tab, "START_PAGE_SCAN");
});
chrome.action.onClicked.addListener(async (tab) => {
  await startSelection(tab);
});

async function startSelection(tab?: chrome.tabs.Tab, type: ActivationType = "START_SELECTION"): Promise<void> {
  try {
    await activateCurrentTab(type, tab);
    await chrome.action.setBadgeText({ text: "" });
    await chrome.action.setTitle({ title: "框选并分析题目" });
  } catch (error) {
    const message = messageOf(error);
    await Promise.allSettled([
      chrome.action.setBadgeText({ text: "!" }),
      chrome.action.setTitle({ title: `无法启动：${message}` })
    ]);
  }
}

async function syncPersistentContentScript(): Promise<void> {
  try {
    const granted = await chrome.permissions.contains({ origins: [...PAGE_ORIGINS] });
    if (granted) await registerPersistentContentScript();
    else await unregisterPersistentContentScript();
  } catch {
    // Optional page access may not be available until the user grants it.
  }
}

async function registerPersistentContentScript(): Promise<void> {
  try {
    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [CONTENT_SCRIPT_ID] });
    const supportsOriginFallback = Number(navigator.userAgent.match(/(?:Chrome|Chromium)\/(\d+)/)?.[1] ?? 0) >= 119;
    const frameOptions = supportsOriginFallback ? { allFrames: true, matchOriginAsFallback: true } : { allFrames: true };
    if (registered.length) {
      // This script used to be registered for the main frame only. Upgrade an
      // existing persistent registration in place so users who already granted
      // optional page access can invoke the top-page entry from subframes and
      // receive settings broadcasts after the extension update.
      if (registered[0].allFrames !== true || (supportsOriginFallback && registered[0].matchOriginAsFallback !== true)) {
        await chrome.scripting.updateContentScripts([{
          id: CONTENT_SCRIPT_ID,
          matches: [...PAGE_ORIGINS],
          js: ["assets/content.js"],
          runAt: "document_idle",
          persistAcrossSessions: true,
          ...frameOptions
        }]);
      }
      return;
    }
    await chrome.scripting.registerContentScripts([{
      id: CONTENT_SCRIPT_ID,
      matches: [...PAGE_ORIGINS],
      js: ["assets/content.js"],
      runAt: "document_idle",
      ...frameOptions,
      persistAcrossSessions: true
    }]);
  } catch {
    // Registration can race with a service-worker restart or permission grant.
  }
}

async function unregisterPersistentContentScript(): Promise<void> {
  try { await chrome.scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] }); }
  catch { /* It is fine when no persistent script is registered. */ }
}

chrome.runtime.onMessage.addListener((request: WorkerRequest, sender, sendResponse) => {
  if (request.type === "OCR" || request.type === "CROP_IMAGE" || request.type === "CANCEL_OCR" || request.type === "STITCH_SCROLL_IMAGES") return false;
  void whileWorkerActive(() => handle(request, sender)).then(sendResponse).catch((error: unknown) => sendResponse(failure(error)));
  return true;
});
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "jev-swot-explanation") return;
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener((message: { question: ExtractedQuestion; probability: import("../shared/types").ProbabilityResult }) => {
    void whileWorkerActive(async () => {
      const settings = await getSettings(), secrets = await getSecrets();
      const host = safeHostname(port.sender?.tab?.url ?? port.sender?.url ?? "");
      if (hostDisabled(host, settings.disabledHosts)) { port.postMessage({ type: "error", message: "做题 Jev 已在此站点禁用。" }); return; }
      if (!secrets.llmApiKey) throw new Error("请先在设置页填写普通模型 API Key。");
      await streamExplanation(message.question, message.probability, settings.llm, secrets.llmApiKey, (chunk) => port.postMessage({ type: "chunk", chunk }), controller.signal);
      port.postMessage({ type: "done" });
    }).catch((error: unknown) => { if (!controller.signal.aborted) port.postMessage({ type: "error", message: error instanceof Error ? error.message : "解析失败" }); });
  });
});

export async function handle(request: Exclude<WorkerRequest, { type: "OCR" | "CROP_IMAGE" | "CANCEL_OCR" | "STITCH_SCROLL_IMAGES" }>, sender: chrome.runtime.MessageSender): Promise<WorkerResponse> {
  if (request.type === "START_TOP_PAGE_SCAN") {
    if (sender.tab?.id == null) return { ok: false, code: "FRAME_SCAN_UNAVAILABLE", message: "无法确认当前网页标签页。", recoverable: true };
    if (sender.frameId !== 0) {
      try { await chrome.tabs.sendMessage(sender.tab.id, { type: "START_PAGE_SCAN", captureAuthorized: false }, { frameId: 0 }); }
      catch { return { ok: false, code: "FRAME_SCAN_UNAVAILABLE", message: "无法在主网页中启动整页扫描。", recoverable: true }; }
    }
    return { ok: true };
  }
  if (request.type === "CANCEL") {
    activeRequests.get(request.requestId)?.abort();
    void chrome.runtime.sendMessage({ type: "CANCEL_OCR", requestId: request.requestId }).catch(() => undefined);
    activeRequests.delete(request.requestId);
    return { ok: true };
  }
  if (request.type === "CLEAR_SESSION") { await chrome.storage.session.clear(); pendingDetails.clear(); return { ok: true }; }
  if (request.type === "CLEAR_API_KEYS") { await chrome.storage.session.clear(); await chrome.storage.local.set({ savedSecrets: {} }); pendingDetails.clear(); return { ok: true }; }
  if (request.type === "RELEASE_OCR") {
    if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument();
    return { ok: true };
  }
  if (request.type === "GET_SETTINGS") return { ok: true, settings: await getSettings() };
  if (request.type === "REVOKE_VISION_SITE") {
    if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(""))) return { ok: false, code: "INVALID_CONSENT_REQUEST", message: "请在扩展设置页管理网站授权。", recoverable: true };
    await setVisionUploadOrigin(request.origin, false);
    return { ok: true };
  }

  const settings = await getSettings();
  const secrets = await getSecrets();
  if (request.type === "STITCH_SCROLL_CAPTURE") {
    if (hostDisabled(safeHostname(sender.tab?.url ?? sender.url ?? ""), settings.disabledHosts)) return { ok: false, code: "SITE_DISABLED", message: "该网站已禁用。", recoverable: true };
    await ensureOffscreen();
    return await chrome.runtime.sendMessage({ ...request, type: "STITCH_SCROLL_IMAGES" });
  }
  if (request.type === "CAPTURE_VISIBLE_TAB") {
    const tab = sender.tab;
    if (tab?.id == null || tab.windowId == null || !tab.url) return { ok: false, code: "PAGE_CAPTURE_UNAVAILABLE", message: "无法确认当前网页标签页，未截取页面。", recoverable: true };
    try {
      const pageUrl = new URL(tab.url);
      if (pageUrl.protocol === "file:") {
        const allowed = await chrome.extension.isAllowedFileSchemeAccess().catch(() => false);
        if (!allowed) {
          return {
            ok: false,
            code: "PAGE_CAPTURE_UNAVAILABLE",
            message: "本地文件需要先在 chrome://extensions 的做题 Jev 详情中开启“允许访问文件网址”，然后刷新本地测试页。",
            recoverable: true
          };
        }
      } else if (pageUrl.protocol === "http:" || pageUrl.protocol === "https:") {
        // HTTP(S) capture permission is supplied by the user gesture.
      } else {
        throw new Error("unsupported scheme");
      }
    } catch {
      return { ok: false, code: "PAGE_CAPTURE_UNAVAILABLE", message: "此浏览器页面不支持整页识别。", recoverable: true };
    }
    if (hostDisabled(new URL(tab.url).hostname, settings.disabledHosts)) return { ok: false, code: "SITE_DISABLED", message: "做题 Jev 已在此站点禁用。", recoverable: true };
    const activeTabs = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    if (activeTabs[0]?.id !== tab.id) return { ok: false, code: "PAGE_NOT_ACTIVE", message: "请保持当前网页标签页处于前台后重试。", recoverable: true };
    try {
      const imageDataUrl = await capture(tab.windowId);
      const afterCapture = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (afterCapture[0]?.id !== tab.id) return { ok: false, code: "PAGE_NOT_ACTIVE", message: "截图期间标签页已切换，请回到题目页重试。", recoverable: true };
      return { ok: true, imageDataUrl };
    }
    catch (error) {
      const reason = messageOf(error);
      const message = tab.url.startsWith("file:")
        ? "本地文件截图失败；请确认扩展详情中的“允许访问文件网址”已开启，并重新加载本地测试页后重试。"
        : /<all_urls>|activeTab/i.test(reason)
        ? "请按整页截图快捷键 Alt + Shift + X（macOS：Command + Shift + X）识别当前画面，浏览器会同时授予本次截图权限。"
        : `浏览器拒绝截取当前网页（${reason}）；请确认网页访问权限已启用后重试。`;
      return { ok: false, code: /<all_urls>|activeTab/i.test(reason) ? "CAPTURE_REQUIRES_SHORTCUT" : "PAGE_CAPTURE_UNAVAILABLE", message, recoverable: true };
    }
  }
  if (request.type === "TEST_CONNECTIONS") {
    const diagnostic = await testModelConnections(settings, secrets, request.imageDataUrl,
      (vision, structured) => cacheCapabilities(settings.llm, vision, structured));
    return { ok: true, diagnostic };
  }
  if (request.type === "LOAD_DETAILS") {
    const host = safeHostname(sender.tab?.url ?? sender.url ?? "");
    if (hostDisabled(host, settings.disabledHosts)) return { ok: false, code: "SITE_DISABLED", message: "做题 Jev 已在此站点禁用。", recoverable: true };
    const pending = pendingDetails.get(request.detailToken);
    if (!pending) {
      pendingDetails.delete(request.detailToken);
      return { ok: false, code: "DETAILS_EXPIRED", message: "识别详情已过期或因缓存容量限制被回收，请重新分析题目。", recoverable: true };
    }
    if (!secrets.llmApiKey) return { ok: false, code: "LLM_KEY_MISSING", message: "请先在设置页填写普通模型 API Key，才能读取题干和候选项详情。", recoverable: true };
    const controller = new AbortController(); activeRequests.set(request.requestId, controller);
    try {
      const capabilities = currentCapabilities(settings.llm, secrets);
      const llm = effectiveLlm(settings.llm, capabilities);
      let question: ExtractedQuestion;
      let preview: RecognitionPreview;
      if (pending.kind === "vision") {
        sendProgress(sender, request.requestId, "details-vision", "正在识别详情中的题干和候选项…");
        const parsed = await recognizeWithVision(pending.visionImages ?? pending.imageDataUrl, llm, secrets.llmApiKey, controller.signal);
        await cacheCapabilities(settings.llm, "supported", parsed.structuredOutputDetected);
        if (!hasStructuredQuestionFields(parsed)) throw new LlmError("视觉模型没有返回完整题目结构。", undefined, false, false);
        question = normalizeParsed(parsed, pending.baseQuestion, "vision", 0.9);
        preview = { imageDataUrl: pending.imageDataUrl, width: pending.width, height: pending.height, boxes: [], excludedText: parsed.ignoredText?.trim() || undefined };
      } else {
        sendProgress(sender, request.requestId, "details-ocr", "正在按 OCR 行证据整理题干和候选项…");
        const ocrBoxes = pending.ocrBoxes ?? [];
        const structured = await structureOcrText(pending.ocrText ?? "", llm, secrets.llmApiKey, controller.signal, ocrBoxes);
        await cacheCapabilities(settings.llm, undefined, structured.structuredOutputDetected);
        question = normalizeParsed(structured, pending.baseQuestion, "local-ocr", pending.baseQuestion.recognitionConfidence, ocrBoxes, { width: pending.width, height: pending.height });
        if (!hasStructuredQuestionFields(structured, true) || !hasOcrBoundaryEvidence(structured, ocrBoxes)) question.warnings = [...new Set([...question.warnings, "STRUCTURE_REVIEW_REQUIRED"])] as ExtractedQuestion["warnings"];
        attachOcrRects(question, ocrBoxes, pending.baseQuestion.sourceRect, pending.width, pending.height);
        preview = { imageDataUrl: pending.imageDataUrl, width: pending.width, height: pending.height, boxes: ocrBoxes, excludedText: structured.ignoredText?.trim() || undefined };
      }
      const directAnswer = remapDirectAnswer(question, pending.directAnswer);
      pendingDetails.delete(request.detailToken);
      return { ok: true, question, directAnswer, preview };
    } catch (error) {
      return { ok: false, code: controller.signal.aborted ? "CANCELLED" : error instanceof LlmTimeoutError ? "MODEL_TIMEOUT" : "DETAILS_FAILED", message: controller.signal.aborted ? "已取消详情识别。" : messageOf(error), recoverable: true };
    } finally { activeRequests.delete(request.requestId); }
  }
  if (request.type === "DIRECT_ANSWER") {
    const host = safeHostname(sender.tab?.url ?? sender.url ?? "");
    if (hostDisabled(host, settings.disabledHosts)) {
      return { ok: false, code: "SITE_DISABLED", message: "做题 Jev 已在此站点禁用。", recoverable: true };
    }
    if (!secrets.llmApiKey) return { ok: false, code: "LLM_KEY_MISSING", message: "请先在设置页填写普通模型 API Key。", recoverable: true, question: request.question };
    const errors = validateQuestion(request.question);
    if (errors.length) return { ok: false, code: "QUESTION_INCOMPLETE", message: `${errors.join("；")}。请先在覆盖层中校正题目。`, recoverable: true, question: request.question };
    if (request.question.warnings.includes("VISION_MODEL_REQUIRED") || request.question.warnings.includes("DOM_OCR_CONFLICT") || request.question.warnings.includes("STRUCTURE_REVIEW_REQUIRED")) {
      return { ok: false, code: "QUESTION_REVIEW_REQUIRED", message: "这道题仍需要视觉语义或结构校正，请先完成校正后再让普通模型作答。", recoverable: true, question: request.question };
    }
    const controller = new AbortController(); activeRequests.set(request.requestId, controller);
    try {
      const directAnswer = await answerConfirmedQuestion(request.question, settings, secrets, controller.signal);
      return { ok: true, question: request.question, directAnswer };
    } catch (error) {
      return { ok: false, code: controller.signal.aborted ? "CANCELLED" : error instanceof LlmTimeoutError ? "MODEL_TIMEOUT" : "DIRECT_ANSWER_FAILED", message: controller.signal.aborted ? "已取消普通模型答题。" : messageOf(error), recoverable: true, question: request.question };
    } finally { activeRequests.delete(request.requestId); }
  }
  const host = safeHostname(sender.tab?.url ?? sender.url ?? "");
  if (hostDisabled(host, settings.disabledHosts)) {
    return { ok: false, code: "SITE_DISABLED", message: "做题 Jev 已在此站点禁用。", recoverable: true };
  }
  const controller = new AbortController(); activeRequests.set(request.requestId, controller);
  let question = sanitizeDomQuestion(request.question);
  let preview: RecognitionPreview | undefined;
  try {
    if (requiresRecognitionFallback(question)) {
      if (!request.captureAuthorized) return { ok: false, code: "CAPTURE_REQUIRES_SHORTCUT", message: "这道题需要浏览器截图权限。请按 Alt + Shift + X（macOS：Command + Shift + X），或点击扩展图标后框选题目。", recoverable: true };
      const capabilities = currentCapabilities(settings.llm, secrets);
      const canUseVision = !!secrets.llmApiKey && settings.llm.vision !== "unsupported" && (settings.llm.vision === "supported" || capabilities.visionDetected !== "unsupported");
      const origin = websiteOrigin(sender.tab?.url);
      if (request.visionConsent === "allow" && request.rememberVisionConsent) {
        if (!origin) return { ok: false, code: "INVALID_CONSENT_REQUEST", message: "无法确认当前网站，未保存上传授权。", recoverable: true };
        await setVisionUploadOrigin(origin, true);
      }
      const websiteAllowed = !!origin && (await getVisionUploadOrigins()).includes(origin);
      if (canUseVision && settings.confirmVisionUpload && !request.visionConsent && !websiteAllowed) {
        return { ok: false, code: "VISION_CONSENT_REQUIRED", message: "DOM 无法完整提取这道题。是否允许将这道题的截图发送给你配置的视觉模型？", recoverable: true };
      }
      sendProgress(sender, request.requestId, "capture", "正在准备题目截图…");
      let screenshot: string;
      try { screenshot = request.screenshot ?? await capture(sender.tab?.windowId); }
      catch (error) { throw new CaptureError("无法从当前页面读取截图。请确认当前网页权限已启用，或重新使用框选快捷键选择题目。", error); }
      const recognized = await recognizeFallback(question, screenshot, request.devicePixelRatio ?? 1, settings, secrets, request.requestId, controller.signal, request.visionConsent !== "deny", (stage, message) => sendProgress(sender, request.requestId, stage, message), request.screenshotRect, request.screenshotTiles);
      question = recognized.question; preview = recognized.preview;
      if (recognized.directAnswer) {
        return { ok: true, directAnswer: recognized.directAnswer, detailToken: recognized.detailToken, detailsUnavailableReason: recognized.detailsUnavailableReason, diagnostic: recognized.diagnostic };
      }
    }
    if (question.warnings.includes("STRUCTURE_REVIEW_REQUIRED")) {
      return { ok: false, code: "STRUCTURE_REVIEW_REQUIRED", message: "普通模型未完成题目结构化。请在覆盖层中确认题干和选项，排除答案、解析或页面结果文字后再重试。", recoverable: true, question, preview };
    }
    const errors = validateQuestion(question);
    if (question.source === "dom" && question.questionType === "unknown" && !question.warnings.length && errors.length === 1 && secrets.llmApiKey) {
      // Text can be complete without native radio/checkbox controls. Let the
      // ordinary model answer that text; keep JEV's type confirmation intact.
      const directAnswer = await answerConfirmedQuestion(question, settings, secrets, controller.signal);
      return { ok: true, question, directAnswer, diagnostic: "文本题干和选项完整，已使用普通模型直接判断。" };
    }
    if (errors.length) return { ok: false, code: "QUESTION_INCOMPLETE", message: `${errors.join("；")}。请在覆盖层中校正后重试。`, recoverable: true, question, preview };
    if (question.source === "local-ocr" && question.recognitionConfidence < settings.ocrThreshold) {
      return { ok: false, code: "LOW_OCR_CONFIDENCE", message: `OCR 置信度 ${Math.round(question.recognitionConfidence * 100)}%，低于阈值。请校正后重试。`, recoverable: true, question, preview };
    }
    if (question.warnings.includes("DOM_OCR_CONFLICT")) {
      return { ok: false, code: "DOM_OCR_CONFLICT", message: "OCR 结果与网页文字明显冲突。请查看原图、校正识别结果后再重试。", recoverable: true, question, preview };
    }
    if (question.source === "local-ocr" && question.warnings.includes("VISION_MODEL_REQUIRED")) {
      return { ok: false, code: "VISION_MODEL_REQUIRED", message: "本题可能依赖图表、几何关系或其他视觉信息，本地 OCR 只能读取文字。请配置支持图像的模型，或在校正界面补充完整的图形描述。", recoverable: true, question, preview };
    }
    if (!secrets.typeSafeApiKey) {
      if (!secrets.llmApiKey) return { ok: false, code: "MODEL_KEYS_MISSING", message: "尚未配置 JEV 或普通模型 API Key。请在设置页至少配置一个模型后重试。", recoverable: true, question, preview };
      try {
        const directAnswer = await answerConfirmedQuestion(question, settings, secrets, controller.signal);
        return { ok: true, question, directAnswer, diagnostic: "未配置 JEV，已改用普通模型直接判断。", preview };
      } catch (error) {
        return { ok: false, code: controller.signal.aborted ? "CANCELLED" : error instanceof LlmTimeoutError ? "MODEL_TIMEOUT" : "DIRECT_ANSWER_FAILED", message: controller.signal.aborted ? "已取消普通模型答题。" : messageOf(error), recoverable: true, question, preview };
      }
    }
    sendProgress(sender, request.requestId, "jev", "正在请求 JEV 概率…");
    return { ok: true, question, probability: await askJev(question, secrets.typeSafeApiKey, controller.signal, settings.jev), preview };
  } catch (error) {
    return {
      ok: false,
      code: controller.signal.aborted ? "CANCELLED" : error instanceof CaptureError ? "CAPTURE_FAILED" : error instanceof LlmTimeoutError ? "MODEL_TIMEOUT" : error instanceof LlmError ? "MODEL_REQUEST_FAILED" : "ANALYSIS_FAILED",
      message: controller.signal.aborted ? "已取消当前识别。" : messageOf(error),
      recoverable: true,
      question,
      preview
    };
  } finally { activeRequests.delete(request.requestId); }
}

async function recognizeFallback(base: ExtractedQuestion, screenshot: string, devicePixelRatio: number, settings: Awaited<ReturnType<typeof getSettings>>, secrets: Awaited<ReturnType<typeof getSecrets>>, requestId: string, signal: AbortSignal, allowVision: boolean, progress: (stage: "vision" | "ocr-loading" | "ocr-running", message: string) => void, screenshotRect?: ExtractedQuestion["sourceRect"], screenshotTiles?: VisionImage[]): Promise<{ question: ExtractedQuestion; preview?: RecognitionPreview; directAnswer?: DirectAnswerResult; detailToken?: string; detailsUnavailableReason?: string; diagnostic?: string }> {
  await ensureOffscreen();
  // Long captures already contain native tiles. Their overview is for preview
  // only and must never be cropped or used as the recognition input.
  const cropped = screenshotTiles?.length
    ? { ok: true, imageDataUrl: screenshot, tiles: screenshotTiles, width: screenshotRect?.width ?? base.sourceRect.width, height: screenshotRect?.height ?? base.sourceRect.height }
    : await chrome.runtime.sendMessage({ type: "CROP_IMAGE", imageDataUrl: screenshot, rect: screenshotRect ?? base.sourceRect, devicePixelRatio });
  if (!cropped?.ok) throw new Error(cropped?.message ?? "截图裁切失败");
  if (signal.aborted) throw new Error("识别请求已取消。");
  const questionImage = cropped.imageDataUrl as string;
  const visionImages = (cropped.tiles ?? questionImage) as VisionImage[] | string;
  const capabilities = currentCapabilities(settings.llm, secrets);
  const llm = effectiveLlm(settings.llm, capabilities);
  let visionFallbackWarning: "VISION_MODEL_UNSUPPORTED" | "VISION_SERVICE_UNAVAILABLE" | undefined;
  if (settings.llm.vision === "unsupported" || capabilities.visionDetected === "unsupported") visionFallbackWarning = "VISION_MODEL_UNSUPPORTED";
  if (allowVision && secrets.llmApiKey && settings.llm.vision !== "unsupported" && (settings.llm.vision === "supported" || capabilities.visionDetected !== "unsupported")) {
    progress("vision", "正在让视觉模型直接判断可能答案…");
    try {
      const answer = await answerWithVision(visionImages, llm, secrets.llmApiKey, signal);
      await cacheCapabilities(settings.llm, "supported", answer.structuredOutputDetected);
      if (signal.aborted) throw new Error("识别请求已取消。");
      // The first visual request is intentionally answer-first.  It only
      // needs a reliable answer label and explanation; detailed question
      // boundaries are recognized lazily when the user opens the details.
      const directAnswer = answer;
      const details = rememberDetails({ kind: "vision", imageDataUrl: questionImage, visionImages: Array.isArray(visionImages) ? visionImages : undefined, width: cropped.width, height: cropped.height, baseQuestion: base, directAnswer });
      return { question: base, directAnswer, ...details, diagnostic: details.detailsUnavailableReason ? undefined : "视觉模型已直接判断答案；点击详情后再识别题干和候选项。" };
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof AnswerConsistencyError || error instanceof LlmOutputError || error instanceof LlmTimeoutError) throw error;
      if ((error as Error & { unsupportedVision?: boolean }).unsupportedVision) {
        await cacheCapabilities(settings.llm, "unsupported");
        visionFallbackWarning = "VISION_MODEL_UNSUPPORTED";
      } else visionFallbackWarning = "VISION_SERVICE_UNAVAILABLE";
    }
  }
  progress("ocr-loading", "正在加载本地 PP-OCRv5 模型…");
  progress("ocr-running", "正在本地 OCR 识别文字…");
  const ocr = await chrome.runtime.sendMessage({ type: "OCR", requestId, imageDataUrl: questionImage, tiles: screenshotTiles, rect: { x: 0, y: 0, width: cropped.width, height: cropped.height }, devicePixelRatio: 1, useWebGpu: settings.useWebGpu });
  if (!ocr?.ok) throw new Error(ocr?.message ?? "本地 OCR 失败");
  if (signal.aborted) throw new Error("识别请求已取消。");
  let parsed = parseQuestionText(ocr.text, base.sourceRect);
  if (parsed.questionType === "unknown" && base.questionType !== "unknown") parsed.questionType = base.questionType;
  parsed.coordinateSpace = base.coordinateSpace;
  parsed.sourceClipRect = base.sourceClipRect;
  parsed.context = base.context;
  parsed.visualDependency = base.visualDependency;
  parsed.visualDependencyReason = base.visualDependencyReason;
  parsed.recognitionConfidence = ocr.confidence;
  const inheritedWarnings = base.warnings.filter((warning) => warning !== "INCOMPLETE_OPTIONS");
  parsed.warnings = [...new Set([...inheritedWarnings, ...parsed.warnings, ...(ocr.warnings ?? []), ...(visionFallbackWarning ? [visionFallbackWarning] : [])])];
  const preview = { imageDataUrl: questionImage, width: cropped.width, height: cropped.height, boxes: (ocr.boxes ?? []) as OcrTextBox[] } satisfies RecognitionPreview;
  // Without JEV, the ordinary model receives the complete OCR text.  We do not
  // force a possibly-wrong stem/options split before asking for the answer;
  // details can perform that auditable split later on demand.
  if (!secrets.typeSafeApiKey && secrets.llmApiKey && !parsed.warnings.includes("VISION_MODEL_REQUIRED")) {
    const directAnswer = await answerWithRawText(ocr.text, llm, secrets.llmApiKey, signal);
    const details = rememberDetails({ kind: "ocr", imageDataUrl: questionImage, width: cropped.width, height: cropped.height, baseQuestion: parsed, directAnswer, ocrText: ocr.text, ocrBoxes: (ocr.boxes ?? []) as OcrTextBox[] });
    return { question: parsed, directAnswer, ...details, diagnostic: details.detailsUnavailableReason ? undefined : "未配置 JEV，已将 OCR 原文整体交给普通模型判断；点击详情后再拆分题干和候选项。" };
  }
  let excludedText = "";
  if (secrets.llmApiKey) {
    try {
      const structured = await structureOcrText(ocr.text, llm, secrets.llmApiKey, signal, ocr.boxes ?? []);
      await cacheCapabilities(settings.llm, undefined, structured.structuredOutputDetected);
      excludedText = typeof structured.ignoredText === "string" ? structured.ignoredText.trim() : "";
      parsed = normalizeParsed(structured, parsed, "local-ocr", ocr.confidence, ocr.boxes ?? [], { width: cropped.width, height: cropped.height });
      if (!hasStructuredQuestionFields(structured, true) || !hasOcrBoundaryEvidence(structured, ocr.boxes ?? [])) parsed.warnings.push("STRUCTURE_REVIEW_REQUIRED");
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof LlmOutputError) throw error;
      parsed.warnings.push("STRUCTURE_REVIEW_REQUIRED");
    }
  } else parsed.warnings.push("STRUCTURE_REVIEW_REQUIRED");
  if (hasQuestionTextConflict(base, parsed)) parsed.warnings.push("DOM_OCR_CONFLICT");
  parsed.warnings = [...new Set(parsed.warnings)];
  attachOcrRects(parsed, ocr.boxes ?? [], base.sourceRect, cropped.width, cropped.height);
  return { question: parsed, preview: { ...preview, excludedText: excludedText || undefined } };
}

async function answerConfirmedQuestion(question: ExtractedQuestion, settings: Awaited<ReturnType<typeof getSettings>>, secrets: Awaited<ReturnType<typeof getSecrets>>, signal?: AbortSignal): Promise<DirectAnswerResult> {
  if (!secrets.llmApiKey) throw new LlmError("请先在设置页填写普通模型 API Key。", undefined, false, false);
  const llm = effectiveLlm(settings.llm, currentCapabilities(settings.llm, secrets));
  const directAnswer = await answerWithLlm(question, llm, secrets.llmApiKey, signal);
  await cacheCapabilities(settings.llm, undefined, directAnswer.structuredOutputDetected);
  return directAnswer;
}

function rememberDetails(details: PendingDetails): { detailToken?: string; detailsUnavailableReason?: string } {
  const detailToken = pendingDetails.add(details);
  return detailToken ? { detailToken } : { detailsUnavailableReason: "本题截图素材超过详情缓存容量，无法自动加载题干和选项详情；当前答案和解析仍可查看。重新识别同一张大图不会解决此限制，可框选较小的题目区域。" };
}

function remapDirectAnswer(question: ExtractedQuestion, answer: DirectAnswerResult): DirectAnswerResult {
  try {
    return { ...directAnswerFromLabels(question, answer.answerLabels, answer.explanation, answer.knowledgePoints, answer.uncertainty, answer.model, answer.structuredOutputDetected), consistency: answer.consistency, reviewWarning: answer.reviewWarning };
  } catch {
    throw new AnswerConsistencyError("需复核：详情中的选项与答案无法对应，请校正题目后重新判断。");
  }
}

export function attachOcrRects(question: ExtractedQuestion, boxes: Array<{ x: number; y: number; width: number; height: number; text: string; confidence: number }>, sourceRect: ExtractedQuestion["sourceRect"], cropWidth: number, cropHeight: number) {
  const scaleX = sourceRect.width / Math.max(1, cropWidth), scaleY = sourceRect.height / Math.max(1, cropHeight);
  const normalized = (text: string) => text.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
  const lines = groupOcrBoxes(boxes);
  for (const option of question.options) {
    if (option.sourceRects) continue;
    const matches = lines.filter(line => {
      const parsed = parseOptionLine(line.text, 0);
      return parsed && normalized(parsed.label) === normalized(option.label) && normalized(parsed.text) === normalized(option.text);
    });
    // Ambiguous/partial OCR rows must not highlight an unrelated page region.
    if (matches.length !== 1) continue;
    const box = matches[0];
    option.confidence = box.confidence;
    option.sourceRect = { x: sourceRect.x + box.x * scaleX, y: sourceRect.y + box.y * scaleY, width: box.width * scaleX, height: box.height * scaleY };
  }
}

let nativeCaptureQueue = Promise.resolve();
let lastNativeCaptureAt = 0;
async function capture(windowId?: number): Promise<string> {
  const previous = nativeCaptureQueue;
  let release!: () => void;
  nativeCaptureQueue = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    const remaining = 550 - (Date.now() - lastNativeCaptureAt);
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
    lastNativeCaptureAt = Date.now();
    return await (windowId == null ? chrome.tabs.captureVisibleTab({ format: "png" }) : chrome.tabs.captureVisibleTab(windowId, { format: "png" }));
  } finally { release(); }
}
async function ensureOffscreen(): Promise<void> {
  if (await hasOffscreenDocument()) return;
  if (!offscreenCreation) offscreenCreation = (async () => {
    if (await hasOffscreenDocument()) return;
    await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: [chrome.offscreen.Reason.BLOBS], justification: "Crop screenshots and run local PP-OCRv5 inference without blocking the web page" });
  })().finally(() => { offscreenCreation = undefined; });
  await offscreenCreation;
}
async function hasOffscreenDocument(): Promise<boolean> {
  const offscreen = chrome.offscreen as typeof chrome.offscreen & { hasDocument?: () => Promise<boolean> };
  if (typeof offscreen.hasDocument === "function") return offscreen.hasDocument();
  const runtime = chrome.runtime as typeof chrome.runtime & {
    getContexts?: (filter: { contextTypes: string[]; documentUrls?: string[] }) => Promise<Array<unknown>>;
  };
  if (typeof runtime.getContexts === "function") {
    const contexts = await runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL("offscreen.html")] });
    return contexts.length > 0;
  }
  const workerClients = (globalThis as typeof globalThis & { clients?: { matchAll: () => Promise<Array<{ url?: string }>> } }).clients;
  if (!workerClients) return false;
  const clients = await workerClients.matchAll();
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  return clients.some((client) => client.url === offscreenUrl);
}
let offscreenCreation: Promise<void> | undefined;
function failure(error: unknown): WorkerResponse { return { ok: false, code: "UNEXPECTED", message: error instanceof Error ? error.message : "发生未知错误", recoverable: true }; }
function messageOf(error: unknown): string { return (error instanceof Error ? error.message : "未知错误").replace(/[\r\n]+/g, " ").slice(0, 180); }
class CaptureError extends Error {
  constructor(message: string, cause: unknown) { const detail = cause instanceof Error ? messageOf(cause) : ""; super(`${message}${detail && !message.includes(detail) ? `（${detail}）` : ""}`); this.name = "CaptureError"; }
}
function sendProgress(sender: chrome.runtime.MessageSender, requestId: string, stage: AnalysisProgressStage, message: string): void {
  if (sender.tab?.id == null) return;
  void chrome.tabs.sendMessage(sender.tab.id, { type: "ANALYZE_PROGRESS", requestId, stage, message }).catch(() => undefined);
}
function effectiveLlm(settings: import("../shared/types").LLMSettings, secrets: Awaited<ReturnType<typeof getSecrets>>) {
  const capabilities = currentCapabilities(settings, secrets);
  return settings.structuredOutput === "auto" && capabilities.structuredOutputDetected && capabilities.structuredOutputDetected !== "auto" ? { ...settings, structuredOutput: capabilities.structuredOutputDetected } : settings;
}
function capabilityKey(settings: import("../shared/types").LLMSettings): string { return `${settings.baseUrl.trim().replace(/\/$/, "")}|${settings.model.trim()}`; }
function hostDisabled(host: string, disabledHosts: string[]): boolean {
  return !!host && disabledHosts.some((entry) => host === entry || host.endsWith(`.${entry}`));
}
function safeHostname(value: string): string {
  try { return new URL(value).hostname; }
  catch { return ""; }
}
function currentCapabilities(settings: import("../shared/types").LLMSettings, secrets: Awaited<ReturnType<typeof getSecrets>>) {
  return secrets.capabilityKey === capabilityKey(settings) ? secrets : { ...secrets, visionDetected: undefined, structuredOutputDetected: undefined };
}
async function cacheCapabilities(settings: import("../shared/types").LLMSettings, vision?: "supported" | "unsupported", structuredOutput?: "supported" | "unsupported") {
  if (!vision && !structuredOutput) return;
  const latest = await getSecrets();
  const next = { ...latest, capabilityKey: capabilityKey(settings) };
  if (latest.capabilityKey !== next.capabilityKey) { delete next.visionDetected; delete next.structuredOutputDetected; }
  if (vision) next.visionDetected = vision;
  if (structuredOutput) next.structuredOutputDetected = structuredOutput;
  await setSecrets(next);
}
