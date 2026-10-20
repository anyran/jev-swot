import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";

const manifestText = await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8");
if ((manifestText.match(/"minimum_chrome_version"\s*:/g) ?? []).length !== 1) throw new Error("dist manifest must declare minimum_chrome_version exactly once");
const manifest = JSON.parse(manifestText);
if (manifest.manifest_version !== 3) throw new Error("dist manifest is not MV3");
if (manifest.minimum_chrome_version !== "109") throw new Error("dist manifest minimum Chrome version is out of date");
if (manifest.default_locale !== "zh_CN" || manifest.name !== "__MSG_extName__" || manifest.description !== "__MSG_extDescription__") throw new Error("dist manifest localization is out of date");
const requiredPermissions = ["activeTab", "scripting", "storage", "commands", "offscreen"];
if (!requiredPermissions.every((permission) => manifest.permissions?.includes(permission))) throw new Error("dist manifest is missing a required extension permission");
if (!manifest.host_permissions?.includes("https://api.typesafe.ai/*")) throw new Error("dist manifest is missing the fixed TypeSafe host permission");
if (!manifest.optional_host_permissions?.includes("https://*/*") || !manifest.optional_host_permissions?.includes("http://*/*")) throw new Error("dist manifest is missing optional OpenAI-compatible host permissions");
if (manifest.background?.service_worker !== "assets/background.js" || manifest.background?.type !== "module") throw new Error("dist manifest background service worker is out of date");
if (manifest.options_page !== "options.html" || manifest.content_scripts?.length) throw new Error("dist manifest must use dynamic content-script registration for optional page access");
if (manifest.commands?.["capture-page"]?.suggested_key?.default !== "Alt+Shift+X") throw new Error("dist manifest current-view shortcut is missing");
const shortcut = manifest.commands?.["select-question"];
if (shortcut?.suggested_key?.default !== "Ctrl+Shift+Y" || shortcut?.suggested_key?.mac !== "Command+Shift+Y") throw new Error("dist manifest shortcut defaults are out of date");
const alternateShortcut = manifest.commands?.["select-question-alt"];
if (alternateShortcut?.suggested_key?.default !== "Alt+Shift+Y" || alternateShortcut?.suggested_key?.mac !== "Command+Shift+U") throw new Error("dist manifest alternate shortcut defaults are out of date");
if (!String(manifest.content_security_policy?.extension_pages ?? "").includes("wasm-unsafe-eval")) throw new Error("dist manifest CSP does not allow the bundled ONNX WASM runtime");
for (const [locale, expectedName, expectedDescription] of [["zh_CN", "做题 Jev", "在网页题目上显示校准概率"], ["en", "Jev SWOT", "Jev SWOT"]]) {
  const messages = JSON.parse(await readFile(new URL(`../dist/_locales/${locale}/messages.json`, import.meta.url), "utf8"));
  if (messages.extName?.message !== expectedName || !String(messages.extDescription?.message).includes(expectedDescription)) throw new Error(`dist ${locale} product naming is out of date`);
}
const contentPath = new URL("../dist/assets/content.js", import.meta.url);
const content = await readFile(contentPath, "utf8");
if (/^\s*(?:import|export)(?:\s|[({"])/m.test(content)) throw new Error("Chrome content script contains ESM import/export and cannot execute as a classic manifest script");
for (const size of [16, 32, 48, 128]) await readFile(new URL(`../dist/icons/icon-${size}.png`, import.meta.url));
for (const document of ["LICENSE", "THIRD_PARTY_NOTICES.md", "PRIVACY.md"]) await readFile(new URL(`../dist/${document}`, import.meta.url));
const licenseDirectory = new URL("../dist/third_party_licenses/", import.meta.url);
const licenseManifest = JSON.parse(await readFile(new URL("manifest.json", licenseDirectory), "utf8"));
const licenseAssets = new Set(await readdir(licenseDirectory));
for (const required of ["onnxruntime-web", "onnxruntime-common", "flatbuffers", "guid-typescript", "long", "protobufjs", "react", "react-dom", "scheduler", "PaddleOCR PP-OCRv5 model assets", "ONNX Runtime upstream third-party components"]) {
  if (!licenseManifest.some((entry) => entry.name === required || entry.name.startsWith(`${required}/`) || entry.name.startsWith(`${required} `))) throw new Error(`dist third-party license manifest is missing ${required}`);
}
for (const entry of licenseManifest) for (const filename of entry.licenseFiles ?? []) {
  if (!licenseAssets.has(filename)) throw new Error(`dist third-party license file is missing: ${filename}`);
  const body = await readFile(new URL(filename, licenseDirectory), "utf8");
  if (!body.trim()) throw new Error(`dist third-party license file is empty: ${filename}`);
}
if (!licenseAssets.has("ONNXRuntime-ThirdPartyNotices.txt")) throw new Error("dist is missing the upstream ONNX Runtime third-party notices");
const privacyPage = await readFile(new URL("../docs/privacy.html", import.meta.url), "utf8");
if (!privacyPage.includes("普通模型答题") || !privacyPage.includes("不上传截图") || !privacyPage.includes("chrome.storage.local") || !privacyPage.includes("清除 API Key") || !privacyPage.includes("当前可见画面") || !privacyPage.includes("前台滚动") || !privacyPage.includes("原滚动位置") || !privacyPage.includes("不弹出开始确认") || !privacyPage.includes("Alt + Shift + X") || !privacyPage.includes("不打开其他标签页")) throw new Error("public privacy page is missing the current-view screenshot or persisted-configuration data-flow disclosure");
for (const model of ["ppocrv5-mobile-det.onnx", "ppocrv5-mobile-rec.onnx", "ppocrv5-dict.txt", "model-manifest.json"]) await readFile(new URL(`../dist/models/${model}`, import.meta.url));
const modelManifest = JSON.parse(await readFile(new URL("../dist/models/model-manifest.json", import.meta.url), "utf8"));
for (const [filename, metadata] of Object.entries(modelManifest.files ?? {})) {
  const bytes = await readFile(new URL(`../dist/models/${filename}`, import.meta.url));
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== metadata.sha256) throw new Error(`dist model hash mismatch: ${filename}`);
}
const assets = await readdir(new URL("../dist/assets/", import.meta.url));
if (!assets.some((asset) => asset.endsWith(".wasm"))) throw new Error("dist is missing the bundled ONNX Runtime WebAssembly asset");
for (const html of ["options.html", "offscreen.html"]) {
  const content = await readFile(new URL(`../dist/${html}`, import.meta.url), "utf8");
  if (/<script[^>]+src=["']https?:/i.test(content)) throw new Error(`${html} contains remotely hosted executable code`);
}
console.log("Verified MV3 manifest, optional page access registration, self-contained content script, bundled models/WASM, icon assets, and bundled third-party license texts.");
