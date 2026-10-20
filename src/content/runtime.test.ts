import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_REFRESH_MESSAGE, disconnectWorkerPort, extensionContextAvailable, sendWorkerMessage } from "./runtime";

afterEach(() => vi.unstubAllGlobals());
describe("invalidated extension context", () => {
  it.each([undefined, null, {}, { ok: "yes" }])("rejects a missing or malformed worker response instead of leaving loading stuck: %j", async (response) => {
    vi.stubGlobal("chrome", { runtime: { id: "extension", sendMessage: vi.fn(async () => response) } });
    await expect(sendWorkerMessage({ type: "GET_SETTINGS" })).rejects.toThrow("后台请求中断");
  });
  it("reports an interrupted message channel without marking the whole context invalid", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "extension", sendMessage: vi.fn().mockRejectedValueOnce(new Error("A listener indicated an asynchronous response, but the message channel closed before a response was received.")).mockResolvedValueOnce({ ok: true }) } });
    await expect(sendWorkerMessage({ type: "GET_SETTINGS" })).rejects.toThrow("后台请求中断");
    await expect(sendWorkerMessage({ type: "GET_SETTINGS" })).resolves.toEqual({ ok: true });
  });
  it("turns a synchronous Chrome messaging exception into a handled refresh prompt", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "extension", sendMessage: vi.fn(() => { throw new Error("Extension context invalidated."); }) } });
    let pending: ReturnType<typeof sendWorkerMessage> | undefined;
    expect(() => { pending = sendWorkerMessage({ type: "CANCEL", requestId: "pending-question" }); }).not.toThrow();
    await expect(pending).rejects.toThrow(CONTEXT_REFRESH_MESSAGE);
  });
  it("does not call stale Chrome APIs when runtime.id is gone", async () => {
    const sendMessage = vi.fn();
    vi.stubGlobal("chrome", { runtime: { sendMessage } });
    expect(extensionContextAvailable()).toBe(false);
    await expect(sendWorkerMessage({ type: "GET_SETTINGS" })).rejects.toThrow(CONTEXT_REFRESH_MESSAGE);
    expect(sendMessage).not.toHaveBeenCalled();
  });
  it("can disconnect locally even when the extension port has been invalidated", () => {
    const disconnect = vi.fn(() => { throw new Error("Extension context invalidated."); });
    expect(() => disconnectWorkerPort({ disconnect } as unknown as chrome.runtime.Port)).not.toThrow();
  });
});
