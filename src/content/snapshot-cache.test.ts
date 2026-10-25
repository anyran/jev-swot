import { afterEach, describe, expect, it, vi } from "vitest";
import { SnapshotCache } from "./snapshot-cache";
const active: SnapshotCache[] = [];
const cache = (...args: ConstructorParameters<typeof SnapshotCache>) => { const result = new SnapshotCache(...args); active.push(result); return result; };
const snapshot = (text: string) => ({ imageDataUrl: text, rect: { x: 0, y: 0, width: 800, height: 1200 }, devicePixelRatio: 1 });
afterEach(() => { active.forEach(entry => entry.clear()); active.length = 0; vi.useRealTimers(); });
describe("page image retention", () => {
  it("bounds forty 24-tile questions by both byte and entry budgets", () => {
    const images = cache(), keys = Array.from({ length: 40 }, () => ({}));
    for (let q = 0; q < keys.length; q++) {
      const tiles = Array.from({ length: 24 }, (_, i) => ({ imageDataUrl: `${q}-${i}-` + "a".repeat(80_000), rect: { x: 0, y: i * 1200, width: 800, height: 1200 } }));
      images.put(keys[q], { snapshot: { ...snapshot("overview"), tiles } });
      expect(images.size).toBeLessThanOrEqual(8); expect(images.retainedBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
    }
    expect(images.get(keys[0])).toBeUndefined(); expect(images.get(keys[39])?.snapshot?.tiles).toHaveLength(24);
  });
  it("counts previews and evicts all aliases together in LRU order", () => {
    const images = cache(1000, 2), a = {}, alias = {}, b = {}, c = {};
    images.put(a, { snapshot: snapshot("a") }); images.alias(a, alias);
    images.put(b, { preview: { imageDataUrl: "b".repeat(300), width: 10, height: 10, boxes: [] } });
    expect(images.get(alias)?.snapshot?.imageDataUrl).toBe("a");
    images.put(c, { snapshot: snapshot("c".repeat(300)) });
    expect(images.get(b)).toBeUndefined(); expect(images.get(a)).toBe(images.get(alias)); expect(images.size).toBe(2);
    images.delete(alias); expect(images.get(a)).toBeUndefined();
  });
  it("rejects an oversized image without evicting unrelated questions", () => {
    const images = cache(100), key = {};
    images.put(key, { snapshot: snapshot("valid") });
    expect(images.put({}, { snapshot: snapshot("x".repeat(60)) })).toBe(false);
    expect(images.get(key)?.snapshot?.imageDataUrl).toBe("valid");
  });
  it("expires idle images and releases every retained value on clear", () => {
    vi.useFakeTimers(); const images = cache(1000, 8, 100), a = {}, alias = {};
    images.put(a, { snapshot: snapshot("pixels") }); images.alias(a, alias);
    vi.advanceTimersByTime(101); expect(images.get(alias)).toBeUndefined(); expect(images.retainedBytes).toBe(0);
    images.put(a, { snapshot: snapshot("pixels") }); images.clear(); expect(images.get(a)).toBeUndefined(); expect(images.size).toBe(0);
  });
});
