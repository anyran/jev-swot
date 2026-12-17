import { expandCompactFailure } from "./overlay-smoke.mjs";
import { isAnswerReview, consistentAnswerReview } from "./answer-review-mock.mjs";
import puppeteer from "puppeteer-core";
import { access, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const normalizeSmokeText = (value) => String(value ?? "").normalize("NFKC").replace(/[\p{P}\p{S}\s]+/gu, " ").trim().toLowerCase();
const smokeHeadless = process.platform !== "darwin";
const platformCandidates = process.platform === "darwin"
  ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
  : process.platform === "win32"
    ? [
        process.env.ProgramFiles ? join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe") : undefined,
        process.env["ProgramFiles(x86)"] ? join(process.env["ProgramFiles(x86)"], "Google/Chrome/Application/chrome.exe") : undefined,
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe") : undefined
      ]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
const candidates = [process.env.CHROME_PATH, ...platformCandidates].filter(Boolean);
let executablePath;
for (const candidate of candidates) { try { await access(candidate); executablePath = candidate; break; } catch { /* try next */ } }
if (!executablePath) throw new Error("Chrome/Chromium not found; set CHROME_PATH to run the extension smoke test.");
const extensionPath = fileURLToPath(new URL("../dist/", import.meta.url)), userDataDir = await mkdtemp(join(tmpdir(), "jev-swot-smoke-profile-"));
const smokeExtensionRoot = await mkdtemp(join(tmpdir(), "jev-swot-smoke-extension-"));
const smokeExtensionPath = join(smokeExtensionRoot, "extension");
await cp(extensionPath, smokeExtensionPath, { recursive: true });
// captureVisibleTab reads the native tab surface. Keep DOM coordinates on
// that same surface, including in headed macOS Chrome with window decorations.
const smokeChromeArgs = ["--window-size=1100,850", "--no-sandbox", "--disable-dev-shm-usage", "--disable-crash-reporter"];
const smokeManifestPath = join(smokeExtensionPath, "manifest.json");
const smokeManifest = JSON.parse(await readFile(smokeManifestPath, "utf8"));
// Grant native screenshot permission only in this isolated test copy.
// Production uses the browser command activeTab gesture, which CDP cannot grant.
smokeManifest.host_permissions = [...new Set([...(smokeManifest.host_permissions ?? []), ...(smokeManifest.optional_host_permissions ?? []), "<all_urls>"])];
await writeFile(smokeManifestPath, `${JSON.stringify(smokeManifest, null, 2)}\n`);
let browser, server, frameServer;
try {
  browser = await puppeteer.launch({ executablePath, headless: smokeHeadless, defaultViewport: null, userDataDir, enableExtensions: true, args: smokeChromeArgs });
  await browser.installExtension(smokeExtensionPath);
  let target;
  try {
    // macOS runners can take considerably longer to expose an MV3 worker after
    // Chrome has unpacked a large extension containing OCR models. Keep this
    // startup wait independent from the per-flow assertions below.
    target = await browser.waitForTarget((item) => item.type() === "service_worker" && item.url().includes("assets/background.js"), { timeout: 60_000 });
  } catch (error) {
    const targets = browser.targets().map((item) => ({ type: item.type(), url: item.url() }));
    throw new Error(`Extension service worker did not start; observed targets: ${JSON.stringify(targets)}`, { cause: error });
  }
  const extensionId = new URL(target.url()).host;
  const workerSession = await target.createCDPSession(); let jevRequests = 0, llmRequests = 0, visionRequests = 0, directAnswerRequests = 0, rawAnswerRequests = 0, forceVisionUnsupported = false, forceVisionMissingContext = false, forceStructuredMissingIgnored = false, multipleJevTargetsExplicit = false; const jevQuestionStems = [], jevRequestBodies = [];
  let plainConnectionProbe = false;
  await workerSession.send("Fetch.enable", { patterns: [{ urlPattern: "https://api.typesafe.ai/*", requestStage: "Request" }, { urlPattern: "https://api.openai.com/*", requestStage: "Request" }] });
  workerSession.on("Fetch.requestPaused", (event) => {
    if (event.request.url.startsWith("https://api.typesafe.ai/") && event.request.url.endsWith("/v1/systemone")) {
      jevRequests++;
      const requestBody = event.request.postData ?? "";
      jevRequestBodies.push(requestBody);
      let payload;
      try { payload = JSON.parse(requestBody); } catch { payload = undefined; }
      if (typeof payload?.state?.stem === "string") jevQuestionStems.push(payload.state.stem);
      const questionEntries = Object.entries(payload?.questions ?? {});
      const multiple = questionEntries.length > 0 && questionEntries.every(([, value]) => value?.type === "noul");
      if (multiple) {
        multipleJevTargetsExplicit = questionEntries.every(([id, value]) => value?.instructions?.optionId === id && !String(JSON.stringify(value?.instructions)).includes("Correct"));
      }
      const answers = multiple
        ? Object.fromEntries(questionEntries.map(([id], index) => [id, { type: "noul", noul: index === 0 ? 0.8 : 0.35 }]))
        : { answer: { type: "choice", choice: "option_2", confidence: 0.92, probabilities: { option_1: 0.08, option_2: 0.92 } } };
      void workerSession.send("Fetch.fulfillRequest", {
        requestId: event.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "content-type", value: "application/json" }],
        body: Buffer.from(JSON.stringify({ model: "jev-smoke", answers })).toString("base64")
      });
      return;
    }
    if (event.request.url.startsWith("https://api.openai.com/") || event.request.url.startsWith("https://api.typesafe.ai/")) {
      const payload = JSON.parse(event.request.postData);
      if (isAnswerReview(payload)) {
        void workerSession.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(consistentAnswerReview(payload)) } }] })).toString("base64") });
        return;
      }
      llmRequests++;
      const isVisionRequest = event.request.postData?.includes("image_url") === true;
      if (isVisionRequest) visionRequests++;
      if (forceVisionUnsupported && isVisionRequest) {
        void workerSession.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 400, responseHeaders: [{ name: "content-type", value: "text/plain" }], body: Buffer.from("image_url is not supported").toString("base64") });
        return;
      }
      if (payload.messages[0]?.content?.includes("这是连接测试")) {
        const content = plainConnectionProbe ? "4" : JSON.stringify({ answer: "4" });
        void workerSession.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ choices: [{ message: { content } }] })).toString("base64") });
        return;
      }
      if (event.request.postData?.includes('"stream":true')) {
        const stream = 'data: {"choices":[{"delta":{"content":"答案是 B"}}]}\n\ndata: [DONE]\n\n';
        void workerSession.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/event-stream" }], body: Buffer.from(stream).toString("base64") });
        return;
      }
      if (event.request.postData?.includes("answerOptionIds")) {
        directAnswerRequests++;
        const direct = { answerOptionIds: ["option_2"], explanation: "4 是偶数。", knowledgePoints: ["偶数可被 2 整除"], uncertainty: "题干信息充分。" };
        void workerSession.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(direct) } }] })).toString("base64") });
        return;
      }
      if (event.request.postData?.includes("rawText")) {
        rawAnswerRequests++;
        const direct = { answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: ["偶数可被 2 整除"], uncertainty: "题干信息充分。" };
        void workerSession.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(direct) } }] })).toString("base64") });
        return;
      }
      if (payload.messages[0]?.content?.includes("视觉题目答题器")) {
        const direct = { answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: ["偶数"], uncertainty: "题干信息充分。" };
        void workerSession.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(direct) } }] })).toString("base64") });
        return;
      }
      let ocrLineIds = ["line_1", "line_2", "line_3"];
      if (!isVisionRequest && event.request.postData?.includes('"orderedText"')) {
        try {
          const outer = JSON.parse(event.request.postData);
          const content = outer.messages?.[1]?.content;
          const ocrPayload = typeof content === "string" ? JSON.parse(content) : undefined;
          const ids = Array.isArray(ocrPayload?.lines) ? ocrPayload.lines.map((line) => line?.id).filter((id) => typeof id === "string") : [];
          if (ids.length >= 3) ocrLineIds = ids.slice(0, 3);
        } catch { /* keep deterministic smoke IDs when a provider reshapes the request */ }
      }
      const structured = { questionType: "single", stem: "Which number is even?", context: "", visualDependency: forceVisionMissingContext && isVisionRequest, visualDependencyReason: "", ...(forceStructuredMissingIgnored ? {} : { ignoredText: "Correct answer: B\nExplanation: even numbers are divisible by two", stemLineIds: [ocrLineIds[0]], optionLineIds: [ocrLineIds[1], ocrLineIds[2]], ignoredLineIds: [] }), options: [{ label: "A", text: "3" }, { label: "B", text: "4 Correct answer: B" }] };
      void workerSession.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(structured) } }] })).toString("base64") });
    }
  });
  console.log("Smoke: service worker ready");
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: "domcontentloaded" });
  const title = await page.$eval("h1", (element) => element.textContent);
  if (title !== "做题 Jev 设置") throw new Error(`Unexpected options title: ${title}`);
  await page.waitForFunction(() => [...document.querySelectorAll("label")].some(label => label.textContent === "API Key" && label.querySelector("input")?.value === "magpie"));
  const defaultModel = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("label")].filter(label => ["Base URL", "模型名称", "API Key"].includes(label.textContent)).map(label => [label.textContent, label.querySelector("input").value])));
  if (defaultModel["Base URL"] !== "http://127.0.0.1:3425/v1" || defaultModel["模型名称"] !== "Auto" || defaultModel["API Key"] !== "magpie") throw new Error("Local model defaults were not populated");
  await page.$eval('[name="hintFontSize"]', input => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "32");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.focus('[name="hintOpacity"]');
  await page.keyboard.press("End");
  await page.select('[name="hintColorMode"]', "custom");
  await page.$eval('[name="hintColor"]', input => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "#cc2233");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const preview = await page.$eval(".hint-preview span", element => { const style = getComputedStyle(element); return { fontSize: style.fontSize, opacity: style.opacity, color: style.color }; });
  if (preview.fontSize !== "32px" || preview.opacity !== "1" || preview.color !== "rgb(204, 34, 51)") throw new Error(`Hint preview did not update: ${JSON.stringify(preview)}`);
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => document.querySelector(".message")?.textContent.includes("设置已保存"));
  await page.reload({ waitUntil: "networkidle0" });
  const savedHintStyle = await page.evaluate(async () => (await chrome.storage.local.get("settings")).settings.hintStyle);
  if (savedHintStyle.fontSize !== 32 || savedHintStyle.opacity !== 1 || savedHintStyle.color !== "#cc2233") throw new Error("Hint styles were not persisted by the settings form");
  console.log("Settings smoke: local model defaults, custom hint preview, save and reload passed");
  const commands = await page.evaluate(() => chrome.commands.getAll());
  if (!commands.some((command) => command.name === "select-question") || !commands.some((command) => command.name === "select-question-alt")) throw new Error(`Manifest commands are not registered: ${JSON.stringify(commands)}`);
  console.log(`Smoke: commands registered ${commands.map((command) => `${command.name}=${command.shortcut || "unassigned"}`).join(", ")}`);
  const permissions = await page.evaluate(() => chrome.permissions.getAll());
  console.log(`Smoke: granted origins ${permissions.origins?.join(", ") ?? "none"}`);
  const setSmokeSecrets = async (secrets) => page.evaluate(async (value) => {
    await Promise.all([
      chrome.storage.session.set({ secrets: value }),
      chrome.storage.local.set({ savedSecrets: value })
    ]);
  }, secrets);
  await setSmokeSecrets({ llmApiKey: "smoke-llm" });
  await page.evaluate(() => chrome.storage.local.set({ settings: { jev: { endpoint: "not configured", model: "" }, llm: { baseUrl: "https://api.typesafe.ai/v1", model: "smoke-model", vision: "unsupported", structuredOutput: "auto" } } }));
  await page.reload({ waitUntil: "networkidle0" });
  const jevBeforeProbe = jevRequests;
  await page.click('[data-action="test-connections"]');
  await page.waitForFunction(() => document.querySelector(".message")?.textContent.includes("普通模型：连接正常"));
  const modelOnlyReport = await page.$eval(".message", node => node.textContent);
  if (!modelOnlyReport.includes("JEV：未配置，已跳过") || modelOnlyReport.includes("检测失败") || jevRequests !== jevBeforeProbe) throw new Error(`Ordinary-model-only detection failed: ${modelOnlyReport}`);
  if (await page.$eval('[data-action="test-connections"]', button => button.disabled)) throw new Error("Detection button stayed disabled after completion");
  plainConnectionProbe = true;
  await page.click('[data-action="test-connections"]');
  await page.waitForFunction(() => document.querySelector(".message")?.textContent.includes("本次格式未通过检测"));
  if (!(await page.$eval(".message", node => node.textContent)).includes("普通模型：连接正常")) throw new Error("Plain-text response was misreported as connection failure");
  plainConnectionProbe = false;
  forceVisionUnsupported = true;
  await page.evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, llm: { ...settings.llm, vision: "auto" } } });
  });
  await page.reload({ waitUntil: "networkidle0" });
  await page.click('[data-action="test-connections"]');
  await page.waitForFunction(() => document.querySelector(".message")?.textContent.includes("模型不支持，使用本地 OCR"));
  const textOnlyReport = await page.$eval(".message", node => node.textContent);
  if (textOnlyReport.includes("检测失败") || !textOnlyReport.includes("普通模型：连接正常") || jevRequests !== jevBeforeProbe) throw new Error(`Image capability failure hid text connectivity: ${textOnlyReport}`);
  forceVisionUnsupported = false;
  console.log("Connection smoke: real settings button, ordinary model only, empty/invalid JEV config skipped with no JEV request, plain text accepted, unsupported images isolated, button recovers");
  await setSmokeSecrets({ typeSafeApiKey: "smoke-only", llmApiKey: "smoke-llm" });
  await page.evaluate(() => chrome.storage.local.set({ settings: { llm: { baseUrl: "https://api.typesafe.ai/v1", model: "smoke-model", vision: "unsupported", structuredOutput: "unsupported" }, ocrThreshold: 0.5, useWebGpu: false, confirmVisionUpload: true, disabledHosts: [] } }));
  await page.reload({ waitUntil: "domcontentloaded" });
  const persisted = await page.evaluate(() => chrome.storage.local.get(["settings", "savedSecrets"]));
  if (persisted.settings?.llm?.model !== "smoke-model" || persisted.savedSecrets?.typeSafeApiKey !== "smoke-only" || persisted.savedSecrets?.llmApiKey !== "smoke-llm") throw new Error(`Local configuration did not survive an options-page restart: ${JSON.stringify(persisted)}`);
  let pageAccessGranted = await page.evaluate(() => chrome.permissions.contains({ origins: ["http://*/*", "https://*/*"] }));
  if (!pageAccessGranted) {
    if (!await page.$('[data-action="enable-page-access"]')) throw new Error("Optional page-access button is missing before permission request");
    await page.click('[data-action="enable-page-access"]');
    await new Promise((resolve) => setTimeout(resolve, 500));
    pageAccessGranted = await page.evaluate(() => chrome.permissions.contains({ origins: ["http://*/*", "https://*/*"] }));
  }
  if (pageAccessGranted) {
    await page.waitForFunction(async () => {
      const [script] = await chrome.scripting.getRegisteredContentScripts({ ids: ["jev-swot-content"] });
      return script?.allFrames === true;
    }, { timeout: 5_000 });
    console.log("Smoke: optional page access granted and persistent content script registered");
  } else {
    console.log("Smoke: optional page access was not granted by headless Chrome; page gesture checks remain in the manual release checklist");
  }
  console.log("Smoke: options page ready; running packaged OCR");
  const ocr = await page.evaluate(async () => {
    if (!await chrome.offscreen.hasDocument()) await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: [chrome.offscreen.Reason.BLOBS], justification: "Release smoke test for packaged local OCR" });
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "OCR", imageDataUrl: canvas.toDataURL("image/png"), rect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, devicePixelRatio: 1, useWebGpu: true });
  });
  if (!ocr?.ok || typeof ocr.text !== "string" || ocr.text.trim().length < 3) throw new Error(`Packaged OCR smoke test failed: ${JSON.stringify(ocr)}`);
  const ocrText = ocr.text.toLowerCase();
  if (!ocrText.includes("even") || !ocrText.includes("3") || !ocrText.includes("4")) throw new Error(`Packaged OCR did not recover the expected test question text: ${JSON.stringify({ text: ocr.text, confidence: ocr.confidence, backend: ocr.backend })}`);
  const codeOcr = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 1000; canvas.height = 320;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0,0,canvas.width,canvas.height); context.fillStyle="black"; context.font="42px monospace";
    [["if a == 1:",40],["print(a, 2)",120],["print(3)",40]].forEach(([text,x],i)=>context.fillText(text,x,70+i*85));
    return chrome.runtime.sendMessage({type:"OCR",imageDataUrl:canvas.toDataURL("image/png"),rect:{x:0,y:0,width:canvas.width,height:canvas.height},devicePixelRatio:1,useWebGpu:false});
  });
  const canonical = text => text.normalize("NFKC").replace(/\s+/g,"").toLowerCase();
  const indented = codeOcr?.boxes?.find(box=>canonical(box.text).includes("print(a,2)"));
  const outer = codeOcr?.boxes?.find(box=>canonical(box.text).includes("print(3)"));
  if (!codeOcr?.ok || !indented || !outer || indented.x < outer.x + 40) throw new Error(`Code OCR punctuation/indent evidence regression: ${JSON.stringify({text:codeOcr?.text,boxes:codeOcr?.boxes})}`);
  console.log(`Packaged code OCR: parentheses/comma preserved, indented line x=${Math.round(indented.x)} vs ${Math.round(outer.x)}, backend=${codeOcr.backend}`);
  if (pageAccessGranted) {
    console.log("Smoke: OCR ready; testing read-only page interaction");
    frameServer = createServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html><html><body><div style="height:7200px"></div><section class="question"><h2>Which question is inside a cross-origin frame?</h2><label><input type="radio">A. No</label><label><input type="radio">B. Yes</label></section><section class="question"><h2>如图，which option matches the diagram?</h2><canvas width="200" height="90"></canvas><label><input type="radio">A. No</label><label><input type="radio">B. Yes</label></section><script>window.__scrollEvents=0;scrollTo(0,80);setTimeout(()=>addEventListener('scroll',()=>window.__scrollEvents++),100)</script></body></html>`);
    });
    await new Promise((resolve) => frameServer.listen(0, "127.0.0.1", resolve));
    const frameAddress = frameServer.address();
    server = createServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/lifecycle") {
        response.end('<!doctype html><html><body><section class="question"><h2>Which number is even?</h2><canvas width="200" height="90"></canvas><label><input type="radio">A. 3</label><label><input type="radio">B. 4</label></section></body></html>');
        return;
      }
      response.end(`<!doctype html><html><body><main>
        <section id="question"><h2>2 + 2 等于多少？</h2><label id="choice-a"><input type="radio" name="answer">A. 3</label><label><input type="radio" name="answer">B. 4</label></section>
        <div style="height:12000px"></div>
        <section id="far-question"><h2>What is the final question on this long page?</h2><label><input type="radio">A. Begin</label><label><input type="radio">B. End</label></section>
        <div id="nested-list" style="height:240px;overflow-y:auto"><div style="height:2200px"></div><section class="question"><h2>Which option is at the end of a nested scroll panel?</h2><label><input type="radio">A. Start</label><label><input type="radio">B. End</label></section></div>
        <quiz-question></quiz-question>
        <section class="question"><h2>Which number is even?</h2><canvas width="200" height="90"></canvas><label><input type="radio">A. 3</label><label><input type="radio">B. 4</label></section>
        <iframe id="embedded-question" srcdoc='<section class="question"><h2>Which question is inside an embedded frame?</h2><label><input type="radio">A. No</label><label><input type="radio">B. Yes</label></section>'></iframe>
        <iframe id="cross-origin-question" src="http://127.0.0.1:${frameAddress.port}/frame.html"></iframe>
        </main><script>document.querySelector('quiz-question').attachShadow({mode:'open'}).innerHTML='<section class="question"><h2>Which question is inside an open shadow root?</h2><label><input type="radio">A. No</label><label><input type="radio">B. Yes</label></section>'</script></body></html>`);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const questionPage = await browser.newPage();
    await questionPage.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "networkidle0" });
    await page.evaluate(async () => {
      const stored = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: { ...stored.settings, llm: { ...stored.settings.llm, vision: "auto" }, disabledHosts: ["127.0.0.1"] } });
    });
    await questionPage.reload({ waitUntil: "networkidle0" });
    await questionPage.$eval("#choice-a", (element) => element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, altKey: true })));
    if (await questionPage.$('[data-jev-swot-root]')) throw new Error("Disabled site displayed a results panel");
    await page.evaluate(async () => {
      const stored = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: { ...stored.settings, disabledHosts: [] } });
    });
    await questionPage.reload({ waitUntil: "networkidle0" });
    // Paint the offscreen frame once before measuring extension activity.
    // Chrome may otherwise deliver its initial scroll event only when the
    // later capture activates the tab, long after a fixed delay has elapsed.
    await questionPage.bringToFront();
    await questionPage.$eval("#cross-origin-question", element => element.scrollIntoView());
    const scanFrame = questionPage.frames().find(frame => frame.url().includes(`${frameAddress.port}/frame.html`));
    await scanFrame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await questionPage.evaluate(() => {
      scrollTo(0,100);document.querySelector('#nested-list').scrollTop=160;
      window.__bodyBefore=document.body.innerHTML;window.__scrollEvents=0;
      setTimeout(()=>{addEventListener('scroll',()=>window.__scrollEvents++,true)},100);
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // Start counting at the scan boundary, after fixture scrolling settled.
    await scanFrame.evaluate(async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
      window.__scrollEvents = 0;
    });
    const requestsBefore = jevRequests, stemsBefore = jevQuestionStems.length, visionBefore = visionRequests;
    const tabsBefore = (await browser.pages()).length;
    await questionPage.$eval("#choice-a", (element) => element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, altKey: true })));
    await questionPage.waitForSelector('[data-jev-swot-root]');
    const pageSession = await questionPage.createCDPSession();
    const deadline = Date.now()+60_000;
    while (true) {
      const { nodes: current } = await pageSession.send("Accessibility.getFullAXTree");
      const text = current.map((node) => node.name?.value).join(" ");
      if (text.includes("允许本次上传") && text.includes("已处理 5 / 5 题")) break;
      if (Date.now() > deadline) throw new Error(`Current-view screenshot did not reach vision consent: ${text}`);
      await new Promise((resolve) => setTimeout(resolve,50));
    }
    if (!await questionPage.$('[data-jev-swot-root="page-results"]')) throw new Error("Mixed batch results did not appear");
    const state = await questionPage.evaluate(() => ({ scrollY, nestedY:document.querySelector('#nested-list').scrollTop, events:window.__scrollEvents, bodyUnchanged:window.__bodyBefore===document.body.innerHTML, checked:!!document.querySelector('input:checked') }));
    if (state.scrollY!==100 || state.nestedY!==160 || !state.bodyUnchanged || state.checked) throw new Error(`Read-only scan modified the original page: ${JSON.stringify(state)}`);
    if ((await browser.pages()).length !== tabsBefore) throw new Error("Read-only scan opened another tab");
    const crossFrame = questionPage.frames().find((frame) => frame.url().includes(`${frameAddress.port}/frame.html`));
    const frameState = await crossFrame.evaluate(() => ({y:scrollY,events:window.__scrollEvents}));
    if (frameState.y !== 80 || frameState.events !== 0) throw new Error(`Read-only frame scan scrolled: ${JSON.stringify(frameState)}`);
    const scannedStems = jevQuestionStems.slice(stemsBefore);
    if (jevRequests !== requestsBefore + 4 || scannedStems.length !== 4 || visionRequests !== visionBefore || scannedStems.some(stem => /frame|diagram/i.test(stem))) throw new Error(`Loaded text questions were not isolated from image/frame consent: ${JSON.stringify(scannedStems)}`);
    // Open a completed text row to retain the existing live hint-style check.
    let nodes = (await pageSession.send("Accessibility.getFullAXTree")).nodes;
    const review = nodes.find(node => node.role?.value === "button" && node.name?.value === "详情 / 校正");
    let control = await pageSession.send("DOM.resolveNode", { backendNodeId: review.backendDOMNodeId });
    await pageSession.send("Runtime.callFunctionOn", { objectId: control.object.objectId, functionDeclaration: "function(){this.click()}", returnByValue: true });
    nodes = (await pageSession.send("Accessibility.getFullAXTree")).nodes;
    const details = nodes.find(node => node.role?.value === "button" && node.name?.value === "查看详情");
    control = await pageSession.send("DOM.resolveNode", { backendNodeId: details.backendDOMNodeId });
    await pageSession.send("Runtime.callFunctionOn", { objectId: control.object.objectId, functionDeclaration: "function(){this.click()}", returnByValue: true });
    await page.evaluate(async () => {
      const { settings } = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: { ...settings, hintStyle: { fontSize: 32, opacity: .25, color: "#cc2233" } } });
    });
    await questionPage.waitForFunction(() => {
      const host = document.querySelector('[data-jev-swot-root="true"]');
      return host && getComputedStyle(host).getPropertyValue("--jev-hint-font-size") === "32px";
    });
    const { nodes: styleNodes } = await pageSession.send("Accessibility.getFullAXTree");
    const collapse = styleNodes.find(node => node.role?.value === "button" && node.name?.value === "收起详情");
    const { object: collapseObject } = await pageSession.send("DOM.resolveNode", { backendNodeId: collapse.backendDOMNodeId });
    const styledHint = await pageSession.send("Runtime.callFunctionOn", {
      objectId: collapseObject.objectId,
      functionDeclaration: `function() {
        const root = this.getRootNode(); this.click();
        const answer = root.querySelector('.answer-compact');
        const text = getComputedStyle(answer.querySelector('strong'));
        return {fontSize:text.fontSize,color:text.color,opacity:getComputedStyle(answer).opacity};
      }`, returnByValue: true
    });
    const hint = styledHint.result.value;
    if (hint?.fontSize !== "32px" || hint?.opacity !== "0.25" || hint?.color !== "rgb(204, 34, 51)") throw new Error(`Open-page hint styles did not update: ${JSON.stringify(hint)}`);
    console.log("Settings smoke: saved style broadcast updates rendered text on an already-open page");
    await pageSession.detach();
    await page.evaluate(async () => {
      const stored = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({settings:{...stored.settings,llm:{...stored.settings.llm,vision:"unsupported"}}});
    });
    visionRequests = 0;
    console.log("Smoke: foreground scrolling capture without start confirmation, reading position restored, no DOM changes/new tabs, upload consent preserved");
  }
  const directAnswer = await page.evaluate(async () => {
    await Promise.all([chrome.storage.session.set({ secrets: { llmApiKey: "smoke-llm" } }), chrome.storage.local.set({ savedSecrets: { llmApiKey: "smoke-llm" } })]);
    const question = { source: "dom", questionType: "single", stem: "Which number is even?", options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] };
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question, captureAuthorized: true });
  });
  if (!directAnswer?.ok || directAnswer.directAnswer?.answerLabels?.join(",") !== "B" || !String(directAnswer.diagnostic).includes("未配置 JEV")) throw new Error(`Ordinary-model direct answer smoke failed: ${JSON.stringify(directAnswer)}`);
  if (directAnswerRequests !== 1) throw new Error(`Ordinary-model direct answer request was not observed exactly once (direct=${directAnswerRequests})`);
  const rawOcrFallback = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, captureAuthorized: true });
  });
  if (!rawOcrFallback?.ok || rawOcrFallback.directAnswer?.answerLabels?.join(",") !== "B" || !rawOcrFallback.detailToken) throw new Error(`Raw OCR ordinary-model fallback failed: ${JSON.stringify(rawOcrFallback)}`);
  if (rawAnswerRequests !== 1 || visionRequests !== 0) throw new Error(`Raw OCR fallback used an unexpected model path (raw=${rawAnswerRequests}, vision=${visionRequests})`);
  const rawOcrDetails = await page.evaluate(async (detailToken) => chrome.runtime.sendMessage({ type: "LOAD_DETAILS", requestId: crypto.randomUUID(), detailToken }), rawOcrFallback.detailToken);
  const normalizedRawOcrStem = rawOcrDetails?.question?.stem?.normalize("NFKC").replace(/[\p{P}\p{S}\s]+/gu, " ").trim().toLowerCase();
  if (!rawOcrDetails?.ok || normalizedRawOcrStem !== "which number is even" || rawOcrDetails.directAnswer?.answerLabels?.join(",") !== "B") throw new Error(`Raw OCR details did not return the separated question: ${JSON.stringify(rawOcrDetails)}`);
  const screenshotWithoutGesture = await page.evaluate(() => chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: 320, height: 120 }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, captureAuthorized: false }));
  if (screenshotWithoutGesture?.code !== "CAPTURE_REQUIRES_SHORTCUT") throw new Error(`Screenshot fallback bypassed the explicit gesture gate: ${JSON.stringify(screenshotWithoutGesture)}`);
  await setSmokeSecrets({ typeSafeApiKey: "smoke-only", llmApiKey: "smoke-llm" });
  const jevRequestsBeforeFallback = jevRequests;
  const fallback = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, captureAuthorized: true });
  });
  if (!fallback?.ok || !fallback.probability) throw new Error(`OCR fallback smoke returned an invalid response: ${JSON.stringify(fallback)}`);
  if (!fallback.question?.warnings?.includes("VISION_MODEL_UNSUPPORTED")) throw new Error(`Configured non-vision model did not expose the local OCR fallback warning: ${JSON.stringify(fallback.question?.warnings)}`);
  const fallbackJevInputs = jevRequestBodies.slice(jevRequestsBeforeFallback).map(normalizeSmokeText);
  if (fallbackJevInputs.some((body) => body.includes("correct answer") || body.includes("explanation"))) throw new Error("OCR structure model's excluded answer/explanation text reached the JEV request");
  if (!fallbackJevInputs.some((body) => body.includes("which number is even"))) throw new Error("OCR question stem was not preserved in the JEV request");
  if (llmRequests === 0 || jevRequests <= jevRequestsBeforeFallback) throw new Error(`OCR fallback smoke request chain was not observed (llm=${llmRequests}, vision=${visionRequests}, jev=${jevRequests}, before=${jevRequestsBeforeFallback})`);
  if (visionRequests !== 0) throw new Error("Canvas OCR smoke unexpectedly uploaded an image to the vision model");
  await setSmokeSecrets({ typeSafeApiKey: "smoke-only" });
  const reviewRequired = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, captureAuthorized: true });
  });
  if (reviewRequired?.ok || reviewRequired?.code !== "STRUCTURE_REVIEW_REQUIRED") throw new Error(`OCR without a text model bypassed structure review: ${JSON.stringify(reviewRequired)}`);
  await setSmokeSecrets({ typeSafeApiKey: "smoke-only", llmApiKey: "smoke-llm" });
  await page.evaluate(() => chrome.storage.local.set({ settings: { llm: { baseUrl: "https://api.typesafe.ai/v1", model: "smoke-model", vision: "auto", structuredOutput: "unsupported" }, ocrThreshold: 0.5, useWebGpu: false, confirmVisionUpload: true, disabledHosts: [] } }));
  const consent = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, captureAuthorized: true });
  });
  if (consent?.ok || consent?.code !== "VISION_CONSENT_REQUIRED") throw new Error(`Vision consent was not enforced: ${JSON.stringify(consent)}`);
  const localOnly = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, visionConsent: "deny", captureAuthorized: true });
  });
  if (!localOnly?.ok || !localOnly.probability) throw new Error(`Local-only OCR fallback returned an invalid response: ${JSON.stringify(localOnly)}`);
  if (visionRequests !== 0) throw new Error(`Local-only OCR unexpectedly uploaded an image to the vision model (vision=${visionRequests})`);
  const visionRequestsBeforeSuccess = visionRequests;
  const visionSuccess = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, visionConsent: "allow", captureAuthorized: true });
  });
  if (!visionSuccess?.ok || visionSuccess.directAnswer?.answerLabels?.join(",") !== "B" || !visionSuccess.detailToken) throw new Error(`Vision direct-answer smoke returned an invalid response: ${JSON.stringify(visionSuccess)}`);
  if (visionRequests !== visionRequestsBeforeSuccess + 1) throw new Error(`Successful vision recognition did not upload exactly one image (vision=${visionRequests})`);
  const visionDetails = await page.evaluate(async (detailToken) => chrome.runtime.sendMessage({ type: "LOAD_DETAILS", requestId: crypto.randomUUID(), detailToken }), visionSuccess.detailToken);
  if (!visionDetails?.ok || visionDetails.question?.stem !== "Which number is even?" || visionDetails.directAnswer?.answerLabels?.join(",") !== "B") throw new Error(`Vision details did not lazily return the separated question: ${JSON.stringify(visionDetails)}`);
  forceStructuredMissingIgnored = true;
  const requestsBeforeMissingLedger = jevRequests, llmBeforeMissingLedger = llmRequests;
  const missingLedger = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, visionConsent: "deny", captureAuthorized: true });
  });
  if (missingLedger?.ok || missingLedger?.code !== "MODEL_REQUEST_FAILED" || !missingLedger.message.includes("已重试 3 次") || llmRequests !== llmBeforeMissingLedger + 4) throw new Error(`Missing OCR exclusion ledger bypassed structure review: ${JSON.stringify(missingLedger)}`);
  if (jevRequests !== requestsBeforeMissingLedger) throw new Error("Missing OCR exclusion ledger reached JEV");
  forceStructuredMissingIgnored = false;
  forceVisionMissingContext = true;
  const requestsBeforeMissingVisionContext = jevRequests;
  const missingVisionContext = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, visionConsent: "allow", captureAuthorized: true });
  });
  if (!missingVisionContext?.ok || missingVisionContext.directAnswer?.answerLabels?.join(",") !== "B") throw new Error(`Vision answer-first path failed when detailed context was incomplete: ${JSON.stringify(missingVisionContext)}`);
  if (jevRequests !== requestsBeforeMissingVisionContext) throw new Error("Vision answer-first path unexpectedly reached JEV");
  forceVisionMissingContext = false;
  forceVisionUnsupported = true;
  const visionRequestsBeforeFallback = visionRequests;
  const visionFallback = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 900; canvas.height = 340;
    const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = "black"; context.font = "42px Arial";
    ["Which number is even?", "A. 3", "B. 4"].forEach((line, index) => context.fillText(line, 40, 75 + index * 90));
    return chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "dom", questionType: "unknown", stem: "", options: [], sourceRect: { x: 0, y: 0, width: canvas.width, height: canvas.height }, recognitionConfidence: 0.2, warnings: ["INCOMPLETE_OPTIONS"] }, screenshot: canvas.toDataURL("image/png"), devicePixelRatio: 1, visionConsent: "allow", captureAuthorized: true });
  });
  if (!visionFallback?.ok || !visionFallback.probability) throw new Error(`Vision 400 fallback smoke returned an invalid response: ${JSON.stringify(visionFallback)}`);
  if (!visionFallback.question?.warnings?.includes("VISION_MODEL_UNSUPPORTED")) throw new Error(`Vision capability fallback did not expose the unsupported-model warning: ${JSON.stringify(visionFallback.question?.warnings)}`);
  if (visionRequests !== visionRequestsBeforeFallback + 1) throw new Error(`Vision capability fallback was not exercised exactly once (vision=${visionRequests})`);
  const explanation = await page.evaluate(() => new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: "jev-swot-explanation" }); let text = "";
    const timeout = setTimeout(() => { port.disconnect(); reject(new Error("streaming explanation timed out")); }, 10_000);
    port.onMessage.addListener((message) => {
      if (message.type === "chunk") text += message.chunk ?? "";
      if (message.type === "error") { clearTimeout(timeout); port.disconnect(); reject(new Error(message.message ?? "streaming explanation failed")); }
      if (message.type === "done") { clearTimeout(timeout); port.disconnect(); resolve(text); }
    });
    port.postMessage({ question: { source: "user-edited", questionType: "single", stem: "Which number is even?", options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] }, probability: { mode: "single-distribution", options: [{ id: "option_1", label: "A", probability: 0.08 }, { id: "option_2", label: "B", probability: 0.92 }], confidence: 0.92, model: "jev-smoke" } });
  }));
  if (explanation !== "答案是 B") throw new Error(`Streaming explanation smoke returned ${JSON.stringify(explanation)}`);
  const multiple = await page.evaluate(() => chrome.runtime.sendMessage({ type: "ANALYZE", requestId: crypto.randomUUID(), question: { source: "user-edited", questionType: "multiple", stem: "请选择所有偶数。", options: [{ id: "option_1", label: "A", text: "2" }, { id: "option_2", label: "B", text: "3" }], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] }, captureAuthorized: false }));
  if (!multiple?.ok || multiple.probability?.mode !== "independent-selection" || multiple.probability.options.length !== 2) throw new Error(`Multiple-choice Noul smoke returned an invalid response: ${JSON.stringify(multiple)}`);
  if (!multipleJevTargetsExplicit) throw new Error("Multiple-choice Noul request did not identify each target option without embedding option text");
  await browser.close();
  browser = await puppeteer.launch({ executablePath, headless: smokeHeadless, defaultViewport: null, userDataDir, enableExtensions: true, args: smokeChromeArgs });
  await browser.installExtension(smokeExtensionPath);
  await browser.waitForTarget((item) => item.type() === "service_worker" && item.url().includes("assets/background.js"), { timeout: 15_000 });
  const restartedPage = await browser.newPage();
  await restartedPage.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: "domcontentloaded" });
  const persistedAfterRestart = await restartedPage.evaluate(() => chrome.storage.local.get(["settings", "savedSecrets"]));
  if (persistedAfterRestart.settings?.llm?.model !== "smoke-model" || persistedAfterRestart.savedSecrets?.typeSafeApiKey !== "smoke-only" || persistedAfterRestart.savedSecrets?.llmApiKey !== "smoke-llm") throw new Error(`Local configuration did not survive a browser restart: ${JSON.stringify(persistedAfterRestart)}`);
  if (persistedAfterRestart.savedSecrets?.visionDetected || persistedAfterRestart.savedSecrets?.structuredOutputDetected || persistedAfterRestart.savedSecrets?.capabilityKey) throw new Error("Capability probes unexpectedly persisted outside the browser session");
  await restartedPage.evaluate(() => chrome.runtime.sendMessage({ type: "CLEAR_SESSION" }));
  const remainingSession = await restartedPage.evaluate(() => chrome.storage.session.get(null));
  if (Object.keys(remainingSession).length !== 0) throw new Error(`Session secrets were not cleared: ${Object.keys(remainingSession).join(", ")}`);
  const persistedAfterSessionClear = await restartedPage.evaluate(() => chrome.storage.local.get("savedSecrets"));
  if (persistedAfterSessionClear.savedSecrets?.typeSafeApiKey !== "smoke-only" || persistedAfterSessionClear.savedSecrets?.llmApiKey !== "smoke-llm") throw new Error("Clearing the session unexpectedly removed persisted API keys");
  await restartedPage.evaluate(() => chrome.runtime.sendMessage({ type: "CLEAR_API_KEYS" }));
  const remainingLocal = await restartedPage.evaluate(() => chrome.storage.local.get("savedSecrets"));
  if (Object.keys(remainingLocal.savedSecrets ?? {}).length !== 0) throw new Error(`Persisted secrets were not cleared: ${Object.keys(remainingLocal.savedSecrets ?? {}).join(", ")}`);
  if (pageAccessGranted && server) {
    const lifecyclePage = await browser.newPage();
    const errors = [];
    lifecyclePage.on("pageerror", (error) => errors.push(error.message));
    await lifecyclePage.goto(`http://127.0.0.1:${server.address().port}/lifecycle`, { waitUntil: "networkidle0" });
    const session = await lifecyclePage.createCDPSession();
    const clickNamed = async (name) => {
      const { nodes } = await session.send("Accessibility.getFullAXTree");
      const node = nodes.find((node) => node.role?.value === "button" && node.name?.value === name);
      if (!node?.backendDOMNodeId) throw new Error(`Lifecycle button missing: ${name}`);
      const { object } = await session.send("DOM.resolveNode", { backendNodeId: node.backendDOMNodeId });
      await session.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){this.click()}", returnByValue: true });
    };
    await restartedPage.evaluate(async () => {
      await chrome.storage.local.set({ settings: { llm: { baseUrl: "https://api.openai.com/v1", model: "smoke", vision: "supported", structuredOutput: "supported" }, confirmVisionUpload: true, disabledHosts: [], useWebGpu: false }, savedSecrets: { llmApiKey: "smoke-only" } });
    });
    const openPanel = async () => {
      await lifecyclePage.$eval("section.question", (element) => element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, altKey: true })));
      await lifecyclePage.waitForSelector('[data-jev-swot-root]');
    };
    const awaitConsent = async () => {
      await expandCompactFailure(session);
      const deadline = Date.now()+10_000;
      while (true) {
        const { nodes } = await session.send("Accessibility.getFullAXTree");
        if (nodes.some(node => node.name?.value === "允许本次上传")) return;
        if (Date.now() > deadline) throw new Error("Current-view consent did not appear");
        await new Promise(resolve => setTimeout(resolve,50));
      }
    };
    await openPanel(); await awaitConsent();
    await clickNamed("×");
    if (await lifecyclePage.$('[data-jev-swot-root]')) throw new Error("Screenshot close did not dismiss the overlay");
    await openPanel(); await awaitConsent();
    const previousWorkers = new Set(browser.targets().filter(item => item.type() === "service_worker"));
    await restartedPage.evaluate(() => chrome.runtime.reload()).catch((error) => {
      if (!/context|target|session|closed|destroyed/i.test(String(error))) throw error;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await clickNamed("允许本次上传");
    await expandCompactFailure(session);
    const refreshDeadline = Date.now() + 5000;
    while (true) {
      const { nodes: refreshNodes } = await session.send("Accessibility.getFullAXTree");
      if (refreshNodes.some((node) => String(node.name?.value).includes("请刷新当前网页后再识别"))) break;
      if (Date.now() > refreshDeadline) throw new Error(`Stale-context retry did not show its refresh prompt: ${refreshNodes.map(node => node.name?.value).join(" ")}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await clickNamed("×");
    if (await lifecyclePage.$('[data-jev-swot-root]')) throw new Error("Close failed after real extension reload");
    if (errors.length) throw new Error(`Extension reload left uncaught page errors: ${JSON.stringify(errors)}`);
    // runtime.reload invalidates the old page context. The CDP unpacked
    // loader needs explicit reinstall; uninstall also removes Puppeteer's
    // stale worker target before starting the replacement worker.
    await browser.uninstallExtension(extensionId);
    await browser.installExtension(smokeExtensionPath);
    const reloadedTarget = await browser.waitForTarget(item => item.type() === "service_worker" && !previousWorkers.has(item) && item.url().includes(`chrome-extension://${extensionId}/`), { timeout: 15_000 });
    const reloadedSession = await reloadedTarget.createCDPSession();
    const registrationDeadline = Date.now() + 10_000;
    while (true) {
      const registration = await reloadedSession.send("Runtime.evaluate", { expression: "chrome.scripting.getRegisteredContentScripts({ids:['jev-swot-content']}).then(scripts=>scripts.length===1)", awaitPromise: true, returnByValue: true }, { timeout: 10_000 });
      if (registration.result.value === true) break;
      if (Date.now() > registrationDeadline) throw new Error(`Reloaded worker did not re-register content script: ${JSON.stringify(registration)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Explicit CDP uninstall clears settings, unlike a normal extension
    // update. Restore the fixture before checking refresh recovery.
    await reloadedSession.send("Runtime.evaluate", { expression: "chrome.storage.local.set({settings:{llm:{baseUrl:'https://api.openai.com/v1',model:'smoke',vision:'supported',structuredOutput:'supported'},confirmVisionUpload:true,disabledHosts:[],useWebGpu:false},savedSecrets:{llmApiKey:'smoke-only'}})", awaitPromise: true });
    await reloadedSession.detach();
    await lifecyclePage.reload({ waitUntil: "networkidle0" });
    await openPanel();
    await awaitConsent();
    await clickNamed("×");
    if (errors.length || await lifecyclePage.$('[data-jev-swot-root]')) throw new Error("Page refresh did not restore the extension controls");
    await session.detach();
    console.log("Smoke: screenshot close/cancel, real extension reload, stale retry refresh prompt, zero uncaught errors, and recovery after page refresh verified");
  }
  console.log(`Chrome loaded Jev SWOT ${extensionId}; vision→direct answer/details, OCR→JEV or raw-model fallback, and streaming explanation flows are healthy (${Math.round(ocr.confidence * 100)}%, ${ocr.backend}).`);
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  if (frameServer) { frameServer.closeAllConnections(); await new Promise((resolve) => frameServer.close(resolve)); }
  await rm(userDataDir, { recursive: true, force: true });
  await rm(smokeExtensionRoot, { recursive: true, force: true });
}
