import { afterEach, describe, expect, it, vi } from "vitest";
import { readOnlyViewportRect } from "./viewport-capture";

afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ""; });
describe("read-only screenshot fallback", () => {
  it("accepts the whole visible question without moving it", () => {
    const element = document.createElement("section"); document.body.append(element);
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ x: 20, y: 50, width: 800, height: 400 } as DOMRect);
    const scroll = vi.spyOn(window, "scrollTo");
    expect(readOnlyViewportRect(element)).toEqual({ x: 20, y: 50, width: 800, height: 400 });
    expect(scroll).not.toHaveBeenCalled();
  });
  it("rejects a long question rather than silently capturing its first screen", () => {
    const element = document.createElement("section"); document.body.append(element);
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ x: 20, y: 0, width: 800, height: 5000 } as DOMRect);
    expect(() => readOnlyViewportRect(element)).toThrow("完整题目不在当前可见区域");
  });
});
