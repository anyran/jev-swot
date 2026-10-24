import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSecrets, getSettings, getVisionUploadOrigins, normalizeSecrets, normalizeSettings, setSecrets, setSettings, setVisionUploadOrigin, websiteOrigin } from "./storage";

describe("storage normalization", () => {
  beforeEach(() => {
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: vi.fn(async (key: string) => key === "settings" ? { settings: {} } : { savedSecrets: {} }), set: vi.fn(), remove: vi.fn() },
        session: { get: vi.fn(async () => ({ secrets: {} })), set: vi.fn(), clear: vi.fn() }
      }
    });
  });

  it("repairs malformed settings without changing safe defaults", () => {
    const settings = normalizeSettings({ llm: { baseUrl: "  ", vision: "invalid" }, ocrThreshold: 10, useWebGpu: "yes", confirmVisionUpload: false, disabledHosts: [" Example.COM ", "example.com", 7, "..."] });
    expect(settings.llm.baseUrl).toBe("http://127.0.0.1:3425/v1");
    expect(settings.llm.vision).toBe("auto");
    expect(settings.ocrThreshold).toBe(0.95);
    expect(settings.useWebGpu).toBe(false);
    expect(settings.confirmVisionUpload).toBe(false);
    expect(settings.disabledHosts).toEqual(["example.com"]);
  });
  it("defaults legacy model settings to low effort and persists explicit choices", async () => {
    expect(normalizeSettings({ llm: { model: "old-config" } }).llm.reasoningEffort).toBe("low");
    expect(normalizeSettings({ llm: { reasoningEffort: "invalid" } }).llm.reasoningEffort).toBe("low");
    for (const reasoningEffort of ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(normalizeSettings({ llm: { reasoningEffort } }).llm.reasoningEffort).toBe(reasoningEffort);
    }
    vi.mocked(chrome.storage.local.get).mockImplementationOnce(async () => ({ settings: { llm: { reasoningEffort: "none" } } }));
    expect((await getSettings()).llm.reasoningEffort).toBe("none");
  });
  it("loads and saves hint styles, repairing legacy and invalid profiles", async () => {
    expect(normalizeSettings({}).hintStyle).toEqual({ fontSize: 18, opacity: .62, color: "auto" });
    expect(normalizeSettings({ hintStyle: { fontSize: 999, opacity: -1, color: "red;display:none" } }).hintStyle).toEqual({ fontSize: 72, opacity: .05, color: "auto" });
    expect(normalizeSettings({ hintStyle: { fontSize: NaN, opacity: "0.5" } }).hintStyle).toMatchObject({ fontSize: 18, opacity: .62 });
    const settings = normalizeSettings({ hintStyle: { fontSize: 32, opacity: .8, color: "#123abc" } });
    await setSettings(settings);
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ settings });
    vi.mocked(chrome.storage.local.get).mockImplementationOnce(async () => ({ settings }));
    expect((await getSettings()).hintStyle).toEqual(settings.hintStyle);
  });
  it("uses the local model defaults only before credentials have been saved or cleared", async () => {
    vi.mocked(chrome.storage.local.get).mockImplementation(async () => ({}));
    expect((await getSettings()).llm).toMatchObject({ baseUrl: "http://127.0.0.1:3425/v1", model: "Auto" });
    expect((await getSecrets()).llmApiKey).toBe("magpie");
    vi.mocked(chrome.storage.local.get).mockImplementation(async (key) => key === "settings" ? { settings: { llm: { baseUrl: "https://custom.example/v1", model: "custom" } } } : {});
    expect((await getSecrets()).llmApiKey).toBeUndefined();
    vi.mocked(chrome.storage.local.get).mockImplementation(async () => ({ savedSecrets: {} }));
    expect((await getSecrets()).llmApiKey).toBeUndefined();
  });
  it("normalizes and persists JEV wait settings independently", async () => {
    expect(normalizeSettings({}).jev.requestTimeoutSeconds).toBe(30);
    expect(normalizeSettings({ jev: { requestTimeoutSeconds: 999 } }).jev.requestTimeoutSeconds).toBe(600);
    expect(normalizeSettings({ jev: { requestTimeoutSeconds: -1 } }).jev.requestTimeoutSeconds).toBe(15);
    expect(normalizeSettings({ jev: { requestTimeoutSeconds: 15.5 } }).jev.requestTimeoutSeconds).toBe(16);
    expect(normalizeSettings({ jev: { requestTimeoutSeconds: "45" } }).jev.requestTimeoutSeconds).toBe(30);
    const settings = normalizeSettings({ jev: { requestTimeoutSeconds: 45 } });
    await setSettings(settings);
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ settings });
  });
  it("migrates old timeout defaults, retains valid values and clamps malformed durations", () => {
    expect(normalizeSettings({}).llm).toMatchObject({ requestTimeoutSeconds: 180, reviewTimeoutSeconds: 20 });
    expect(normalizeSettings({ llm: { requestTimeoutSeconds: 300, reviewTimeoutSeconds: 120 } }).llm).toMatchObject({ requestTimeoutSeconds: 300, reviewTimeoutSeconds: 120 });
    expect(normalizeSettings({ llm: { requestTimeoutSeconds: -1, reviewTimeoutSeconds: 999 } }).llm).toMatchObject({ requestTimeoutSeconds: 15, reviewTimeoutSeconds: 600 });
    expect(normalizeSettings({ llm: { requestTimeoutSeconds: NaN, reviewTimeoutSeconds: "60" } }).llm).toMatchObject({ requestTimeoutSeconds: 180, reviewTimeoutSeconds: 20 });
  });
  it("persists website consent separately and allows it to be revoked", async () => {
    let origins: string[] = [];
    vi.mocked(chrome.storage.local.get).mockImplementation(async () => ({ visionUploadOrigins: origins }));
    vi.mocked(chrome.storage.local.set).mockImplementation(async (value) => { origins = (value as { visionUploadOrigins: string[] }).visionUploadOrigins; });
    await Promise.all([setVisionUploadOrigin("https://quiz.example.test/path", true), setVisionUploadOrigin("https://other.example.test", true)]);
    expect(await getVisionUploadOrigins()).toEqual(["https://quiz.example.test", "https://other.example.test"]);
    expect(websiteOrigin("https://child.quiz.example.test")).not.toBe(origins[0]);
    expect(websiteOrigin("http://quiz.example.test")).not.toBe(origins[0]);
    await setVisionUploadOrigin("https://quiz.example.test", false);
    expect(await getVisionUploadOrigins()).toEqual(["https://other.example.test"]);
    expect(chrome.storage.local.set).not.toHaveBeenCalledWith(expect.objectContaining({ settings: expect.anything() }));
  });
  it("uses one local-file scope for remembered vision consent", async () => {
    expect(websiteOrigin("file:///tmp/debug-exam.html")).toBe("file://");
    expect(websiteOrigin("file://")).toBe("file://");
    expect(websiteOrigin("data:text/html,hello")).toBeUndefined();
  });

  it("never exposes malformed session values as credentials", () => {
    expect(normalizeSecrets({ typeSafeApiKey: { value: "secret" }, llmApiKey: "  llm-key  ", capabilityKey: 3 })).toEqual({ llmApiKey: "llm-key" });
  });

  it("normalizes values loaded from Chrome storage", async () => {
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: vi.fn(async (key: string) => key === "settings" ? { settings: { disabledHosts: "not-an-array" } } : { savedSecrets: {} }), set: vi.fn(), remove: vi.fn() },
        session: { get: vi.fn(async () => ({ secrets: { typeSafeApiKey: "  jev  " } })), set: vi.fn(), clear: vi.fn() }
      }
    });
    expect((await getSettings()).disabledHosts).toEqual([]);
    expect((await getSecrets()).typeSafeApiKey).toBe("jev");
  });

  it("restores persisted API keys after a browser restart", async () => {
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: vi.fn(async (key: string) => key === "settings" ? { settings: {} } : { savedSecrets: { typeSafeApiKey: "saved-jev", llmApiKey: "saved-llm" } }), set: vi.fn(), remove: vi.fn() },
        session: { get: vi.fn(async () => ({ secrets: {} })), set: vi.fn(), clear: vi.fn() }
      }
    });
    await expect(getSecrets()).resolves.toMatchObject({ typeSafeApiKey: "saved-jev", llmApiKey: "saved-llm" });
  });

  it("prefers current-session credentials over the persisted profile values", async () => {
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: vi.fn(async (key: string) => key === "settings" ? { settings: {} } : { savedSecrets: { typeSafeApiKey: "old-jev", llmApiKey: "old-llm" } }), set: vi.fn(), remove: vi.fn() },
        session: { get: vi.fn(async () => ({ secrets: { typeSafeApiKey: "new-jev" } })), set: vi.fn(), clear: vi.fn() }
      }
    });
    await expect(getSecrets()).resolves.toEqual({ typeSafeApiKey: "new-jev", llmApiKey: "old-llm" });
  });

  it("writes API keys to local storage so they survive a browser restart", async () => {
    const localSet = vi.fn();
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: vi.fn(async () => ({ savedSecrets: {} })), set: localSet, remove: vi.fn() },
        session: { get: vi.fn(async () => ({ secrets: {} })), set: vi.fn(), clear: vi.fn() }
      }
    });
    await setSecrets({ typeSafeApiKey: "jev" });
    expect(localSet).toHaveBeenCalledWith({ savedSecrets: { typeSafeApiKey: "jev" } });
  });

  it("keeps capability probes in the session instead of persisting them", async () => {
    const localSet = vi.fn();
    const sessionSet = vi.fn();
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: vi.fn(async () => ({ savedSecrets: {} })), set: localSet, remove: vi.fn() },
        session: { get: vi.fn(async () => ({ secrets: {} })), set: sessionSet, clear: vi.fn() }
      }
    });
    await setSecrets({ typeSafeApiKey: "jev", visionDetected: "unsupported", structuredOutputDetected: "supported", capabilityKey: "model" });
    expect(sessionSet).toHaveBeenCalledWith({ secrets: { typeSafeApiKey: "jev", visionDetected: "unsupported", structuredOutputDetected: "supported", capabilityKey: "model" } });
    expect(localSet).toHaveBeenCalledWith({ savedSecrets: { typeSafeApiKey: "jev" } });
  });

  it("does not restore persisted capability probes after the session is empty", async () => {
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: vi.fn(async (key: string) => key === "savedSecrets" ? { savedSecrets: { typeSafeApiKey: "jev", visionDetected: "unsupported", capabilityKey: "old-model" } } : { settings: {} }), set: vi.fn(), remove: vi.fn() },
        session: { get: vi.fn(async () => ({ secrets: {} })), set: vi.fn(), clear: vi.fn() }
      }
    });
    await expect(getSecrets()).resolves.toEqual({ typeSafeApiKey: "jev" });
  });

  it("clears capability probes when the ordinary-model credential changes", async () => {
    const sessionSet = vi.fn();
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: vi.fn(async () => ({ savedSecrets: { typeSafeApiKey: "jev", llmApiKey: "old-llm" } })), set: vi.fn(), remove: vi.fn() },
        session: {
          get: vi.fn(async () => ({ secrets: { typeSafeApiKey: "jev", llmApiKey: "old-llm", visionDetected: "unsupported", structuredOutputDetected: "supported", capabilityKey: "old-model" } })),
          set: sessionSet,
          clear: vi.fn()
        }
      }
    });
    await setSecrets({ typeSafeApiKey: "jev", llmApiKey: "new-llm", visionDetected: "unsupported", structuredOutputDetected: "supported", capabilityKey: "old-model" });
    expect(sessionSet).toHaveBeenCalledWith({ secrets: { typeSafeApiKey: "jev", llmApiKey: "new-llm" } });
  });
});
