import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scanPageQuestions, questionCaptureElement } from "./whole-page";
import { sendWorkerMessage } from "./runtime";
import { DEFAULT_SETTINGS, type ExtractedQuestion, type WorkerRequest, type WorkerResponse } from "../shared/types";

vi.mock("./whole-page", () => ({ scanPageQuestions: vi.fn(), questionCaptureElement: vi.fn() }));
vi.mock("./runtime", async original => ({
  ...await original<typeof import("./runtime")>(),
  sendWorkerMessage: vi.fn(), extensionContextAvailable: () => true
}));

const context = globalThis as typeof globalThis & { __jevSwotContent?: { dispose: () => void } };
const question: ExtractedQuestion = { source: "dom", questionType: "single", stem: "题目", options: [{ id: "option_1", label: "A", text: "1" }, { id: "option_2", label: "B", text: "2" }], sourceRect: { x: 0, y: 0, width: 100, height: 100 }, warnings: [], recognitionConfidence: 1 };
let roots: ShadowRoot[];
let listener: (message: { type: string; captureAuthorized?: boolean }, sender: chrome.runtime.MessageSender, response: (value: unknown) => void) => boolean | void;
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  roots = [];
  const attach = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function(this: Element, init) {
    const root = attach.call(this, init); roots.push(root); return root;
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  vi.stubGlobal("chrome", { runtime: { onMessage: { addListener: vi.fn(fn => { listener = fn; }), removeListener: vi.fn() } } });
  vi.mocked(scanPageQuestions).mockResolvedValue([question, { ...question, stem: "第二题" }]);
  vi.mocked(sendWorkerMessage).mockImplementation(async (request: WorkerRequest) => request.type === "GET_SETTINGS"
    ? { ok: true, settings: DEFAULT_SETTINGS }
    : { ok: false, code: "QUESTION_INCOMPLETE", message: "test", recoverable: true });
  await import("./index");
});
afterEach(() => {
  context.__jevSwotContent?.dispose();
  delete context.__jevSwotContent;
  document.querySelectorAll("[data-jev-swot-root]").forEach(node => node.remove());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("whole page orchestration", () => {
  it("preserves capture authorization for every DOM question in a triggered batch", async () => {
    await new Promise(resolve => listener({ type: "START_PAGE_SCAN", captureAuthorized: true }, {}, resolve));
    await vi.waitFor(() => expect(vi.mocked(sendWorkerMessage).mock.calls.filter(([request]) => request.type === "ANALYZE")).toHaveLength(2));
    const requests = vi.mocked(sendWorkerMessage).mock.calls.map(([request]) => request).filter(request => request.type === "ANALYZE");
    expect(requests.every(request => request.captureAuthorized)).toBe(true);
    expect(requests.map(request => request.question.stem)).toEqual(["题目", "第二题"]);
  });
  it("does not claim a browser grant for an Alt-double-click text batch", async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    document.body.dispatchEvent(new MouseEvent("dblclick", { altKey: true, bubbles: true }));
    await vi.waitFor(() => expect(analysisRequests()).toHaveLength(2));
    expect(analysisRequests().every(request => !request.captureAuthorized)).toBe(true);
  });
  it("preserves explicit absence of a browser grant for a forwarded frame gesture", async () => {
    await new Promise(resolve => listener({ type: "START_PAGE_SCAN", captureAuthorized: false }, {}, resolve));
    await vi.waitFor(() => expect(analysisRequests()).toHaveLength(2));
    expect(analysisRequests().every(request => !request.captureAuthorized)).toBe(true);
  });
  it.each(["allow", "deny"] as const)("forwards %s, remembers only approval, and reuses the first screenshot", async choice => {
    let captures = 0;
    const incomplete = { ...question, stem: "", options: [], warnings: ["INCOMPLETE_OPTIONS"] } as ExtractedQuestion;
    vi.mocked(sendWorkerMessage).mockImplementation(async request => {
      if (request.type === "GET_SETTINGS") return { ok: true, settings: DEFAULT_SETTINGS };
      if (request.type === "CAPTURE_VISIBLE_TAB") {
        captures++;
        expect((panel().host as HTMLElement).style.display).toBe("none");
        return { ok: true, imageDataUrl: "data:image/png;base64,original" };
      }
      if (request.type === "ANALYZE") {
        if (request.question.stem === "第二题") return failure();
        // New object each reply: subsequent retries must retain the original pixels.
        return { ...failure("VISION_CONSENT_REQUIRED"), question: { ...incomplete } };
      }
      return { ok: true };
    });
    await startBatch();
    const checkbox = panel().querySelector<HTMLInputElement>("[data-remember-site='0']")!;
    checkbox.checked = true; checkbox.dispatchEvent(new Event("change"));
    panel().querySelector<HTMLElement>(`[data-retry='0'][data-consent='${choice}']`)!.click();
    await vi.waitFor(() => expect(analysisRequests()).toHaveLength(3));
    expect(analysisRequests()[2]).toMatchObject({ visionConsent: choice, rememberVisionConsent: choice === "allow", screenshot: "data:image/png;base64,original" });
    await vi.waitFor(() => expect(panel().querySelector(`[data-retry='0'][data-consent='${choice}']`)).not.toBeNull());
    panel().querySelector<HTMLElement>(`[data-retry='0'][data-consent='${choice}']`)!.click();
    await vi.waitFor(() => expect(analysisRequests()).toHaveLength(4));
    expect(analysisRequests()[3].screenshot).toBe("data:image/png;base64,original");
    expect(captures).toBe(1);
  });
  it("lets a skipped row complete after the actual retry button is clicked", async () => {
    await startBatch();
    panel().querySelector<HTMLElement>("[data-skip='0']")!.click();
    expect(panel().querySelector("article")!.textContent).toContain("已跳过");
    vi.mocked(sendWorkerMessage).mockResolvedValue({ ok: true, directAnswer: answer });
    panel().querySelector<HTMLElement>("[data-retry='0']")!.click();
    await vi.waitFor(() => expect(panel().querySelector("article")!.textContent).toContain("可能答案：B"));
  });
  it("connects the failed-row selection button to a real selection surface", async () => {
    await startBatch();
    panel().querySelector<HTMLElement>("[data-select='0']")!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-jev-swot-root="selection-surface"]')).not.toBeNull());
    expect(panel().host.isConnected).toBe(false);
  });
  it("loads details from an actual answer-only batch response on demand", async () => {
    vi.mocked(sendWorkerMessage).mockImplementation(async request => request.type === "GET_SETTINGS"
      ? { ok: true, settings: DEFAULT_SETTINGS }
      : request.type === "LOAD_DETAILS" ? { ok: true, question, directAnswer: answer }
      : { ok: true, directAnswer: answer, detailToken: "batch-token" });
    await startBatch();
    panel().querySelector<HTMLElement>("[data-review='0']")!.click();
    const details = roots.find(root => (root.host as HTMLElement).dataset.jevSwotRoot === "true")!;
    details.querySelector<HTMLElement>('[data-action="toggle-details"]')!.click();
    await vi.waitFor(() => expect(details.querySelector(".recognized-question")).not.toBeNull());
    expect(sendWorkerMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "LOAD_DETAILS", detailToken: "batch-token" }));
  });
  it("preserves a native permission denial without sending an analysis or moving the page", async () => {
    vi.mocked(scanPageQuestions).mockResolvedValue([{ ...question, stem: "", options: [], warnings: ["INCOMPLETE_OPTIONS"] }]);
    vi.mocked(sendWorkerMessage).mockImplementation(async request => request.type === "GET_SETTINGS"
      ? { ok: true, settings: DEFAULT_SETTINGS }
      : { ok: false, code: "CAPTURE_REQUIRES_SHORTCUT", message: "请按 Alt + Shift + X", recoverable: true });
    const scroll = vi.spyOn(window, "scrollTo");
    await new Promise(resolve => listener({ type: "START_PAGE_SCAN", captureAuthorized: false }, {}, resolve));
    const details = roots.find(root => (root.host as HTMLElement).dataset.jevSwotRoot === "true")!;
    await vi.waitFor(() => expect(details.querySelector('[data-action="toggle-details"]')).not.toBeNull());
    details.querySelector<HTMLElement>('[data-action="toggle-details"]')!.click();
    expect(details.textContent).toContain("Alt + Shift + X");
    expect(analysisRequests()).toHaveLength(0);
    expect(scroll).not.toHaveBeenCalled();
  });
  it("does not scan or send questions on a disabled site", async () => {
    vi.mocked(sendWorkerMessage).mockResolvedValue({ ok: true, settings: { ...DEFAULT_SETTINGS, disabledHosts: [location.hostname] } });
    await new Promise(resolve => listener({ type: "START_PAGE_SCAN", captureAuthorized: true }, {}, resolve));
    expect(scanPageQuestions).not.toHaveBeenCalled();
    expect(vi.mocked(sendWorkerMessage).mock.calls.every(([request]) => request.type !== "ANALYZE")).toBe(true);
  });
});

const answer = { answerOptionIds: [], answerLabels: ["B"], explanation: "参考解析", knowledgePoints: [], uncertainty: "低", model: "test" };
function panel() { return roots.find(root => (root.host as HTMLElement).dataset.jevSwotRoot === "page-results")!; }
function failure(code = "QUESTION_INCOMPLETE"): WorkerResponse { return { ok: false, code, message: "test", recoverable: true }; }
function analysisRequests() { return vi.mocked(sendWorkerMessage).mock.calls.map(([request]) => request).filter(request => request.type === "ANALYZE"); }
async function startBatch() {
  await new Promise(resolve => listener({ type: "START_PAGE_SCAN", captureAuthorized: true }, {}, resolve));
  await vi.waitFor(() => expect(analysisRequests()).toHaveLength(2));
  await vi.waitFor(() => expect(panel().querySelectorAll("[data-review], [data-retry]").length).toBeGreaterThanOrEqual(2));
}


it("submits five independent questions and captures only the image question with its native crop and page geometry", async () => {
  const image = { ...question, stem: "图片题", options: [], warnings: ["INCOMPLETE_OPTIONS"] } as ExtractedQuestion;
  const target = document.createElement("section"); document.body.append(target);
  vi.mocked(scanPageQuestions).mockResolvedValue([question, { ...question, stem: "文本2" }, { ...question, stem: "文本3" }, image, { ...question, stem: "屏幕外文本" }]);
  vi.mocked(questionCaptureElement).mockImplementation(q => q === image ? target : undefined);
  const capture = vi.spyOn(await import("./scroll-capture"), "captureScrollingPage").mockResolvedValue({ imageDataUrl: "data:image/png;base64,cropped-question", rect: { x: 0, y: 0, width: 1400, height: 6000 }, pageRect: { x: 100, y: 1700, width: 700, height: 3000 }, pageClipRect: { x: 100, y: 1700, width: 700, height: 600 }, devicePixelRatio: 1 });
  await new Promise(resolve => listener({ type: "START_PAGE_SCAN", captureAuthorized: true }, {}, resolve));
  await vi.waitFor(() => expect(analysisRequests()).toHaveLength(5));
  expect(capture).toHaveBeenCalledOnce(); expect(capture.mock.calls[0][3]).toBe(target);
  expect(analysisRequests().filter(request => request.screenshot)).toHaveLength(1);
  expect(analysisRequests()[3]).toMatchObject({ screenshotRect: { x: 0, y: 0, width: 1400, height: 6000 }, devicePixelRatio: 1, question: { coordinateSpace: "document", sourceRect: { x: 100, y: 1700, width: 700, height: 3000 }, sourceClipRect: { x: 100, y: 1700, width: 700, height: 600 } } });
  target.remove();
});


it("cancels a batch with Escape while its model request is pending, without starting the next row", async () => {
  let resolveAnswer!: (value: WorkerResponse) => void;
  vi.mocked(sendWorkerMessage).mockImplementation(async request => request.type === "GET_SETTINGS" ? { ok: true, settings: DEFAULT_SETTINGS } : request.type === "ANALYZE" ? await new Promise<WorkerResponse>(resolve => { resolveAnswer = resolve; }) : { ok: true });
  await new Promise(resolve => listener({ type: "START_PAGE_SCAN", captureAuthorized: true }, {}, resolve));
  await vi.waitFor(() => expect(analysisRequests()).toHaveLength(1));
  const id = analysisRequests()[0].requestId;
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(sendWorkerMessage).toHaveBeenCalledWith({ type: "CANCEL", requestId: id });
  resolveAnswer({ ok: true, directAnswer: answer });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(analysisRequests()).toHaveLength(1); expect(panel().textContent).toContain("已取消");
  expect(panel().textContent).not.toContain("正在分析 ·"); expect(panel().querySelector('[data-action="cancel"]')).toBeNull();
});
it("requires a fresh consent decision after a screenshot is released", async () => {
  const image = { ...question, stem: "", options: [], warnings: ["INCOMPLETE_OPTIONS"] } as ExtractedQuestion;
  vi.mocked(scanPageQuestions).mockResolvedValue([image, question]);
  let captures = 0;
  vi.mocked(sendWorkerMessage).mockImplementation(async request => {
    if (request.type === "GET_SETTINGS") return { ok: true, settings: DEFAULT_SETTINGS };
    if (request.type === "CAPTURE_VISIBLE_TAB") return { ok: true, imageDataUrl: `data:image/png;base64,capture-${++captures}` };
    if (request.type === "ANALYZE") return failure("VISION_CONSENT_REQUIRED");
    return { ok: true };
  });
  const { SnapshotCache } = await import("./snapshot-cache");
  const get = vi.spyOn(SnapshotCache.prototype, "get");
  await startBatch(); (get.mock.contexts[0] as InstanceType<typeof SnapshotCache>).clear();
  panel().querySelector<HTMLElement>('[data-retry="0"][data-consent="allow"]')!.click();
  await vi.waitFor(() => expect(panel().textContent).toContain("已过期或因缓存容量限制"));
  expect(analysisRequests()).toHaveLength(2); expect(captures).toBe(1);
  panel().querySelector<HTMLElement>('[data-retry="0"][data-consent="retry"]')!.click();
  await vi.waitFor(() => expect(analysisRequests()).toHaveLength(3));
  expect(captures).toBe(2); expect(analysisRequests()[2]).toMatchObject({ screenshot: "data:image/png;base64,capture-2" });
  expect(analysisRequests()[2].visionConsent).toBeUndefined(); expect(analysisRequests()[2].rememberVisionConsent).toBeUndefined();
});
it("stores image previews in the bounded cache instead of retaining them in every batch result", async () => {
  const preview = { imageDataUrl: "data:image/png;base64,preview", width: 200, height: 100, boxes: [] };
  vi.mocked(sendWorkerMessage).mockImplementation(async request => request.type === "GET_SETTINGS" ? { ok: true, settings: DEFAULT_SETTINGS } : { ok: true, question, directAnswer: answer, preview });
  const { PageResultsOverlay } = await import("./page-results");
  const setResult = vi.spyOn(PageResultsOverlay.prototype, "setResult");
  await startBatch();
  expect(setResult.mock.calls.every(([, response]) => response.preview === undefined)).toBe(true);
  panel().querySelector<HTMLElement>('[data-review="0"]')!.click();
  const details = roots.find(root => (root.host as HTMLElement).dataset.jevSwotRoot === "true")!;
  details.querySelector<HTMLElement>('[data-action="toggle-details"]')!.click();
  details.querySelector<HTMLElement>('[data-action="edit"]')!.click();
  expect(details.querySelector(".preview-image img")?.getAttribute("src")).toBe(preview.imageDataUrl);
});


it("serializes retries and ignores duplicate clicks without retaining queued image payloads", async () => {
  await startBatch();
  let resolveAnswer!: (value: WorkerResponse) => void;
  vi.mocked(sendWorkerMessage).mockImplementation(async request => request.type === "ANALYZE" ? await new Promise<WorkerResponse>(resolve => { resolveAnswer = resolve; }) : { ok: true });
  const retryFirst = panel().querySelector<HTMLElement>('[data-retry="0"]')!;
  retryFirst.click(); retryFirst.click();
  await vi.waitFor(() => expect(analysisRequests()).toHaveLength(3));
  panel().querySelector<HTMLElement>('[data-retry="1"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0)); expect(analysisRequests()).toHaveLength(3);
  resolveAnswer({ ok: true, directAnswer: answer });
  await vi.waitFor(() => expect(analysisRequests()).toHaveLength(4));
  resolveAnswer({ ok: true, directAnswer: answer });
});

it("does not repopulate the cache when a viewport screenshot completes after cancellation", async () => {
  let resolveCapture!: (value: WorkerResponse) => void;
  vi.mocked(sendWorkerMessage).mockImplementation(async request => request.type === "GET_SETTINGS" ? { ok: true, settings: DEFAULT_SETTINGS }
    : request.type === "CAPTURE_VISIBLE_TAB" ? await new Promise<WorkerResponse>(resolve => { resolveCapture = resolve; }) : { ok: true });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => document.body });
  try {
    const { SnapshotCache } = await import("./snapshot-cache"), put = vi.spyOn(SnapshotCache.prototype, "put");
    await new Promise(resolve => listener({type:"START_SELECTION",captureAuthorized:true}, {}, resolve));
    const surface = document.querySelector('[data-jev-swot-root="selection-surface"]')!;
    surface.dispatchEvent(new MouseEvent("pointerdown",{button:0,clientX:10,clientY:10,bubbles:true}));
    document.dispatchEvent(new MouseEvent("pointerup",{button:0,clientX:210,clientY:210,bubbles:true}));
    await vi.waitFor(() => expect(resolveCapture).toBeTypeOf("function"));
    const overlay = roots.find(root => (root.host as HTMLElement).dataset.jevSwotRoot === "true")!;
    overlay.querySelector<HTMLElement>('[data-action="cancel"]')!.click();
    resolveCapture({ok:true,imageDataUrl:"data:image/png;base64,late"});
    await new Promise(resolve=>setTimeout(resolve,0));
    expect(put).not.toHaveBeenCalled(); expect(analysisRequests()).toHaveLength(0);
  } finally { delete (document as Partial<Document>).elementFromPoint; }
});

it("does not send a skipped retry after it acquires a queued slot", async () => {
  await startBatch();
  let resolveAnswer!: (value: WorkerResponse) => void;
  vi.mocked(sendWorkerMessage).mockImplementation(async request => request.type === "ANALYZE" ? await new Promise<WorkerResponse>(resolve=>{resolveAnswer=resolve;}) : {ok:true});
  panel().querySelector<HTMLElement>('[data-retry="0"]')!.click();
  await vi.waitFor(()=>expect(analysisRequests()).toHaveLength(3));
  const skip = panel().querySelector<HTMLElement>('[data-skip="1"]')!;
  panel().querySelector<HTMLElement>('[data-retry="1"]')!.click();
  skip.click();
  resolveAnswer({ok:true,directAnswer:answer});
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(analysisRequests()).toHaveLength(3); expect(panel().querySelectorAll("article")[1].textContent).toContain("已跳过");
});


it("clears old upload consent when explicitly retrying a released single-question image", async () => {
  const incomplete = { ...question, stem: "", options: [], warnings: ["INCOMPLETE_OPTIONS"] } as ExtractedQuestion;
  let captures = 0;
  vi.mocked(sendWorkerMessage).mockImplementation(async request => {
    if (request.type === "GET_SETTINGS") return { ok:true, settings:DEFAULT_SETTINGS };
    if (request.type === "CAPTURE_VISIBLE_TAB") return { ok:true, imageDataUrl:`data:image/png;base64,single-${++captures}` };
    if (request.type === "ANALYZE") return { ...failure("VISION_CONSENT_REQUIRED"), question:{...incomplete} };
    return {ok:true};
  });
  Object.defineProperty(document,"elementFromPoint",{configurable:true,value:()=>document.body});
  try {
    const {SnapshotCache} = await import("./snapshot-cache"), get = vi.spyOn(SnapshotCache.prototype,"get");
    await new Promise(resolve=>listener({type:"START_SELECTION",captureAuthorized:true},{},resolve));
    const surface=document.querySelector('[data-jev-swot-root="selection-surface"]')!;
    surface.dispatchEvent(new MouseEvent("pointerdown",{button:0,clientX:10,clientY:10,bubbles:true}));
    document.dispatchEvent(new MouseEvent("pointerup",{button:0,clientX:210,clientY:210,bubbles:true}));
    const overlay=roots.find(root=>(root.host as HTMLElement).dataset.jevSwotRoot==="true")!;
    await vi.waitFor(()=>expect(analysisRequests()).toHaveLength(1));
    overlay.querySelector<HTMLElement>('[data-action="toggle-details"]')!.click();
    (get.mock.contexts[0] as InstanceType<typeof SnapshotCache>).clear();
    const original = analysisRequests()[0].question, root = document.createElement("section");
    vi.mocked(questionCaptureElement).mockImplementation(q=>q===original?root:undefined);
    const captureModule = await import("./scroll-capture");
    const capture = vi.spyOn(captureModule,"captureScrollingPage").mockImplementation(async()=>({imageDataUrl:`data:image/png;base64,single-${++captures}`,rect:{x:0,y:0,width:200,height:200},pageRect:{x:400,y:1000,width:200,height:200},devicePixelRatio:1}));
    overlay.querySelector<HTMLElement>('[data-action="allow-vision"]')!.click();
    await vi.waitFor(()=>expect(overlay.querySelector('[data-action="toggle-details"]')).not.toBeNull());
    overlay.querySelector<HTMLElement>('[data-action="toggle-details"]')!.click();
    expect(overlay.textContent).toContain("原截图已过期");
    expect(captures).toBe(1); expect(analysisRequests()).toHaveLength(1);
    overlay.querySelector<HTMLElement>('[data-action="retry-request"]')!.click();
    await vi.waitFor(()=>expect(analysisRequests()).toHaveLength(2));
    expect(captures).toBe(2); expect(analysisRequests()[1].visionConsent).toBeUndefined();
    expect(analysisRequests()[1].screenshot).toBe("data:image/png;base64,single-2");
    expect(capture.mock.calls[0][3]).toBe(root); expect(analysisRequests()[1].screenshotRect).toEqual({x:0,y:0,width:200,height:200});
    expect(analysisRequests()[1].question.sourceRect).toEqual({x:400,y:1000,width:200,height:200});
  } finally { delete (document as Partial<Document>).elementFromPoint; }
});
