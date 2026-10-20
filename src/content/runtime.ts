import type { WorkerRequest, WorkerResponse } from "../shared/types";

export const CONTEXT_REFRESH_MESSAGE = "扩展已更新或重新加载，请刷新当前网页后再识别。";
let contextInvalidated = false;

export function extensionContextAvailable(): boolean {
  try { return !contextInvalidated && !!chrome.runtime.id; }
  catch { return false; }
}

export function runtimeErrorMessage(error: unknown, fallback = "扩展后台暂时不可用，请重试。"): string {
  const message = error instanceof Error ? error.message : fallback;
  if (/extension context invalidated|context.*invalidated/i.test(message)) {
    contextInvalidated = true;
    return CONTEXT_REFRESH_MESSAGE;
  }
  if (/message.*(?:port|channel).*closed|receiving end does not exist/i.test(message)) {
    return "扩展后台请求中断，未收到处理结果，请重试。";
  }
  return message;
}

/** Chrome can throw before returning a Promise after an extension reload. */
export async function sendWorkerMessage(request: WorkerRequest): Promise<WorkerResponse> {
  try {
    if (!extensionContextAvailable()) throw new Error(CONTEXT_REFRESH_MESSAGE);
    const response = await chrome.runtime.sendMessage(request) as WorkerResponse | undefined;
    if (!response || typeof response.ok !== "boolean") {
      throw new Error("扩展后台请求中断，未收到处理结果。请重试；若扩展已更新，请刷新当前网页。");
    }
    return response;
  } catch (error) { throw new Error(runtimeErrorMessage(error)); }
}

export function disconnectWorkerPort(port?: chrome.runtime.Port): void {
  try { port?.disconnect(); }
  catch { /* Local UI cleanup must also work after the extension is unloaded. */ }
}
