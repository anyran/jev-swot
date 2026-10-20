import { afterEach, describe, expect, it, vi } from "vitest";
import { whileWorkerActive } from "./keep-alive";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("long-running worker operations", () => {
  it("keeps a pending operation active and stops heartbeats on completion", async () => {
    vi.useFakeTimers();
    const getPlatformInfo = vi.fn(async () => ({}));
    vi.stubGlobal("chrome", { runtime: { getPlatformInfo } });
    let resolve!: (value: string) => void;
    const pending = whileWorkerActive(() => new Promise<string>(done => { resolve = done; }));
    await vi.advanceTimersByTimeAsync(65_000);
    expect(getPlatformInfo).toHaveBeenCalledTimes(3);
    resolve("done");
    expect(await pending).toBe("done");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getPlatformInfo).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cleans up when the operation fails", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", { runtime: { getPlatformInfo: vi.fn(async () => ({})) } });
    await expect(whileWorkerActive(async () => { throw new Error("failed"); })).rejects.toThrow("failed");
    expect(vi.getTimerCount()).toBe(0);
  });
});
