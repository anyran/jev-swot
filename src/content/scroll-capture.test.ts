import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerRequest, WorkerResponse } from "../shared/types";
import { captureScrollingPage } from "./scroll-capture";

let scrollPosition = 300;
let documentHeight = 1800;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("innerWidth", 1000); vi.stubGlobal("innerHeight", 700); vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(window, "scrollX", { configurable: true, get: () => 0 });
  Object.defineProperty(window, "scrollY", { configurable: true, get: () => scrollPosition });
  Object.defineProperty(document, "scrollingElement", { configurable: true, get: () => document.documentElement });
  Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, get: () => documentHeight });
  vi.spyOn(window, "scrollTo").mockImplementation((options: number | ScrollToOptions) => {
    scrollPosition = Math.max(0, Math.min(documentHeight - 700, typeof options === "number" ? options : options.top ?? 0));
  });
  scrollPosition = 300; documentHeight = 1800;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = ""; });

async function finish<T>(promise: Promise<T>) {
  const result = promise.then(value => ({ value }), error => ({ error }));
  await vi.runAllTimersAsync();
  return result;
}
function sender() {
  return vi.fn(async (request: WorkerRequest): Promise<WorkerResponse> => request.type === "CAPTURE_VISIBLE_TAB"
    ? { ok: true, imageDataUrl: `data:image/png;base64,position-${scrollPosition}` }
    : request.type === "STITCH_SCROLL_CAPTURE"
      ? { ok: true, imageDataUrl: "data:image/png;base64,stitched", width: request.width, height: request.height }
      : { ok: true });
}
describe("foreground scrolling capture", () => {
  it.each([12000, 35000])("captures a %i-pixel long page beyond the old total-image limits", async (height) => {
    documentHeight = height;
    vi.stubGlobal("devicePixelRatio", 2);
    const send = sender();
    const result = await finish(captureScrollingPage(send, () => vi.fn()));
    expect(result).toMatchObject({ value: { rect: { width: 1000, height } } });
    const stitch = send.mock.calls.map(([request]) => request).find(request => request.type === "STITCH_SCROLL_CAPTURE");
    expect(stitch?.type).toBe("STITCH_SCROLL_CAPTURE");
    if (stitch?.type !== "STITCH_SCROLL_CAPTURE") return;
    expect(stitch.pieces.at(-1)!.targetRect.y + stitch.pieces.at(-1)!.targetRect.height).toBe(height);
    expect(scrollPosition).toBe(300);
  });
  it("captures every row without gaps and restores the original reading position", async () => {
    const send = sender(), resume = vi.fn();
    const result = await finish(captureScrollingPage(send, () => resume));
    expect(result).toMatchObject({ value: { rect: { x: 0, y: 0, width: 1000, height: 1800 }, devicePixelRatio: 1 } });
    const request = send.mock.calls.map(([request]) => request).find(request => request.type === "STITCH_SCROLL_CAPTURE");
    expect(request?.type).toBe("STITCH_SCROLL_CAPTURE");
    if (request?.type !== "STITCH_SCROLL_CAPTURE") return;
    let end = 0;
    for (const piece of request.pieces) { expect(piece.targetRect.y).toBe(end); end += piece.targetRect.height; }
    expect(end).toBe(1800);
    expect(scrollPosition).toBe(300);
    expect(resume).toHaveBeenCalledTimes(send.mock.calls.filter(([request]) => request.type === "CAPTURE_VISIBLE_TAB").length);
  });
  it("does not scroll if the initial native screenshot permission is denied", async () => {
    const send = vi.fn(async (): Promise<WorkerResponse> => ({ ok: false, code: "NO_PERMISSION", message: "请使用浏览器快捷键", recoverable: true }));
    const result = await finish(captureScrollingPage(send, () => vi.fn()));
    expect(result).toMatchObject({ error: expect.objectContaining({ message: "请使用浏览器快捷键" }) });
    expect(scrollPosition).toBe(300);
    expect(window.scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
  });
  it("restores position and submits no partial image after cancellation", async () => {
    const controller = new AbortController(), normalSend = sender();
    const send = vi.fn(async (request: WorkerRequest) => {
      const response = await normalSend(request);
      if (request.type === "CAPTURE_VISIBLE_TAB" && scrollPosition === 0) controller.abort();
      return response;
    });
    const result = await finish(captureScrollingPage(send, () => vi.fn(), controller.signal));
    expect(result).toMatchObject({ error: expect.objectContaining({ message: "已取消滚动截图。" }) });
    expect(scrollPosition).toBe(300);
    expect(send.mock.calls.some(([request]) => request.type === "STITCH_SCROLL_CAPTURE")).toBe(false);
  });
  it("restores position after native screenshot failure midway through the page", async () => {
    const normalSend = sender();
    const send = vi.fn(async (request: WorkerRequest): Promise<WorkerResponse> => {
      if (request.type === "CAPTURE_VISIBLE_TAB" && scrollPosition > 500) return { ok: false, code: "FAILED", message: "截图失败", recoverable: true };
      return normalSend(request);
    });
    expect(await finish(captureScrollingPage(send, () => vi.fn()))).toMatchObject({ error: expect.objectContaining({ message: "截图失败" }) });
    expect(scrollPosition).toBe(300);
    expect(send.mock.calls.some(([request]) => request.type === "STITCH_SCROLL_CAPTURE")).toBe(false);
  });
  it("keeps a non-scrolling foreground viewer independent of the page behind it", async () => {
    document.body.innerHTML = '<div id="viewer" style="position:fixed"><img></div>';
    const viewer = document.getElementById("viewer")!;
    vi.spyOn(viewer, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, width: 1000, height: 700 } as DOMRect);
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => viewer });
    const send = sender();
    const result = await finish(captureScrollingPage(send, () => vi.fn()));
    expect(result).toMatchObject({ value: { rect: { width: 1000, height: 700 } } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(scrollPosition).toBe(300);
    delete (document as Partial<Document>).elementFromPoint;
  });
});
