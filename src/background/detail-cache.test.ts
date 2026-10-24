import { afterEach, describe, expect, it, vi } from "vitest";
import { DetailCache } from "./detail-cache";

afterEach(() => vi.useRealTimers());
describe("temporary detail screenshots", () => {
  it("evicts least recently read entries within both byte and count limits", () => {
    vi.useFakeTimers();
    const cache = new DetailCache<string>(12, 2);
    const first = cache.add("aaa")!, second = cache.add("bbb")!;
    expect(cache.get(first)).toBe("aaa");
    const third = cache.add("ccc")!;
    expect(cache.get(second)).toBeUndefined();
    expect(cache.get(first)).toBe("aaa");
    expect(cache.get(third)).toBe("ccc");
    const large = cache.add("1234567");
    expect(large).toBeUndefined();
    expect(cache.get(first)).toBe("aaa");
    expect(cache.get(third)).toBe("ccc");
    cache.clear();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("checks wall-clock expiry even if the worker timer has not fired", () => {
    vi.useFakeTimers();
    const cache = new DetailCache<string>(100, 8, 1000);
    const token = cache.add("png")!;
    vi.setSystemTime(Date.now() + 1001);
    expect(cache.get(token)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("expires without extending retention on reads and clears timers on removal", async () => {
    vi.useFakeTimers();
    const cache = new DetailCache<object>(100, 8, 1000);
    const token = cache.add({ image: "png" })!;
    await vi.advanceTimersByTimeAsync(900);
    expect(cache.get(token)).toEqual({ image: "png" });
    await vi.advanceTimersByTimeAsync(100);
    expect(cache.get(token)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
