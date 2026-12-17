import { expandCompactFailure } from "./overlay-smoke.mjs";
import puppeteer from "puppeteer-core";
import { access, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const candidates = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe")].filter(Boolean);
let executablePath;
for (const candidate of candidates) { try { await access(candidate); executablePath = candidate; break; } catch { /* next */ } }
if (!executablePath) throw new Error("Chrome/Chromium not found; set CHROME_PATH.");
const root = await mkdtemp(join(tmpdir(), "jev-timeout-smoke-"));
const extension = join(root, "extension");
await cp(new URL("../dist/", import.meta.url), extension, { recursive: true });
const manifest = JSON.parse(await readFile(join(extension, "manifest.json"), "utf8"));
manifest.host_permissions = [...new Set([...manifest.host_permissions, "<all_urls>"])];
await writeFile(join(extension, "manifest.json"), JSON.stringify(manifest));
let mode = "slow", browser;
const requests = [], closed = [], timers = new Set();
const delayed = (fn, ms) => { const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); return timer; };
const answer = { answerOptionIds: ["option_2"], answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: ["偶数"], uncertainty: "本地模拟回复" };
const server = createServer(async (request, response) => {
  if (request.url === "/v1/chat/completions") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const review = payload.messages[0].content.includes("独立复核者");
    const index = requests.push({ payload, review, mode, time: Date.now() }) - 1;
    response.on("close", () => { if (!response.writableEnded) closed.push(index); });
    const reply = () => {
      if (response.destroyed) return;
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(review ? { verdict: "consistent", answerOptionLabels: ["B"], reason: "答案与解析一致。" } : answer) } }] }));
    };
    if (!review && mode === "slow") delayed(reply, 55_000);
    else if ((!review && ["timeout", "cancel"].includes(mode)) || (review && mode === "review-timeout")) delayed(reply, 90_000);
    else reply();
    return;
  }
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(`<!doctype html><meta charset="utf-8"><title>Slow model fixture</title><style>body{margin:80px;font:24px sans-serif}.question{width:650px}label{display:block;margin:30px 0}canvas{display:block}</style><section class="question"><h2>下列哪个数字是偶数？</h2><label><input type="radio" name="answer">A. 3</label><label><input type="radio" name="answer">B. 4</label>${request.url === "/visual" ? '<canvas width="500" height="160"></canvas><script>const c=document.querySelector("canvas").getContext("2d");c.fillStyle="white";c.fillRect(0,0,500,160);c.fillStyle="black";c.font="26px sans-serif";c.fillText("Which number is even? A. 3  B. 4",10,70);</script>' : ""}</section>`);
});
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  // In headed macOS Chrome, captureVisibleTab can clip an emulated viewport
  // to the physical window. Use headless Chrome for fixed-size pixel checks.
  browser = await puppeteer.launch({ executablePath, headless: true, userDataDir: join(root, "profile"), enableExtensions: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter"] });
  await browser.installExtension(extension);
  // Never attach a debugger to the worker: doing so would mask idle shutdown.
  const worker = await browser.waitForTarget(t => t.type() === "service_worker" && t.url().includes("background.js"));
  const options = await browser.newPage();
  await options.goto(`chrome-extension://${new URL(worker.url()).host}/options.html`);
  await options.evaluate(async baseUrl => {
    await chrome.storage.local.set({ settings: { llm: { baseUrl, model: "slow-local", vision: "supported", structuredOutput: "supported", reasoningEffort: "auto", requestTimeoutSeconds: 180, reviewTimeoutSeconds: 20 }, confirmVisionUpload: false, disabledHosts: [] }, savedSecrets: { llmApiKey: "local-mock-only" } });
  }, `${origin}/v1`);
  await options.waitForFunction(async () => (await chrome.scripting.getRegisteredContentScripts()).some(s => s.id === "jev-swot-content"));
  await options.reload({ waitUntil: "networkidle0" });
  await options.waitForFunction(() => document.querySelector('[name="requestTimeoutSeconds"]')?.value === "180");
  // Clear the number field without relying on OS-specific select-all shortcuts.
  const timeoutField = '[name="requestTimeoutSeconds"]';
  await options.$eval(timeoutField, input => { input.value = ""; });
  await options.type(timeoutField, "240");
  const entered = await options.$eval(timeoutField, input => input.value);
  if (entered !== "240") throw new Error(`Unexpected timeout input: ${entered}`);
  await options.click('button[type="submit"]');
  await options.waitForFunction(async () => (await chrome.storage.local.get("settings")).settings.llm.requestTimeoutSeconds === 240);
  await options.reload({ waitUntil: "networkidle0" });
  await options.waitForFunction(() => document.querySelector('[name="requestTimeoutSeconds"]')?.value === "240");
  const setTimeouts = (requestTimeoutSeconds, reviewTimeoutSeconds = 20) => options.evaluate(async values => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, llm: { ...settings.llm, ...values } } });
  }, { requestTimeoutSeconds, reviewTimeoutSeconds });
  await setTimeouts(180);
  console.log("Timeout smoke: configurable waiting limit saves and survives options reload");
  const quiz = await browser.newPage();
  await quiz.setViewport({ width: 1000, height: 800 });
  const pageSession = await quiz.createCDPSession();
  const tree = async () => (await pageSession.send("Accessibility.getFullAXTree")).nodes;
  const text = async () => (await tree()).map(node => node.name?.value ?? "").join(" ");
  const until = async (predicate, label, timeout = 25_000) => {
    const deadline = Date.now() + timeout;
    while (!await predicate()) {
      if (Date.now() >= deadline) throw new Error(`${label}: ${await text()}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const click = async name => {
    const node = (await tree()).find(n => n.role?.value === "button" && n.name?.value === name);
    if (!node) throw new Error(`Missing control ${name}`);
    const { object } = await pageSession.send("DOM.resolveNode", { backendNodeId: node.backendDOMNodeId });
    await pageSession.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){this.click()}", returnByValue: true });
  };
  const trigger = () => quiz.evaluate(() => document.body.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, altKey: true })));
  await quiz.goto(origin, { waitUntil: "networkidle0" });
  await quiz.bringToFront();
  const started = Date.now();
  await trigger();
  await until(async () => (await text()).includes("答案 B"), "slow model did not answer", 80_000);
  if (Date.now() - started < 54_000 || requests.length !== 2 || closed.length) throw new Error("Slow request was aborted or resent");
  console.log("Timeout smoke: real 55-second delayed headers succeed without worker debugger, no abort at 30/45 seconds, no resend");

  mode = "timeout";
  await setTimeouts(15);
  await quiz.goto(`${origin}/visual`, { waitUntil: "networkidle0" });
  const beforeTimeout = requests.length;
  await trigger();
  await expandCompactFailure(pageSession);
  await until(async () => (await text()).includes("模型请求超时"), "timeout was not visible");
  await until(async () => closed.includes(beforeTimeout), "timed-out connection was not aborted");
  if (requests.length !== beforeTimeout + 1 || !(await text()).includes("重试本次识别")) throw new Error("Timed-out vision request was silently resent/fell back or has no retry control");
  const originalImages = requests.at(-1).payload.messages[1].content.filter(p => p.type === "image_url");
  mode = "fast";
  await setTimeouts(180);
  await click("重试本次识别");
  await until(async () => (await text()).includes("答案 B"), "manual retry failed");
  if (requests.length !== beforeTimeout + 3) throw new Error("Manual retry made unexpected model requests");
  if (JSON.stringify(requests[beforeTimeout + 1].payload.messages[1].content.filter(p => p.type === "image_url")) !== JSON.stringify(originalImages)) throw new Error("Retry did not reuse the authorized screenshot");
  console.log("Timeout smoke: vision timeout is visible, connection closes once, no automatic retry/OCR fallback, manual retry reuses original pixels");

  mode = "review-timeout";
  await setTimeouts(180, 5);
  await quiz.goto(origin, { waitUntil: "networkidle0" });
  const beforeReview = requests.length;
  await trigger();
  await until(async () => (await text()).includes("未完成复核"), "configured review timeout did not retain reference");
  if (requests.length !== beforeReview + 2 || !(await text()).includes("参考答案 B")) throw new Error("Review timeout hid reference or resent the answer");
  console.log("Timeout smoke: review has independent configurable deadline and retains marked reference");

  mode = "cancel";
  await setTimeouts(180);
  await quiz.goto(origin, { waitUntil: "networkidle0" });
  const beforeCancel = requests.length;
  await trigger();
  await until(async () => requests.length === beforeCancel + 1, "cancel request did not start");
  await click("取消识别");
  await until(async () => closed.includes(beforeCancel), "manual cancellation did not abort connection");
  if (await quiz.$('[data-jev-swot-root]')) throw new Error("Cancellation left stale UI");
  console.log("Timeout smoke: user cancellation still aborts promptly and dismisses loading");
} finally {
  for (const timer of timers) clearTimeout(timer);
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
