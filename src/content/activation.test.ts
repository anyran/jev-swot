import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../shared/types";

type ContentContext = typeof globalThis & { __jevSwotContent?: { active: () => boolean; dispose: () => void } };
type Listener = (message: { type: string }, sender: object, respond: (response: unknown) => void) => boolean | undefined;

afterEach(() => {
  (globalThis as ContentContext).__jevSwotContent?.dispose();
  delete (globalThis as ContentContext).__jevSwotContent;
  vi.unstubAllGlobals(); vi.resetModules();
  document.documentElement.style.cursor = ""; document.body.innerHTML = "";
});
async function load(failInitialSettings = false) {
  const listeners = new Set<Listener>();
  let settingsReads = 0;
  const sendMessage = vi.fn(async (request: { type: string }) => {
    if (request.type === "GET_SETTINGS") {
      settingsReads++;
      if (failInitialSettings && settingsReads === 1) throw new Error("Worker temporarily unavailable");
      return { ok: true, settings: DEFAULT_SETTINGS };
    }
    return { ok: true };
  });
  vi.stubGlobal("chrome", { runtime: { id: "test-extension", sendMessage, onMessage: { addListener: (listener: Listener) => listeners.add(listener), removeListener: (listener: Listener) => listeners.delete(listener) } } });
  await import("./index");
  await new Promise(resolve => setTimeout(resolve, 0));
  const activate = () => new Promise<{ ok: boolean }>(resolve => {
    const pending = [...listeners][0]({ type: "START_SELECTION" }, {}, response => resolve(response as { ok: boolean }));
    expect(pending).toBe(true);
  });
  return { activate, listeners, sendMessage };
}
describe("content shortcut startup", () => {
  it("acknowledges selection after startup and supports repeated activation and Escape", async () => {
    const { activate } = await load();
    expect(await activate()).toEqual({ ok: true });
    expect(document.querySelectorAll('[data-jev-swot-root="selection-surface"]')).toHaveLength(1);
    expect(document.activeElement).toBe(document.querySelector('[data-jev-swot-root="selection-surface"]'));
    expect(await activate()).toEqual({ ok: true });
    expect(document.querySelectorAll('[data-jev-swot-root="selection-surface"]')).toHaveLength(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector('[data-jev-swot-root="selection-surface"]')).toBeNull();
    expect(document.documentElement.style.cursor).toBe("");
    expect(await activate()).toEqual({ ok: true });
  });
  it("recovers after initial settings failure instead of permanently disabling shortcuts", async () => {
    const { activate, sendMessage } = await load(true);
    expect(await activate()).toEqual({ ok: true });
    expect(sendMessage.mock.calls.filter(([request]) => request.type === "GET_SETTINGS")).toHaveLength(2);
    expect(document.querySelector('[data-jev-swot-root="selection-surface"]')).not.toBeNull();
  });
  it("keeps only one live listener after a duplicate content injection", async () => {
    const { activate, listeners } = await load();
    vi.resetModules();
    await import("./index");
    expect(listeners.size).toBe(1);
    expect(await activate()).toEqual({ ok: true });
  });
});
