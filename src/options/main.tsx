import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getSecrets, getSettings, getVisionUploadOrigins, setSecrets, setSettings } from "../shared/storage";
import { DEFAULT_SETTINGS, type PersistentSettings, type StoredSecrets, type ReasoningEffort } from "../shared/types";
import { getModelPermissionOrigins } from "./model-permissions";
import "./styles.css";

const PAGE_ORIGINS = ["http://*/*", "https://*/*"];

function App() {
  const [settings, updateSettings] = useState<PersistentSettings>(DEFAULT_SETTINGS);
  const [secrets, updateSecrets] = useState<StoredSecrets>({});
  const [saved, setSaved] = useState("");
  const [testing, setTesting] = useState(false);
  const [visionOrigins, setVisionOrigins] = useState<string[]>([]);
  const [shortcutState, setShortcutState] = useState({ primary: false, fallback: false });
  const [pageAccessGranted, setPageAccessGranted] = useState(false);
  useEffect(() => {
    void getVisionUploadOrigins().then(setVisionOrigins);
    const consentChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => { if (area === "local" && changes.visionUploadOrigins) void getVisionUploadOrigins().then(setVisionOrigins); };
    chrome.storage.onChanged.addListener(consentChanged);
    void Promise.all([getSettings(), getSecrets()]).then(([s, k]) => { updateSettings(s); updateSecrets(k); });
    void chrome.commands.getAll().then((commands) => setShortcutState({
      primary: !!commands.find((command) => command.name === "select-question" && command.shortcut),
      fallback: !!commands.find((command) => command.name === "select-question-alt" && command.shortcut)
    }));
    void chrome.permissions.contains({ origins: PAGE_ORIGINS }).then(setPageAccessGranted).catch(() => setPageAccessGranted(false));
    return () => chrome.storage.onChanged.removeListener(consentChanged);
  }, []);
  async function save(event: React.FormEvent) {
    event.preventDefault();
    const nextSettings = { ...settings, jev: { ...settings.jev, endpoint: settings.jev.endpoint.trim(), model: settings.jev.model.trim() }, llm: { ...settings.llm, baseUrl: settings.llm.baseUrl.trim(), model: settings.llm.model.trim() } };
    // Start the optional-host permission prompt within the submit gesture,
    // before awaiting storage writes (Chrome requires a direct user gesture).
    const permissionRequest = ensureModelPermissions();
    await setSettings(nextSettings);
    await setSecrets({ ...secrets, typeSafeApiKey: secrets.typeSafeApiKey?.trim(), llmApiKey: secrets.llmApiKey?.trim() });
    if (!await permissionRequest) return;
    setSaved("设置已保存；模型配置和 API Key 会保存在本机浏览器配置中。");
  }
  async function revokeVisionSite(origin: string) {
    const response = await chrome.runtime.sendMessage({ type: "REVOKE_VISION_SITE", origin });
    if (response.ok) { setVisionOrigins(await getVisionUploadOrigins()); setSaved(`已恢复 ${origin} 的上传询问。`); }
    else setSaved(response.message);
  }
  async function clearSession() { await chrome.runtime.sendMessage({ type: "CLEAR_SESSION" }); setSaved("已清除本次会话数据；已保存的模型配置和 API Key 保留。"); }
  async function clearApiKeys() { await chrome.runtime.sendMessage({ type: "CLEAR_API_KEYS" }); updateSecrets({}); setSaved("已清除会话和本机保存的 API Key。"); }
  async function openShortcutSettings() {
    try { await chrome.tabs.create({ url: "chrome://extensions/shortcuts" }); }
    catch { setSaved("无法自动打开快捷键设置，请在地址栏打开 chrome://extensions/shortcuts。"); }
  }
  async function enablePageAccess() {
    try {
      const granted = await chrome.permissions.request({ origins: PAGE_ORIGINS });
      setPageAccessGranted(granted);
      setSaved(granted ? "已启用任意网页的 Alt + 双击整页识别；已打开的网页请刷新一次。" : "未获得网页权限；扩展按钮和框选快捷键仍可在当前页临时使用。");
    } catch (error) {
      setSaved(error instanceof Error ? `无法申请网页权限：${error.message}` : "无法申请网页权限；扩展按钮和框选快捷键仍可在当前页临时使用。");
    }
  }
  async function releaseOcr() { await chrome.runtime.sendMessage({ type: "RELEASE_OCR" }); setSaved("OCR 模型内存已释放；下次使用时会重新加载。"); }
  async function testConnections() {
    if (testing) return;
    setTesting(true);
    setSaved("正在测试已配置的模型…");
    try {
      const nextSettings = { ...settings, jev: { ...settings.jev, endpoint: settings.jev.endpoint.trim(), model: settings.jev.model.trim() }, llm: { ...settings.llm, baseUrl: settings.llm.baseUrl.trim(), model: settings.llm.model.trim() } };
      // Start permissions within the click gesture; skip models with no key.
      const permissionRequest = ensureModelPermissions();
      await setSettings(nextSettings);
      await setSecrets({ ...secrets, typeSafeApiKey: secrets.typeSafeApiKey?.trim(), llmApiKey: secrets.llmApiKey?.trim() });
      if (!await permissionRequest) return;
      const canvas = document.createElement("canvas"); canvas.width = 320; canvas.height = 100; const context = canvas.getContext("2d");
      if (!context) throw new Error("无法创建本地检测图片，请重试。");
      context.fillStyle = "white"; context.fillRect(0, 0, 320, 100); context.fillStyle = "black"; context.font = "28px sans-serif"; context.fillText("2 + 2 = 4", 30, 60);
      const response = await chrome.runtime.sendMessage({ type: "TEST_CONNECTIONS", imageDataUrl: canvas.toDataURL("image/png") });
      if (!response || typeof response.ok !== "boolean") throw new Error("扩展后台未返回检测结果，请重新加载扩展设置页后重试。");
      setSaved(response.ok ? response.diagnostic ?? "检测完成，未返回详细结果。" : response.message ?? "检测请求失败，请重试。");
    } catch (error) { setSaved(error instanceof Error ? error.message : "连接测试失败，请稍后重试。"); }
    finally { setTesting(false); }
  }
  async function ensureModelPermissions() {
    const permissionRequest = getModelPermissionOrigins(settings, secrets);
    if (permissionRequest.error) { setSaved(permissionRequest.error); return false; }
    const origins = permissionRequest.origins;
    if (!origins.length) return true;
    try {
      const granted = await chrome.permissions.request({ origins: [...new Set(origins)] });
      if (!granted) setSaved("未获得模型接口域名权限；配置已保存，模型请求暂未启用。");
      return granted;
    } catch (error) {
      setSaved(error instanceof Error ? `无法申请模型接口权限：${error.message}；配置已保存。` : "无法申请模型接口权限；配置已保存，模型请求暂未启用。");
      return false;
    }
  }
  const shortcutHint = !shortcutState.primary
    ? shortcutState.fallback
      ? "主快捷键未分配，但备用快捷键 Windows/Linux: Alt + Shift + Y；macOS: Command + Shift + U 已可用。"
      : "主快捷键和备用快捷键都未分配，通常是与浏览器或其他扩展冲突。"
    : "";
  return <main><h1>做题 Jev 设置</h1><p className="lead">模型地址、模型名和 API Key 会保存在本机 Chrome 配置中；浏览器重启后仍会保留。“清除本次会话”不会删除已保存配置；“清除 API Key”会主动删除会话和本机保存的密钥。</p>{shortcutHint && <p className="message warning">{shortcutHint}<button type="button" className="muted" onClick={openShortcutSettings}>打开快捷键设置</button>。如果当前网页已加载扩展脚本，Ctrl/Command + Shift + Y 及备用组合也有页面内监听；否则请先点击扩展按钮。</p>}{!pageAccessGranted && <p className="message warning">尚未授予网页访问权限。扩展按钮和框选快捷键仍可在用户主动触发后临时使用；如需直接使用 Alt + 双击，请点击下方按钮授权任意 HTTP/HTTPS 网页。</p>}<form onSubmit={save}>
    <p className="hint">API Key 以明文保存在本机浏览器配置中，不进行云端同步。请求会把对应密钥发送至你填写的 API 地址，请确认该地址属于可信服务。</p><section><h2>JEV 概率模型</h2><p className="hint">默认使用 TypeSafe。使用 OpenRouter 时，接口地址填写 https://openrouter.ai/api/alpha/decisions，模型 ID 填写 typesafe/jev-1.13；其他兼容决策接口的服务也可在此配置。自定义 API 域名的网络权限会在保存或测试连接时单独申请；拒绝后不会向该服务发送请求，可稍后重试。</p><label>API 地址<input value={settings.jev.endpoint} onChange={e => updateSettings({ ...settings, jev: { ...settings.jev, endpoint: e.target.value } })}/></label><label>模型 ID<input value={settings.jev.model} onChange={e => updateSettings({ ...settings, jev: { ...settings.jev, model: e.target.value } })}/></label><label>JEV 等待上限（秒）<input name="jevRequestTimeoutSeconds" type="number" min="15" max="600" step="1" required value={Number.isNaN(settings.jev.requestTimeoutSeconds) ? "" : settings.jev.requestTimeoutSeconds ?? 30} onChange={e => updateSettings({ ...settings, jev: { ...settings.jev, requestTimeoutSeconds: e.target.valueAsNumber } })}/></label><label>JEV API Key<input type="password" autoComplete="off" value={secrets.typeSafeApiKey ?? ""} onChange={e => updateSecrets({ ...secrets, typeSafeApiKey: e.target.value })}/></label></section>
    <section><h2>普通大模型（OpenAI 兼容）</h2><p className="hint">长题自动按原始像素分片识别，无需手动框选分段。模型输出会检查 JSON、必填字段、字段类型、选项对应关系和答案一致性；未通过时把具体错误反馈给模型重新生成，首次生成后最多重试 3 次，各校验阶段共用次数上限。正常直答需 2 次请求，全部次数用于重答时最多 8 次（不含格式协商和传输重试）。3 次重试后仍不通过，左上角显示 &lt;X&gt;，展开可查看最后的错误。复核默认最多等待 20 秒；尚未发现冲突而复核超时或服务不可用时显示“未复核”参考答案。</p><p className="hint">有视觉能力时，首次把题目截图直接交给视觉模型判断可能答案；点击详情后才识别题干、候选项和图形上下文。接口不支持 JSON Schema 时，自动降级为 JSON 对象或纯文本，并保留完整字段约定；无法解析或字段不完整时，会反馈校验错误并在共用的 3 次重试额度内重新生成。识图能力取决于具体模型和接口，无视觉能力时，DOM 完整题直接使用，本地 OCR 负责截图文字；配置 JEV 时由普通模型按 OCR 行证据分离题干/候选项后再交给 JEV，未配置 JEV 时则把 OCR 原文整体交给普通模型作答，点击详情后再补做结构化分离。</p><button type="button" className="muted" data-action="local-model-defaults" onClick={() => { updateSettings({ ...settings, llm: { ...settings.llm, baseUrl: DEFAULT_SETTINGS.llm.baseUrl, model: DEFAULT_SETTINGS.llm.model } }); updateSecrets({ ...secrets, llmApiKey: "magpie" }); setSaved("已填入本地模型默认配置，请保存设置。"); }}>使用本地默认模型</button><label>Base URL<input value={settings.llm.baseUrl} onChange={e => updateSettings({ ...settings, llm: { ...settings.llm, baseUrl: e.target.value } })}/></label><label>模型名称<input value={settings.llm.model} onChange={e => updateSettings({ ...settings, llm: { ...settings.llm, model: e.target.value } })}/></label><label>API Key<input type="password" autoComplete="off" value={secrets.llmApiKey ?? ""} onChange={e => updateSecrets({ ...secrets, llmApiKey: e.target.value })}/></label><label>思考级别<select name="reasoningEffort" value={settings.llm.reasoningEffort ?? "low"} onChange={e => updateSettings({ ...settings, llm: { ...settings.llm, reasoningEffort: e.target.value as ReasoningEffort } })}><option value="auto">跟随模型默认</option><option value="none">关闭（none）</option><option value="minimal">最低（minimal）</option><option value="low">低（low，默认，优先速度）</option><option value="medium">中（medium）</option><option value="high">高（high）</option><option value="xhigh">很高（xhigh）</option><option value="max">最高（max）</option></select></label><p className="hint">默认使用低思考级别。仅需参考答案可尝试“关闭”或“最低”；降低思考级别可能降低复杂题的准确率。支持范围由模型和接口决定，接口明确拒绝该参数时会回退模型默认，并在测试连接结果中提示。</p><label>作答等待上限（秒）<input name="requestTimeoutSeconds" type="number" min="15" max="600" step="1" required value={Number.isNaN(settings.llm.requestTimeoutSeconds) ? "" : settings.llm.requestTimeoutSeconds ?? 180} onChange={e => updateSettings({ ...settings, llm: { ...settings.llm, requestTimeoutSeconds: e.target.valueAsNumber } })}/></label><label>复核等待上限（秒）<input name="reviewTimeoutSeconds" type="number" min="5" max="600" step="1" required value={Number.isNaN(settings.llm.reviewTimeoutSeconds) ? "" : settings.llm.reviewTimeoutSeconds ?? 20} onChange={e => updateSettings({ ...settings, llm: { ...settings.llm, reviewTimeoutSeconds: e.target.valueAsNumber } })}/></label><p className="hint">作答默认等待 180 秒（15–600 秒），复核默认等待 20 秒（5–600 秒）。响应较慢时可延长。一次直答的所有重答和复核共用“作答上限 + 复核上限”的总预算（默认 200 秒），每轮复核仍受复核上限约束。等待上限包含排队和完整回复接收时间；空行或保活消息不会重置计时。超时会明确提示，不自动重新发送同一道题；可点击“重试本次识别”重试。</p><label>视觉能力<select value={settings.llm.vision} onChange={e => updateSettings({ ...settings, llm: { ...settings.llm, vision: e.target.value as "auto"|"supported"|"unsupported" } })}><option value="auto">自动检测并缓存</option><option value="supported">支持图像</option><option value="unsupported">不支持图像（直接本地 OCR）</option></select></label><label>结构化输出能力<select value={settings.llm.structuredOutput} onChange={e => updateSettings({ ...settings, llm: { ...settings.llm, structuredOutput: e.target.value as "auto"|"supported"|"unsupported" } })}><option value="auto">自动检测并降级</option><option value="supported">支持 JSON Schema</option><option value="unsupported">仅 JSON 对象/纯文本</option></select></label></section>
    <section><h2>答案提示样式</h2><p className="hint">调整页面左上角紧凑答案提示的文字；保存后会同步到已打开网页。自动颜色会根据页面背景选择黑色或白色。</p>
      <label>文字大小（像素）<input name="hintFontSize" type="number" min="10" max="72" step="1" required value={Number.isNaN(settings.hintStyle.fontSize) ? "" : settings.hintStyle.fontSize} onChange={e => updateSettings({ ...settings, hintStyle: { ...settings.hintStyle, fontSize: e.target.valueAsNumber } })}/></label>
      <label>文字不透明度 <output>{Math.round(settings.hintStyle.opacity * 100)}%</output><input name="hintOpacity" type="range" min="5" max="100" step="1" value={Math.round(settings.hintStyle.opacity * 100)} onChange={e => updateSettings({ ...settings, hintStyle: { ...settings.hintStyle, opacity: Number(e.target.value) / 100 } })}/></label>
      <label>文字颜色<select name="hintColorMode" value={settings.hintStyle.color === "auto" ? "auto" : "custom"} onChange={e => updateSettings({ ...settings, hintStyle: { ...settings.hintStyle, color: e.target.value === "auto" ? "auto" : "#000000" } })}><option value="auto">自动适应页面背景</option><option value="custom">自定义颜色</option></select></label>
      {settings.hintStyle.color !== "auto" && <label>自定义颜色<input name="hintColor" type="color" value={settings.hintStyle.color} onChange={e => updateSettings({ ...settings, hintStyle: { ...settings.hintStyle, color: e.target.value } })}/></label>}
      <div className="hint-preview" aria-label="答案提示预览"><span style={{ fontSize: `${settings.hintStyle.fontSize || 18}px`, opacity: settings.hintStyle.opacity, color: settings.hintStyle.color === "auto" ? "#000000" : settings.hintStyle.color }}>A、C</span></div>
      <button type="button" className="muted" onClick={() => updateSettings({ ...settings, hintStyle: { ...DEFAULT_SETTINGS.hintStyle } })}>恢复默认样式</button>
    </section>
    <section><h2>本地 OCR</h2><label>自动放行阈值 <output>{settings.ocrThreshold.toFixed(2)}</output><input type="range" min="0.5" max="0.95" step="0.01" value={settings.ocrThreshold} onChange={e => updateSettings({ ...settings, ocrThreshold: Number(e.target.value) })}/></label><label className="check"><input type="checkbox" checked={settings.useWebGpu} onChange={e => updateSettings({ ...settings, useWebGpu: e.target.checked })}/>启用实验性 WebGPU 加速（失败时自动回退 WASM）</label></section>
    <section><h2>隐私与站点</h2><p className="hint">每行填写一个主机名；禁用后扩展不会在该站点显示覆盖层，也不会发送 JEV、视觉或解析请求。</p><label>敏感站点禁用列表<textarea value={settings.disabledHosts.join("\n")} onChange={e => updateSettings({ ...settings, disabledHosts: e.target.value.split(/[\n,]+/).map(host => host.trim().toLowerCase().replace(/^\.+|\.+$/g, "")).filter(Boolean) })} placeholder="example.com\nprivate.example.org" /></label><label className="check"><input type="checkbox" checked={settings.confirmVisionUpload} onChange={e => updateSettings({ ...settings, confirmVisionUpload: e.target.checked })}/>未授权网站上传图像前询问</label><p className="hint">勾选题目提示中的“当前网站后续都允许”并点击允许后，会保存网站授权；可在这里恢复询问。</p>{visionOrigins.length > 0 && <ul>{visionOrigins.map(origin => <li key={origin}>{origin} <button type="button" className="muted" onClick={() => void revokeVisionSite(origin)}>恢复询问</button></li>)}</ul>}</section>
    <div className="actions">{!pageAccessGranted && <button type="button" data-action="enable-page-access" className="muted" onClick={enablePageAccess}>启用任意网页整页识别</button>}<button type="button" className="muted" onClick={releaseOcr}>释放 OCR 内存</button><button type="button" className="muted" onClick={clearSession}>清除本次会话</button><button type="button" className="muted" onClick={clearApiKeys}>清除 API Key</button><button type="button" className="muted" data-action="test-connections" disabled={testing} onClick={testConnections}>{testing ? "正在检测…" : "测试连接与能力"}</button><button type="submit">保存设置</button></div>{saved && <p className="message">{saved}</p>}
  </form><aside>快捷键：Ctrl/Command + Shift + Y 框选；冲突时可用 Windows/Linux: Alt + Shift + Y；macOS: Command + Shift + U；整页截图：Windows/Linux Alt + Shift + X；macOS Command + Shift + X；已有截图权限时也可 Alt + 双击。先检查 DOM，完整文本直接答题，内容不全或含图片时在当前标签页前台滚动截图识别长题，无需开始确认，上传可按当前网站记住授权；滚动截图完成、取消或失败后恢复原位置，Esc 可取消，不打开其他标签页。插件不会自动选择或提交答案。</aside></main>;
}
createRoot(document.getElementById("root")!).render(<App/>);
