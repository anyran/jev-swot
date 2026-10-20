import { afterEach, describe, expect, it, vi } from "vitest";
import { captureViewportSnapshot, viewportQuestion } from "./viewport-snapshot";

afterEach(() => vi.unstubAllGlobals());
function setup() {
  vi.stubGlobal("innerWidth", 1200); vi.stubGlobal("innerHeight", 700);
  vi.stubGlobal("scrollX", 0); vi.stubGlobal("scrollY", 600); vi.stubGlobal("devicePixelRatio", 2);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
}
describe("current browser view screenshot", () => {
  it("uses the full viewport at the current scroll position without reading question DOM", async () => {
    setup();
    document.body.innerHTML = '<div style="background-image:url(protected.png)">任意布局</div>';
    const before = document.body.innerHTML;
    const send = vi.fn(async () => ({ ok: true as const, imageDataUrl: "data:image/png;base64,pixels" }));
    const resume = vi.fn(), suspend = vi.fn(() => resume);
    const scroll = vi.spyOn(window, "scrollTo");
    const result = await captureViewportSnapshot(send, suspend);
    expect(result).toEqual({ imageDataUrl: "data:image/png;base64,pixels", rect: { x: 0, y: 0, width: 1200, height: 700 }, devicePixelRatio: 2 });
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "CAPTURE_VISIBLE_TAB" });
    expect(viewportQuestion()).toMatchObject({ stem: "", options: [], warnings: ["INCOMPLETE_OPTIONS"], sourceRect: result.rect });
    expect(document.body.innerHTML).toBe(before);
    expect(scroll).not.toHaveBeenCalled(); scroll.mockRestore();
    expect(resume).toHaveBeenCalledOnce();
  });
  it("restores the extension indicator and keeps permission errors actionable", async () => {
    setup(); const resume = vi.fn();
    await expect(captureViewportSnapshot(async () => ({ ok: false, code: "PAGE_CAPTURE_UNAVAILABLE", message: "请使用截图快捷键", recoverable: true }), () => resume)).rejects.toThrow("请使用截图快捷键");
    expect(resume).toHaveBeenCalledOnce();
  });
  it.each(["scrollY", "innerWidth", "devicePixelRatio"])("discards a screenshot if %s changes during capture", async (name) => {
    setup(); const resume = vi.fn();
    await expect(captureViewportSnapshot(async () => {
      vi.stubGlobal(name, 99);
      return { ok: true, imageDataUrl: "pixels" };
    }, () => resume)).rejects.toThrow("视口发生变化");
    expect(resume).toHaveBeenCalledOnce();
  });
});
