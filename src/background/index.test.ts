import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type ExtractedQuestion, type WorkerRequest } from "../shared/types";
import { DetailCache } from "./detail-cache";
import { getSettings, getSecrets } from "../shared/storage";
import { answerWithLlm, answerWithRawText, answerWithVision, recognizeWithVision, structureOcrText } from "../core/llm";
import { askJev } from "../core/typesafe";

vi.mock("../shared/storage", async original => ({
  ...await original<typeof import("../shared/storage")>(),
  getSettings: vi.fn(), getSecrets: vi.fn(), setSecrets: vi.fn(),
  getVisionUploadOrigins: vi.fn(async () => [])
}));
vi.mock("../core/llm", async original => ({
  ...await original<typeof import("../core/llm")>(),
  answerWithLlm: vi.fn(), answerWithRawText: vi.fn(), answerWithVision: vi.fn(), recognizeWithVision: vi.fn(), structureOcrText: vi.fn()
}));
vi.mock("../core/typesafe", () => ({ askJev: vi.fn() }));

const event = () => ({ addListener: vi.fn() });
let handle: typeof import("./index").handle;
let attachOcrRects: typeof import("./index").attachOcrRects;
const sender = { tab: { id: 1, windowId: 1, url: "https://exam.example/question" }, frameId: 0 } as chrome.runtime.MessageSender;
const question: ExtractedQuestion = { source: "dom", questionType: "single", stem: "哪个数字是偶数？", options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }], sourceRect: { x: 0, y: 0, width: 100, height: 100 }, warnings: [], recognitionConfidence: 1 };
const answer = { answerOptionIds: [], answerLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "低", model: "test" };
const incomplete = { ...question, stem: "", options: [], warnings: ["INCOMPLETE_OPTIONS"] } as ExtractedQuestion;
beforeAll(async () => {
  vi.stubGlobal("chrome", {
    storage: { session: { setAccessLevel: vi.fn(async () => {}), clear: vi.fn() }, local: { setAccessLevel: vi.fn(async () => {}) }, onChanged: event() },
    permissions: { onAdded: event(), onRemoved: event(), contains: vi.fn(async () => false) },
    scripting: { unregisterContentScripts: vi.fn() }, commands: { onCommand: event() }, action: { onClicked: event() },
    runtime: { onMessage: event(), onConnect: event(), sendMessage: vi.fn() },
    offscreen: { hasDocument: vi.fn(async () => true) },
    tabs: { sendMessage: vi.fn(async () => {}), captureVisibleTab: vi.fn(), query: vi.fn(async () => [{ id: 1 }]) }
  });
  ({ handle, attachOcrRects } = await import("./index"));
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSettings).mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
  vi.mocked(getSecrets).mockResolvedValue({ llmApiKey: "key" });
});
afterEach(async () => { await handle({ type: "CLEAR_SESSION" }, sender); vi.restoreAllMocks(); });

describe("background analysis routing", () => {
  it("does not manufacture a browser grant when forwarding an iframe page gesture", async () => {
    expect(await handle({ type: "START_TOP_PAGE_SCAN" }, { ...sender, frameId: 2 })).toMatchObject({ ok: true });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, { type: "START_PAGE_SCAN", captureAuthorized: false }, { frameId: 0 });
  });
  it("turns Chrome's native screenshot rejection into an actionable shortcut error", async () => {
    vi.mocked(chrome.tabs.captureVisibleTab).mockRejectedValueOnce(new Error("Either <all_urls> or activeTab permission is required"));
    const response = await handle({ type: "CAPTURE_VISIBLE_TAB" }, sender);
    expect(response).toMatchObject({ ok: false, code: "CAPTURE_REQUIRES_SHORTCUT", message: expect.stringContaining("Alt + Shift + X") });
    expect(answerWithLlm).not.toHaveBeenCalled();
    expect(answerWithVision).not.toHaveBeenCalled();
  });
  it("does not highlight short options by substring or reuse ambiguous OCR rows", () => {
    const q = structuredClone(question);
    const boxes = ["题干中包含 3 和 4", "A. 3", "B. 4", "B. 4"].map((text, index) => ({ text, x: 0, y: index * 30, width: 100, height: 20, confidence: .9 }));
    attachOcrRects(q, boxes, question.sourceRect, 100, 100);
    expect(q.options[0].sourceRect).toMatchObject({ y: 30 });
    expect(q.options[1].sourceRect).toBeUndefined();
  });
  it("answers complete DOM questions without touching capture or offscreen", async () => {
    vi.mocked(answerWithLlm).mockResolvedValue(answer);
    expect(await handle({ type: "ANALYZE", requestId: "dom", question, captureAuthorized: true }, sender)).toMatchObject({ ok: true, question, directAnswer: answer });
    expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  });
  it("checks site and upload consent before capturing or sending image data", async () => {
    const request: WorkerRequest = { type: "ANALYZE", requestId: "visual", question: incomplete, captureAuthorized: true };
    expect(await handle(request, sender)).toMatchObject({ ok: false, code: "VISION_CONSENT_REQUIRED" });
    vi.mocked(getSettings).mockResolvedValue({ ...DEFAULT_SETTINGS, disabledHosts: ["exam.example"] });
    expect(await handle(request, sender)).toMatchObject({ ok: false, code: "SITE_DISABLED" });
    expect(chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(askJev).not.toHaveBeenCalled();
  });
  it.each(["vision", "ocr"] as const)("returns an answer with an explicit unavailable-detail reason for an oversized %s capture", async kind => {
    vi.spyOn(DetailCache.prototype, "add").mockReturnValueOnce(undefined);
    vi.mocked(answerWithRawText).mockResolvedValue(answer);
    vi.mocked(answerWithVision).mockResolvedValue({ ...answer, answerOptionLabels: ["B"] });
    vi.mocked(chrome.runtime.sendMessage).mockImplementation(async (request: unknown) => (request as WorkerRequest).type === "CROP_IMAGE"
      ? { ok: true, imageDataUrl: "data:image/png;base64,pixels", width: 100, height: 100 }
      : { ok: true, text: "哪个数字是偶数？\nA. 3\nB. 4", confidence: .95, boxes: [] });
    const response = await handle({ type: "ANALYZE", requestId: "large", question: incomplete, screenshot: "pixels", captureAuthorized: true, visionConsent: kind === "vision" ? "allow" : "deny" }, sender);
    expect(response).toMatchObject({ ok: true, directAnswer: { answerLabels: ["B"] }, detailsUnavailableReason: expect.stringContaining("超过详情缓存容量") });
    expect(response.ok && response.detailToken).toBeUndefined();
    expect(response.ok && response.diagnostic).toBeUndefined();
    expect(response.question).toBeUndefined();
    expect(structureOcrText).not.toHaveBeenCalled();
    expect(recognizeWithVision).not.toHaveBeenCalled();
  });
  it("defers actual OCR structure extraction until LOAD_DETAILS and consumes the token", async () => {
    vi.mocked(answerWithRawText).mockResolvedValue(answer);
    const boxes = ["哪个数字是偶数？", "A. 3", "B. 4"].map((text, index) => ({ text, x: 0, y: index * 30, width: 100, height: 20, confidence: .95 }));
    vi.mocked(chrome.runtime.sendMessage).mockImplementation(async (request: unknown) => (request as WorkerRequest).type === "CROP_IMAGE"
      ? { ok: true, imageDataUrl: "data:image/png;base64,AA==", width: 100, height: 100 }
      : { ok: true, text: boxes.map(box => box.text).join("\n"), confidence: .95, boxes });
    const response = await handle({ type: "ANALYZE", requestId: "ocr", question: incomplete, screenshot: "data:image/png;base64,AA==", captureAuthorized: true, visionConsent: "deny" }, sender);
    expect(response).toMatchObject({ ok: true, directAnswer: answer, detailToken: expect.any(String) });
    expect(response.question).toBeUndefined();
    expect(structureOcrText).not.toHaveBeenCalled();
    if (!response.ok || !response.detailToken) throw new Error("missing token");
    vi.mocked(structureOcrText).mockResolvedValue({ questionType: "single", stem: question.stem, options: question.options, context: "", visualDependency: false, visualDependencyReason: "", ignoredText: "", stemLineIds: ["line_1"], optionLineIds: ["line_2", "line_3"], ignoredLineIds: [] });
    const details = await handle({ type: "LOAD_DETAILS", requestId: "details", detailToken: response.detailToken }, sender);
    expect(details).toMatchObject({ ok: true, question: { stem: question.stem }, directAnswer: { answerOptionIds: ["option_2"] } });
    expect(structureOcrText).toHaveBeenCalledOnce();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(1, expect.objectContaining({ type: "ANALYZE_PROGRESS", requestId: "details", stage: "details-ocr" }));
    expect(await handle({ type: "LOAD_DETAILS", requestId: "again", detailToken: response.detailToken }, sender)).toMatchObject({ ok: false, code: "DETAILS_EXPIRED" });
    expect(recognizeWithVision).not.toHaveBeenCalled();
  });
});
