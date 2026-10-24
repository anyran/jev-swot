import { afterEach, describe, expect, it, vi } from "vitest";
import { activateCurrentTab } from "./activation";

afterEach(() => vi.unstubAllGlobals());
function setup(ready = true, tab?: chrome.tabs.Tab) {
  const query = vi.fn(async () => tab ? [tab] : [{ id: 8 }]);
  const sendMessage = vi.fn(async (_id: number, message: { type: string }) => ({ ok: message.type === "PING" ? ready : true }));
  const executeScript = vi.fn(async () => []);
  const isAllowedFileSchemeAccess = vi.fn(async () => true);
  vi.stubGlobal("chrome", { tabs: { query, sendMessage }, scripting: { executeScript }, extension: { isAllowedFileSchemeAccess } });
  return { query, sendMessage, executeScript, isAllowedFileSchemeAccess };
}
describe("browser shortcut activation", () => {
  it("resolves the active tab when a manually assigned command omits the tab", async () => {
    const { query, sendMessage, executeScript } = setup();
    await activateCurrentTab("START_SELECTION");
    expect(query).toHaveBeenCalledWith({ active: true, lastFocusedWindow: true });
    expect(sendMessage).toHaveBeenNthCalledWith(1, 8, { type: "PING" }, { frameId: 0 });
    expect(sendMessage).toHaveBeenNthCalledWith(2, 8, { type: "START_SELECTION", captureAuthorized: true }, { frameId: 0 });
    expect(executeScript).not.toHaveBeenCalled();
  });
  it("injects the main frame when an old tab has no live content script", async () => {
    const { query, executeScript } = setup(false);
    await activateCurrentTab("START_SELECTION", { id: 9 } as chrome.tabs.Tab);
    expect(query).not.toHaveBeenCalled();
    expect(executeScript).toHaveBeenCalledWith({ target: { tabId: 9, frameIds: [0] }, files: ["assets/content.js"] });
  });
  it("does not reinject or silently swallow a content startup rejection", async () => {
    const { sendMessage, executeScript } = setup();
    sendMessage.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, message: "此网站已禁用" } as { ok: boolean });
    await expect(activateCurrentTab("START_SELECTION")).rejects.toThrow("此网站已禁用");
    expect(executeScript).not.toHaveBeenCalled();
  });
  it("reports denied injection instead of leaving a shortcut with no response", async () => {
    const { executeScript } = setup(false);
    executeScript.mockRejectedValueOnce(new Error("Cannot access this browser page"));
    await expect(activateCurrentTab("START_SELECTION")).rejects.toThrow("Cannot access this browser page");
  });
  it("explains how to enable local-file access before injecting", async () => {
    const { executeScript, isAllowedFileSchemeAccess } = setup(false, { id: 9, url: "file:///tmp/debug-exam.html" } as chrome.tabs.Tab);
    isAllowedFileSchemeAccess.mockResolvedValueOnce(false);
    await expect(activateCurrentTab("START_SELECTION", { id: 9, url: "file:///tmp/debug-exam.html" } as chrome.tabs.Tab)).rejects.toThrow("允许访问文件网址");
    expect(executeScript).not.toHaveBeenCalled();
  });
});
