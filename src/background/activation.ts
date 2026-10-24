export type ActivationType = "START_SELECTION" | "START_PAGE_SCAN";
export interface ActivationResponse { ok: boolean; code?: string; message?: string }

/** Browser commands may omit the tab, including user-assigned global shortcuts. */
export async function activateCurrentTab(type: ActivationType, commandTab?: chrome.tabs.Tab): Promise<void> {
  const tab = commandTab?.id != null ? commandTab : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (tab?.id == null) throw new Error("没有可用的当前网页，请切回题目标签页后再按快捷键。");
  const tabId = tab.id;
  if (tab.url?.startsWith("file:")) {
    const allowed = await chrome.extension.isAllowedFileSchemeAccess().catch(() => false);
    if (!allowed) throw new Error("本地文件需要先在 chrome://extensions 的做题 Jev 详情中开启“允许访问文件网址”。");
  }
  let ready = false;
  try { ready = (await chrome.tabs.sendMessage(tabId, { type: "PING" }, { frameId: 0 }))?.ok === true; }
  catch { /* A page opened before installation needs an initial injection. */ }
  if (!ready) await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["assets/content.js"] });
  const response = await chrome.tabs.sendMessage(tabId, { type, captureAuthorized: true }, { frameId: 0 }) as ActivationResponse | undefined;
  if (!response?.ok) throw new Error(response?.message ?? "网页没有确认框选启动，请刷新题目页面后重试。");
}
