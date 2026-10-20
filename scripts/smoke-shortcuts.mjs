import { expandCompactFailure } from "./overlay-smoke.mjs";
import { isAnswerReview, consistentAnswerReview } from "./answer-review-mock.mjs";
import puppeteer from "puppeteer-core";
import { access, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

let executablePath;
const candidates = process.platform === "darwin"
  ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
  : process.platform === "win32"
    ? [process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe")]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
for (const candidate of [process.env.CHROME_PATH, ...candidates].filter(Boolean)) {
  try { await access(candidate); executablePath = candidate; break; } catch { /* next */ }
}
if (!executablePath) throw new Error("Chrome/Chromium not found; set CHROME_PATH.");
const root = await mkdtemp(join(tmpdir(), "jev-shortcut-smoke-")), extension = join(root, "extension");
await cp(new URL("../dist/", import.meta.url), extension, { recursive: true });
const manifestPath = join(extension, "manifest.json"), manifest = JSON.parse(await readFile(manifestPath, "utf8"));
// Headless CDP cannot trigger an OS-level keyboard shortcut and its activeTab
// grant. Test the exact registered callbacks and give only this test copy
// native screenshot permission. No changes to production code or manifest.
manifest.host_permissions = [...new Set([...manifest.host_permissions, ...manifest.optional_host_permissions, "<all_urls>"])];
await writeFile(manifestPath, JSON.stringify(manifest));
const backgroundPath = join(extension, "assets/background.js");
let background = await readFile(backgroundPath, "utf8");
for (const [event, name] of [["commands.onCommand", "__shortcutHandler"], ["action.onClicked", "__actionHandler"]]) {
  const anchor = `chrome.${event}.addListener(`;
  if (!background.includes(anchor)) throw new Error(`Registered event missing: ${event}`);
  background = background.replace(anchor, `${anchor}globalThis.${name}=`);
}
await writeFile(backgroundPath, background);
let browser, server;
try {
  server = createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/frame") {
      response.end('<!doctype html><html><body style="margin:0"><canvas width="500" height="350"></canvas><script>const c=document.querySelector("canvas").getContext("2d");c.fillStyle="white";c.fillRect(0,0,500,350);c.fillStyle="black";c.font="28px Arial";c.fillText("Which number is even?",20,70);c.fillText("A. 3",20,170);c.fillText("B. 4",20,270)</script></body></html>'); return;
    }
    response.end(`<!doctype html><html><head><style>*{cursor:pointer}body{margin:0}iframe{position:absolute;left:100px;top:100px;width:500px;height:350px;border:0}</style></head><body><iframe src="http://localhost:${server.address().port}/frame"></iframe><div style="height:1500px"></div><script>window.__scrollEvents=0;window.__pointerEvents=0;addEventListener('scroll',()=>window.__scrollEvents++,true);document.addEventListener('pointerdown',()=>window.__pointerEvents++)</script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  browser = await puppeteer.launch({ executablePath, headless: process.platform !== "darwin", userDataDir: join(root, "profile"), enableExtensions: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter"] });
  const quiz = await browser.newPage(), errors = [];
  quiz.on("pageerror", error => errors.push(error.message));
  await quiz.setViewport({ width: 1000, height: 700 });
  await quiz.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "networkidle0" });
  // This tab is deliberately opened before extension installation.
  await browser.installExtension(extension);
  const target = await browser.waitForTarget(target => target.type() === "service_worker" && target.url().includes("background.js"), { timeout: 60000 });
  const worker = await target.createCDPSession(), requests = [];
  const evaluate = async expression => {
    const result = await worker.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(`Worker evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
    return result.result.value;
  };
  const startupDeadline = Date.now() + 15000;
  while (!await evaluate("typeof chrome !== 'undefined' && typeof globalThis.__shortcutHandler === 'function'")) {
    if (Date.now() > startupDeadline) throw new Error("Command callback did not finish registering");
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  await evaluate("chrome.storage.local.set({settings:{llm:{baseUrl:'https://api.openai.com/v1',model:'smoke',vision:'supported',structuredOutput:'supported'},confirmVisionUpload:true,disabledHosts:[],useWebGpu:false},savedSecrets:{llmApiKey:'smoke-only'}})");
  await worker.send("Fetch.enable", { patterns: [{ urlPattern: "https://api.openai.com/*", requestStage: "Request" }] });
  worker.on("Fetch.requestPaused", event => {
    const payload = JSON.parse(event.request.postData);
    if (isAnswerReview(payload)) {
      void worker.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(consistentAnswerReview(payload)) } }] })).toString("base64") });
      return;
    }
    requests.push(payload);
    const data = { answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "Mocked model" };
    void worker.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(data) } }] })).toString("base64") });
  });
  const tabId = await evaluate("chrome.tabs.query({active:true,lastFocusedWindow:true}).then(tabs=>tabs[0].id)");
  const session = await quiz.createCDPSession();
  const text = async () => (await session.send("Accessibility.getFullAXTree")).nodes.map(node => node.name?.value ?? "").join(" ");
  const click = async name => {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const node = nodes.find(node => node.role?.value === "button" && node.name?.value === name);
    if (!node?.backendDOMNodeId) throw new Error(`Missing control ${name}: ${await text()}`);
    const { object } = await session.send("DOM.resolveNode", { backendNodeId: node.backendDOMNodeId });
    await session.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){this.click()}", returnByValue: true });
  };
  const until = async (predicate, label) => {
    const deadline = Date.now() + 15000;
    while (!await predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out ${label}: ${await text()}`);
      await new Promise(resolve => setTimeout(resolve, 60));
    }
  };
  const surface = () => quiz.$('[data-jev-swot-root="selection-surface"]');
  const activate = async expression => {
    await evaluate(expression);
    await until(async () => !!await surface(), "selection starts from browser callback");
    const count = await quiz.$$('[data-jev-swot-root="selection-surface"]');
    if (count.length !== 1) throw new Error("Shortcut created duplicate selection surfaces");
  };
  await activate("globalThis.__shortcutHandler('select-question')");
  const original = await quiz.evaluate(() => ({ html: document.body.innerHTML, cursor: document.documentElement.style.cursor, y: scrollY }));
  if (original.cursor !== "crosshair") throw new Error("No selection cursor after command callback");
  // Repeated callbacks and duplicate injections must not reset the live selection.
  await activate(`globalThis.__shortcutHandler('select-question-alt',{id:${tabId}})`);
  await evaluate(`chrome.scripting.executeScript({target:{tabId:${tabId},frameIds:[0]},files:['assets/content.js']})`);
  await activate(`globalThis.__actionHandler({id:${tabId}})`);
  await quiz.keyboard.press("Escape");
  if (await surface()) throw new Error("Escape failed to cancel selection");
  await activate("globalThis.__shortcutHandler('select-question')");
  // Drag across the actual cross-origin iframe. Its inner events otherwise do
  // not reach a document pointer listener; the selection surface captures them.
  const before = requests.length;
  // DOM insertion can precede Chrome's compositor hit-test update. Wait for
  // the transparent selection surface to cover the iframe before dragging.
  await until(async()=>quiz.evaluate(()=>document.elementFromPoint(105,105)?.getAttribute("data-jev-swot-root")==="selection-surface"),"selection hit testing ready");
  await quiz.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await quiz.mouse.move(105, 105); await quiz.mouse.down();
  await quiz.mouse.move(595, 445, { steps: 5 });
  const box = await quiz.$('[data-jev-swot-root="selection"]');
  if (!box) throw new Error(`Dragging in an iframe did not draw a selection box: ${JSON.stringify(await quiz.evaluate(()=>({events:window.__pointerEvents,cursor:document.documentElement.style.cursor,hit:document.elementFromPoint(105,105)?.outerHTML,surfaces:[...document.querySelectorAll('[data-jev-swot-root]')].map(e=>({root:e.dataset.jevSwotRoot,rect:e.getBoundingClientRect().toJSON(),style:e.getAttribute('style')}))})))}`);
  await quiz.mouse.up();
  if (await surface()) throw new Error("Selection surface leaked into recognition");
  await expandCompactFailure(session);
  await until(async () => (await text()).includes("允许本次上传"), "dragged screenshot reaches consent");
  if (requests.length !== before) throw new Error("Selection uploaded before consent");
  await click("允许本次上传");
  await until(async () => (await text()).includes("答案 B"), "dragged screenshot answer");
  if (requests.length !== before + 1 || !requests.at(-1).messages[1].content.some(part => part.type === "image_url")) throw new Error("Selection did not use the screenshot recognition flow");
  const state = await quiz.evaluate(() => ({ html: document.body.innerHTML, cursor: document.documentElement.style.cursor, y: scrollY, scrolls: window.__scrollEvents }));
  if (state.html !== original.html || state.cursor !== "" || state.y !== original.y || state.scrolls) throw new Error(`Selection failed to restore the page: ${JSON.stringify(state)}`);
  console.log("Shortcut smoke: primary/alternate/custom callbacks with and without a tab, toolbar, old-tab injection, repeated activation, iframe dragging, screenshot answer, Escape and original page restoration verified");
  // Simulate an invalid previous content instance without changing page nodes.
  // New injection must dispose old handlers and attach one live replacement.
  await evaluate(`chrome.scripting.executeScript({target:{tabId:${tabId},frameIds:[0]},func:()=>{globalThis.__jevSwotContent.active=()=>false}})`);
  await evaluate(`chrome.scripting.executeScript({target:{tabId:${tabId},frameIds:[0]},files:['assets/content.js']})`);
  await activate("globalThis.__shortcutHandler('select-question')"); await quiz.keyboard.press("Escape");
  if (await surface() || errors.length) throw new Error(`Reinjection left a broken selection or uncaught errors: ${JSON.stringify(errors)}`);
  console.log("Shortcut smoke: stale instance replacement and duplicate injection leave one live selection with zero uncaught errors");
  await evaluate("chrome.storage.local.get('settings').then(({settings})=>chrome.storage.local.set({settings:{...settings,disabledHosts:['127.0.0.1']}}))");
  await evaluate("globalThis.__shortcutHandler('select-question')");
  if (await surface()) throw new Error("Shortcut ignored the disabled-site setting");
  const badge = await evaluate("chrome.action.getBadgeText({})");
  if (badge !== "!") throw new Error("Shortcut rejection remained silent");
  console.log("Shortcut smoke: disabled sites remain disabled and activation failure is visible in the extension icon");
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await rm(root, { recursive: true, force: true });
}
