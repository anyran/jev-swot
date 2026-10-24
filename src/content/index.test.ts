import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentPageQuestions } from "./whole-page";
import { sendWorkerMessage } from "./runtime";
import { DEFAULT_SETTINGS, type ExtractedQuestion, type WorkerRequest } from "../shared/types";

vi.mock("./whole-page", () => ({ currentPageQuestions: vi.fn() }));
vi.mock("./runtime", async original => ({
  ...await original<typeof import("./runtime")>(),
  sendWorkerMessage: vi.fn(), extensionContextAvailable: () => true
}));

const context = globalThis as typeof globalThis & { __jevSwotContent?: { dispose: () => void } };
const question: ExtractedQuestion = { source: "dom", questionType: "single", stem: "题目", options: [{ id: "option_1", label: "A", text: "1" }, { id: "option_2", label: "B", text: "2" }], sourceRect: { x: 0, y: 0, width: 100, height: 100 }, warnings: [], recognitionConfidence: 1 };
let listener: (message: { type: string }, sender: chrome.runtime.MessageSender, response: (value: unknown) => void) => boolean | void;
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal("chrome", { runtime: { onMessage: { addListener: vi.fn(fn => { listener = fn; }), removeListener: vi.fn() } } });
  vi.mocked(currentPageQuestions).mockReturnValue([question, { ...question, stem: "第二题" }]);
  vi.mocked(sendWorkerMessage).mockImplementation(async (request: WorkerRequest) => request.type === "GET_SETTINGS"
    ? { ok: true, settings: DEFAULT_SETTINGS }
    : { ok: false, code: "QUESTION_INCOMPLETE", message: "test", recoverable: true });
  await import("./index");
});
afterEach(() => {
  context.__jevSwotContent?.dispose();
  delete context.__jevSwotContent;
  document.querySelectorAll("[data-jev-swot-root]").forEach(node => node.remove());
  vi.unstubAllGlobals();
});
describe("whole page orchestration", () => {
  it("preserves capture authorization for every DOM question in a triggered batch", async () => {
    await new Promise(resolve => listener({ type: "START_PAGE_SCAN" }, {}, resolve));
    await vi.waitFor(() => expect(vi.mocked(sendWorkerMessage).mock.calls.filter(([request]) => request.type === "ANALYZE")).toHaveLength(2));
    const requests = vi.mocked(sendWorkerMessage).mock.calls.map(([request]) => request).filter(request => request.type === "ANALYZE");
    expect(requests.every(request => request.captureAuthorized)).toBe(true);
    expect(requests.map(request => request.question.stem)).toEqual(["题目", "第二题"]);
  });
  it("does not scan or send questions on a disabled site", async () => {
    vi.mocked(sendWorkerMessage).mockResolvedValue({ ok: true, settings: { ...DEFAULT_SETTINGS, disabledHosts: [location.hostname] } });
    await new Promise(resolve => listener({ type: "START_PAGE_SCAN" }, {}, resolve));
    expect(currentPageQuestions).not.toHaveBeenCalled();
    expect(vi.mocked(sendWorkerMessage).mock.calls.every(([request]) => request.type !== "ANALYZE")).toBe(true);
  });
});
