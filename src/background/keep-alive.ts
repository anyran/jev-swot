/** Keep Chrome's worker active only while a user-requested operation runs. */
export async function whileWorkerActive<T>(operation: () => Promise<T>): Promise<T> {
  const keepAlive = setInterval(() => {
    void chrome.runtime.getPlatformInfo().catch(() => undefined);
  }, 20_000);
  try { return await operation(); }
  finally { clearInterval(keepAlive); }
}
