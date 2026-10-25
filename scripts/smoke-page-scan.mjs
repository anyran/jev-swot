import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { resolve, join } from "node:path";
import { build } from "vite";
import puppeteer from "puppeteer-core";

// Synthetic pages only: exercise the real Chrome layout/screenshot pipeline,
// without a model service or an extension permission grant.
const entries = [["Scan", "src/content/whole-page.ts"], ["Capture", "src/content/scroll-capture.ts"], ["Images", "src/offscreen/images.ts"], ["Layout", "src/content/capture-layout.ts"], ["Cache", "src/content/snapshot-cache.ts"], ["Prep", "src/offscreen/preprocess.ts"]];
const bundles = await Promise.all(entries.map(async ([name, entry]) => {
  const result = await build({ configFile: false, logLevel: "silent", build: { write: false, minify: false, lib: { entry: resolve(entry), name, formats: ["iife"] } } });
  return (Array.isArray(result) ? result[0] : result).output.find(item => item.type === "chunk").code;
}));
let executablePath;
const candidates = process.platform === "darwin" ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
  : process.platform === "win32" ? [process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe")]
  : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
for (const candidate of [process.env.CHROME_PATH, ...candidates].filter(Boolean)) { try { await access(candidate); executablePath = candidate; break; } catch { /* next */ } }
if (!executablePath) throw new Error("Chrome/Chromium not found; set CHROME_PATH.");
const browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1100, height: 700, deviceScaleFactor: 2 });
  await page.setContent('<style>body{margin:0}.question{padding:8px}label{display:block}</style>' + Array.from({ length: 300 }, (_, i) => `<section class="question"><h2>题目 ${i}：选择偶数</h2>${["A. 1", "B. 2", "C. 3", "D. 4"].map(t => `<label><input type="radio"><span>${t}</span></label>`).join("")}<div>${"<span>补充材料</span>".repeat(30)}</div></section>`).join(""));
  for (const code of bundles) await page.addScriptTag({ content: code });
  const measure = () => page.evaluate(async () => {
    const nativeStyle = window.getComputedStyle; let styles = 0;
    window.getComputedStyle = (...args) => { styles++; return nativeStyle(...args); };
    const tasks = []; const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(e => e.duration))); observer.observe({ type: "longtask" });
    let ticks = 0; const timer = setInterval(() => ticks++, 0);
    await new Promise(resolve => setTimeout(resolve, 0));
    const start = performance.now(), questions = await window.Scan.scanPageQuestions();
    const ms = performance.now() - start; clearInterval(timer); await new Promise(resolve => setTimeout(resolve, 40)); observer.disconnect();
    window.getComputedStyle = nativeStyle;
    return { nodes: [...document.querySelectorAll("*")].reduce((count, node) => count + 1 + (node.shadowRoot?.querySelectorAll("*").length ?? 0), 0), questions: questions.length, milliseconds: Math.round(ms), computedStyleCalls: styles, eventLoopTicks: ticks, longestTaskMs: Math.round(Math.max(0, ...tasks)) };
  });
  const scanBudget = Number(process.env.JEV_SCAN_BUDGET_MS ?? 500);
  assert.ok(Number.isFinite(scanBudget) && scanBudget > 0, "JEV_SCAN_BUDGET_MS must be positive");
  const measureBatch = async name => {
    const samples = [];
    for (let run = 0; run < 3; run++) {
      const stats = await measure(); samples.push(stats);
      assert.equal(stats.questions, 300);
      assert.ok(stats.eventLoopTicks > 2, "large scans must allow other tasks to run");
    }
    const median = samples.map(s => s.milliseconds).sort((a,b) => a-b)[1];
    console.log(name + ":", JSON.stringify({samples, medianMilliseconds:median, budgetMilliseconds:scanBudget}));
    assert.ok(median < scanBudget, `${name}: median ${median}ms exceeds ${scanBudget}ms budget`);
  };
  await measureBatch("page scan");
  await page.evaluate(() => {
    document.querySelectorAll("section").forEach((section, i) => {
      if (i % 2 === 0) { const shadow = section.attachShadow({ mode: "open" }); while (section.firstChild) shadow.append(section.firstChild); }
    });
  });
  await measureBatch("page scan with 150 open shadow roots");

  await page.exposeFunction("captureNative", async () => "data:image/png;base64," + await page.screenshot({ encoding: "base64", type: "png" }));
  const captureCosts = await page.evaluate(async () => {
    const layout = new window.Layout.CaptureLayout();
    const nativeStyle = window.getComputedStyle;
    let reads = 0; window.getComputedStyle = (...args) => { reads++; return nativeStyle(...args); };
    const costs = [], tasks = [];
    const observer = new PerformanceObserver(list=>tasks.push(...list.getEntries().map(entry=>entry.duration))); observer.observe({type:"longtask"});
    try {
      for (const root of [...document.querySelectorAll("section")].slice(0, 3)) {
        const before = reads, start = performance.now();
        await window.Capture.captureScrollingPage(async request => request.type === "CAPTURE_VISIBLE_TAB"
          ? { ok: true, imageDataUrl: await window.captureNative() }
          : window.Images.stitchScrollImages(request.pieces, request.width, request.height, request.viewportWidth), () => () => {}, undefined, root, layout);
        await new Promise(resolve=>setTimeout(resolve,0));
        costs.push({ milliseconds: Math.round(performance.now() - start), computedStyleCalls: reads - before, longestTaskMs: Math.round(Math.max(0,...tasks)) }); tasks.length=0;
      }
    } finally { observer.disconnect(); layout.dispose(); window.getComputedStyle = nativeStyle; }
    return costs;
  });
  assert.ok(captureCosts[0].computedStyleCalls > 10_000);
  assert.ok(captureCosts.slice(1).every(cost => cost.computedStyleCalls < 300), "later questions must not rescan document styles");
  console.log("three question captures with shared layout:", JSON.stringify(captureCosts));
  const retained = await page.evaluate(() => {
    const cache = new window.Cache.SnapshotCache(); const keys = Array.from({length:40},()=>({}));
    for (let q=0;q<40;q++) cache.put(keys[q], {snapshot:{ imageDataUrl:"overview", rect:{x:0,y:0,width:800,height:28800}, devicePixelRatio:1,
      tiles:Array.from({length:24},(_,i)=>({imageDataUrl:`${q}-${i}-`+"a".repeat(80_000), rect:{x:0,y:i*1200,width:800,height:1200}})) }});
    const stats = { questions:40, tilesPerQuestion:24, retainedQuestions:cache.size, retainedStringBytes:cache.retainedBytes, oldestReleased:cache.get(keys[0])===undefined };
    cache.clear(); return stats;
  });
  assert.ok(retained.retainedQuestions<=8 && retained.retainedStringBytes<=64*1024*1024 && retained.oldestReleased);
  console.log("page image retention:",JSON.stringify(retained));
  const preprocessing = await page.evaluate(() => {
    const input = new ImageData(2400,2080); input.data.fill(200);
    const start=performance.now(), output=window.Prep.adaptiveThreshold(input);
    return { pixels:input.width*input.height, milliseconds:Math.round(performance.now()-start), outputBytes:output.data.byteLength,
      scratchBytes:input.width*input.height+input.width*4, valid:output.data[0]===255&&output.data.at(-1)===255 };
  });
  assert.ok(preprocessing.valid); console.log("5 MP threshold preprocessing:",JSON.stringify(preprocessing));
  const scenarios = [
    { name: "offscreen long question", html: '<div style="height:1000px">other questions</div><section id="target" style="margin-left:120px;width:760px;background:rgb(20,180,80)"><div style="height:1600px">question</div></section><div style="height:900px">other questions</div>', setup: () => { window.scrollTo(0, 320); } },
    { name: "long question inside a scroll panel", html: '<div style="height:250px"></div><div id="panel" style="height:350px;width:820px;margin-left:60px;overflow:auto"><div style="height:500px">other questions</div><section id="target" style="width:760px;height:1700px;background:rgb(20,180,80)">question</section><div style="height:400px">other questions</div></div><div style="height:900px"></div>', setup: () => { document.querySelector("#panel").scrollTop = 120; window.scrollTo(0, 50); } },
    { name: "question with internal scroll content", html: '<div style="height:250px"></div><section id="target" style="height:320px;width:760px;margin-left:80px;overflow:auto;background:rgb(20,180,80)"><div style="width:1300px;height:1600px">question</div></section><div style="height:900px"></div>', setup: () => { document.querySelector("#target").scrollTop = 180; window.scrollTo(0, 80); } }
    ,{ name: "long question inside open Shadow DOM", html: '<div style="height:800px"></div><div id="shadow-host" style="margin-left:60px"></div><div style="height:900px"></div>', setup: () => { document.querySelector("#shadow-host").attachShadow({mode:"open"}).innerHTML='<section id="target" style="width:760px;height:1500px;background:rgb(20,180,80)">question</section>'; window.scrollTo(0, 100); } }
  ];
  for (const scenario of scenarios) {
    await page.setContent('<style>body{margin:0}#header{position:fixed;top:0;left:0;width:100%;height:40px;background:red;z-index:4}#footer{position:fixed;bottom:0;left:0;width:100%;height:30px;background:red;z-index:4}</style><div id="header"></div><div id="footer"></div>' + scenario.html);
    for (const code of bundles) await page.addScriptTag({ content: code });
    await page.evaluate(scenario.setup);
    const result = await page.evaluate(async () => {
      const target = document.querySelector("#target") ?? document.querySelector("#shadow-host")?.shadowRoot.querySelector("#target");
      const state = () => [scrollX, scrollY, document.querySelector("#panel")?.scrollTop ?? 0, target.scrollLeft, target.scrollTop];
      const before = state(); let pieces = [];
      const snapshot = await window.Capture.captureScrollingPage(async request => {
        if (request.type === "CAPTURE_VISIBLE_TAB") return { ok: true, imageDataUrl: await window.captureNative() };
        pieces = request.pieces;
        return window.Images.stitchScrollImages(request.pieces, request.width, request.height, request.viewportWidth);
      }, () => () => {}, undefined, target);
      const bitmap = await createImageBitmap(await (await fetch(snapshot.imageDataUrl)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext("2d"); ctx.drawImage(bitmap, 0, 0); bitmap.close();
      const corners = [[4, 4], [canvas.width - 5, 4], [4, canvas.height - 5], [canvas.width - 5, canvas.height - 5]].map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]);
      return { before, after: state(), width: canvas.width, height: canvas.height, css: snapshot.pageRect, count: pieces.length, corners };
    });
    assert.deepEqual(result.after, result.before, `${scenario.name}: restore all scroll positions`);
    assert.equal(result.width, Math.round(result.css.width * 2)); assert.equal(result.height, Math.round(result.css.height * 2));
    assert.ok(result.count > 1);
    for (const pixel of result.corners) assert.deepEqual(pixel, [20, 180, 80, 255], `${scenario.name}: only question pixels at every edge`);
    console.log(`${scenario.name}:`, JSON.stringify({ width: result.width, height: result.height, pieces: result.count, restored: true }));
  }
  const interrupted = await page.evaluate(async () => {
    const element = (document.querySelector("#target") ?? document.querySelector("#shadow-host")?.shadowRoot.querySelector("#target")), controller = new AbortController();
    const before = [scrollX, scrollY, element.scrollLeft, element.scrollTop];
    let captures = 0, stitched = false, message = "";
    try {
      await window.Capture.captureScrollingPage(async request => {
        if (request.type !== "CAPTURE_VISIBLE_TAB") { stitched = true; return { ok: false, message: "unexpected stitch" }; }
        const imageDataUrl = await window.captureNative();
        if (++captures === 2) controller.abort();
        return { ok: true, imageDataUrl };
      }, () => () => {}, controller.signal, element);
    } catch (error) { message = error.message; }
    return { before, after: [scrollX, scrollY, element.scrollLeft, element.scrollTop], stitched, message };
  });
  assert.deepEqual(interrupted.after, interrupted.before); assert.equal(interrupted.stitched, false); assert.match(interrupted.message, /取消/);
  console.log("question capture cancellation: restored all positions, submitted no partial image");
  await page.setContent('<style>body{margin:0}</style><section id="target" style="width:760px;height:600px"><div style="height:100px;overflow:hidden"><div style="height:1500px">clipped code option</div></div></section>');
  for (const code of bundles) await page.addScriptTag({ content: code });
  const clipped = await page.evaluate(async () => {
    let captures = 0, stitched = false, message = "";
    try {
      await window.Capture.captureScrollingPage(async request => {
        if (request.type !== "CAPTURE_VISIBLE_TAB") { stitched = true; return { ok: false, message: "unexpected stitch" }; }
        captures++; return { ok: true, imageDataUrl: await window.captureNative() };
      }, () => () => {}, undefined, document.querySelector("#target"));
    } catch (error) { message = error.message; }
    return { captures, stitched, message, scrollY };
  });
  assert.equal(clipped.captures, 1); assert.equal(clipped.stitched, false); assert.equal(clipped.scrollY, 0); assert.match(clipped.message, /选项/);
  console.log("clipped child option: refused before scrolling or submitting partial pixels");
} finally { await browser.close(); }
