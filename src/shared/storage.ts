import { DEFAULT_SETTINGS, REASONING_EFFORTS, type ReasoningEffort, type PersistentSettings, type StoredSecrets } from "./types";
import { timeoutSeconds } from "./model-timeouts";

type UnknownRecord = Record<string, unknown>;

export function websiteOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value === "file://" || value === "file:///") return "file://";
  try {
    const url = new URL(value);
    if (url.protocol === "file:" && !url.username && !url.password) return "file://";
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.origin : undefined;
  } catch { return undefined; }
}
export async function getVisionUploadOrigins(): Promise<string[]> {
  const { visionUploadOrigins } = await chrome.storage.local.get("visionUploadOrigins");
  return Array.isArray(visionUploadOrigins) ? [...new Set(visionUploadOrigins.map(websiteOrigin).filter((origin): origin is string => !!origin))] : [];
}
let visionConsentWrite = Promise.resolve();
export async function setVisionUploadOrigin(value: string, allow: boolean): Promise<void> {
  const origin = websiteOrigin(value);
  if (!origin) throw new Error("无法确认当前网站，未保存上传授权。");
  const write = visionConsentWrite.then(async () => {
    const origins = new Set(await getVisionUploadOrigins());
    if (allow) origins.add(origin); else origins.delete(origin);
    await chrome.storage.local.set({ visionUploadOrigins: [...origins] });
  });
  visionConsentWrite = write.catch(() => undefined);
  await write;
}

function record(value: unknown): UnknownRecord { return value && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : {}; }
function text(value: unknown, fallback: string): string { return typeof value === "string" && value.trim() ? value.trim() : fallback; }
function capability(value: unknown, fallback: "auto" | "supported" | "unsupported"): "auto" | "supported" | "unsupported" {
  return value === "supported" || value === "unsupported" || value === "auto" ? value : fallback;
}
function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function normalizeSettings(value: unknown): PersistentSettings {
  const raw = record(value), jev = record(raw.jev), llm = record(raw.llm), hintStyle = record(raw.hintStyle), threshold = Number(raw.ocrThreshold);
  const disabledHosts = Array.isArray(raw.disabledHosts)
    ? [...new Set(raw.disabledHosts.map((host) => typeof host === "string" ? host.trim().toLowerCase().replace(/^\.+|\.+$/g, "") : "").filter(Boolean))]
    : [...DEFAULT_SETTINGS.disabledHosts];
  return {
    jev: {
      endpoint: text(jev.endpoint, DEFAULT_SETTINGS.jev.endpoint),
      model: text(jev.model, DEFAULT_SETTINGS.jev.model),
      requestTimeoutSeconds: timeoutSeconds(jev.requestTimeoutSeconds, 30, 15)
    },
    llm: {
      baseUrl: text(llm.baseUrl, DEFAULT_SETTINGS.llm.baseUrl),
      model: text(llm.model, DEFAULT_SETTINGS.llm.model),
      vision: capability(llm.vision, DEFAULT_SETTINGS.llm.vision),
      structuredOutput: capability(llm.structuredOutput, DEFAULT_SETTINGS.llm.structuredOutput),
      reasoningEffort: REASONING_EFFORTS.includes(llm.reasoningEffort as ReasoningEffort) ? llm.reasoningEffort as ReasoningEffort : DEFAULT_SETTINGS.llm.reasoningEffort,
      requestTimeoutSeconds: timeoutSeconds(llm.requestTimeoutSeconds, 180, 15),
      reviewTimeoutSeconds: timeoutSeconds(llm.reviewTimeoutSeconds, 20, 5)
    },
    hintStyle: {
      fontSize: boundedNumber(hintStyle.fontSize, DEFAULT_SETTINGS.hintStyle.fontSize, 10, 72),
      opacity: boundedNumber(hintStyle.opacity, DEFAULT_SETTINGS.hintStyle.opacity, 0.05, 1),
      color: typeof hintStyle.color === "string" && /^#[0-9a-f]{6}$/i.test(hintStyle.color) ? hintStyle.color : "auto"
    },
    ocrThreshold: Number.isFinite(threshold) ? Math.min(0.95, Math.max(0.5, threshold)) : DEFAULT_SETTINGS.ocrThreshold,
    useWebGpu: raw.useWebGpu === true,
    confirmVisionUpload: raw.confirmVisionUpload !== false,
    disabledHosts
  };
}

export function normalizeSecrets(value: unknown): StoredSecrets {
  const raw = record(value), normalized: StoredSecrets = {};
  if (typeof raw.typeSafeApiKey === "string" && raw.typeSafeApiKey.trim()) normalized.typeSafeApiKey = raw.typeSafeApiKey.trim();
  if (typeof raw.llmApiKey === "string" && raw.llmApiKey.trim()) normalized.llmApiKey = raw.llmApiKey.trim();
  if (raw.visionDetected === "auto" || raw.visionDetected === "supported" || raw.visionDetected === "unsupported") normalized.visionDetected = raw.visionDetected;
  if (raw.structuredOutputDetected === "auto" || raw.structuredOutputDetected === "supported" || raw.structuredOutputDetected === "unsupported") normalized.structuredOutputDetected = raw.structuredOutputDetected;
  if (typeof raw.capabilityKey === "string" && raw.capabilityKey.trim()) normalized.capabilityKey = raw.capabilityKey.trim();
  return normalized;
}

export async function getSettings(): Promise<PersistentSettings> {
  const stored = await chrome.storage.local.get("settings");
  return normalizeSettings(stored.settings);
}
export async function setSettings(settings: PersistentSettings): Promise<void> {
  const normalized = normalizeSettings(settings);
  await chrome.storage.local.set({ settings: normalized });
}
export async function getSecrets(): Promise<StoredSecrets> {
  const [sessionStored, localStored] = await Promise.all([
    chrome.storage.session.get("secrets"),
    chrome.storage.local.get("savedSecrets")
  ]);
  const sessionSecrets = normalizeSecrets(sessionStored.secrets);
  const savedSecrets = normalizeSecrets(localStored.savedSecrets);
  // Seed only a pristine local-model profile. An explicitly cleared key stays
  // empty, and a custom provider never receives the local service's default.
  let defaultLlmKey: string | undefined;
  if (localStored.savedSecrets === undefined && !sessionSecrets.llmApiKey) {
    const settings = await getSettings();
    if (settings.llm.baseUrl === DEFAULT_SETTINGS.llm.baseUrl && settings.llm.model === DEFAULT_SETTINGS.llm.model) defaultLlmKey = "magpie";
  }
  // Only credentials are restored from the persistent profile. Capability
  // probes are intentionally session-scoped so a model change, a session
  // clear, or a browser restart forces a fresh capability decision.
  return {
    ...(defaultLlmKey ? { llmApiKey: defaultLlmKey } : {}),
    ...(savedSecrets.typeSafeApiKey ? { typeSafeApiKey: savedSecrets.typeSafeApiKey } : {}),
    ...(savedSecrets.llmApiKey ? { llmApiKey: savedSecrets.llmApiKey } : {}),
    ...sessionSecrets
  };
}
export async function setSecrets(secrets: StoredSecrets): Promise<void> {
  const normalized = normalizeSecrets(secrets);
  const currentSession = normalizeSecrets((await chrome.storage.session.get("secrets")).secrets);
  const sessionSecrets = { ...normalized };
  if (currentSession.llmApiKey !== normalized.llmApiKey) {
    delete sessionSecrets.visionDetected;
    delete sessionSecrets.structuredOutputDetected;
    delete sessionSecrets.capabilityKey;
  }
  const persisted = {
    ...(normalized.typeSafeApiKey ? { typeSafeApiKey: normalized.typeSafeApiKey } : {}),
    ...(normalized.llmApiKey ? { llmApiKey: normalized.llmApiKey } : {})
  };
  await chrome.storage.session.set({ secrets: sessionSecrets });
  await chrome.storage.local.set({ savedSecrets: persisted });
}
