import { viewportQuestion } from "./viewport-snapshot";
import { OverlayState } from "./overlay-state";
import { fallbackOptionLabel, formatAnswerLabels, parseOptionLine } from "../shared/option-lines";
import type { DirectAnswerResult, ExtractedQuestion, HintStyle, ProbabilityResult, RecognitionPreview, WorkerResponse } from "../shared/types";

export interface AnswerSummary { label: string; uncertain: boolean; detail: string }
export function summarizeAnswer(probability: ProbabilityResult, accessible = false): AnswerSummary {
  const sorted = [...probability.options].sort((a, b) => b.probability - a.probability);
  if (probability.mode === "single-distribution") {
    const top = sorted[0];
    return { label: top?.label ?? "待确认", uncertain: !top || top.probability < 0.6 || (probability.confidence != null && probability.confidence < 0.6), detail: top ? `${(top.probability * 100).toFixed(0)}%` : "" };
  }
  const selected = sorted.filter((option) => option.probability >= 0.5);
  const visible = selected.length ? selected : sorted.slice(0, 2);
  const borderline = sorted.some((option) => Math.abs(option.probability - 0.5) <= 0.09);
  return { label: visible.length ? formatAnswerLabels(visible.map((option) => option.label), accessible) : "待确认", uncertain: selected.length === 0 || borderline, detail: selected.length ? "选择倾向" : "暂无过半概率" };
}

type RgbaColor = { r: number; g: number; b: number; a: number };
export type OverlayPalette = {
  text: string;
  muted: string;
  strong: string;
  shadow: string;
  bar: string;
};

/**
 * Keep the compact answer close to the page's visual weight. The expanded
 * panel remains fully readable, while the compact answer uses a low-alpha
 * foreground and becomes more visible on hover/focus.
 */
export function overlayPaletteForLuminance(luminance = 1): OverlayPalette {
  const lightBackground = luminance >= 0.52;
  if (lightBackground) {
    return {
      text: "rgba(17,24,39,.52)",
      muted: "rgba(17,24,39,.38)",
      strong: "rgba(0,0,0,.66)",
      shadow: "0 1px 2px rgba(255,255,255,.62),0 -1px 2px rgba(255,255,255,.62),1px 0 2px rgba(255,255,255,.62),-1px 0 2px rgba(255,255,255,.62)",
      bar: "rgba(17,24,39,.18)"
    };
  }
  return {
    text: "rgba(255,255,255,.58)",
    muted: "rgba(255,255,255,.44)",
    strong: "rgba(255,255,255,.78)",
    shadow: "0 1px 2px rgba(0,0,0,.58),0 -1px 2px rgba(0,0,0,.58),1px 0 2px rgba(0,0,0,.58),-1px 0 2px rgba(0,0,0,.58)",
    bar: "rgba(255,255,255,.28)"
  };
}

export class ResultOverlay {
  private host = document.createElement("div");
  private root: ShadowRoot;
  private question?: ExtractedQuestion;
  private probability?: ProbabilityResult;
  private directResult?: DirectAnswerResult;
  private failure?: Extract<WorkerResponse, { ok: false }>;
  private preview?: RecognitionPreview;
  private detailToken?: string;
  private diagnostic?: string;
  private detailsUnavailableReason?: string;
  private detailsLoaded = false;
  private editing = false;
  private viewState = new OverlayState();
  private explanationText = "";
  private position = { left: 16, top: 16 };
  private expanded = false;
  private captureAuthorized = false;
  private requestQuestion?: ExtractedQuestion;
  private requestKind: "analyze" | "direct" | "details" = "analyze";
  private visionConsent?: "allow" | "deny";
  constructor(private retry: (q: ExtractedQuestion, visionConsent?: "allow" | "deny", captureAuthorized?: boolean, rememberSite?: boolean) => void, private explain: (q: ExtractedQuestion, p: ProbabilityResult) => void, private direct: (q: ExtractedQuestion) => void, private cancel: () => void, private loadDetails: (token: string) => void = () => undefined) {
    this.host.dataset.jevSwotRoot = "true";
    this.root = this.host.attachShadow({ mode: "closed" });
  }
  setHintStyle(style?: HintStyle) {
    const fontSize = style && Number.isFinite(style.fontSize) ? Math.min(72, Math.max(10, style.fontSize)) : 18;
    const opacity = style && Number.isFinite(style.opacity) ? Math.min(1, Math.max(0.05, style.opacity)) : 0.62;
    this.host.style.setProperty("--jev-hint-font-size", `${fontSize}px`);
    this.host.style.setProperty("--jev-hint-opacity", String(opacity));
    if (style && /^#[0-9a-f]{6}$/i.test(style.color)) this.host.style.setProperty("--jev-hint-color", style.color);
    else this.host.style.removeProperty("--jev-hint-color");
  }
  dismiss() {
    this.host.remove();
    try { this.cancel(); }
    catch { /* Closing the local overlay never depends on the worker context. */ }
    this.question = undefined;
    this.editing = false; this.viewState = new OverlayState(); this.explanationText = "";
    this.requestQuestion = undefined;
    this.visionConsent = undefined;
    this.probability = undefined;
    this.directResult = undefined;
    this.failure = undefined;
    this.preview = undefined;
    this.detailToken = undefined;
    this.diagnostic = undefined; this.detailsUnavailableReason = undefined;
    this.detailsLoaded = false;
    this.captureAuthorized = false;
  }
  suspend() {
    const previous = this.host.style.visibility;
    this.host.style.visibility = "hidden";
    return () => { this.host.style.visibility = previous; };
  }
  loading(question: ExtractedQuestion, captureAuthorized = false, visionConsent?: "allow" | "deny") { if (question !== this.requestQuestion && question !== this.question) { this.editing = false; this.viewState = new OverlayState(); this.explanationText = ""; } this.explanationText = ""; this.requestQuestion = question; this.requestKind = "analyze"; this.visionConsent = visionConsent; this.question = question; this.probability = undefined; this.directResult = undefined; this.failure = undefined; this.preview = undefined; this.detailToken = undefined; this.diagnostic = undefined; this.detailsUnavailableReason = undefined; this.detailsLoaded = false; this.captureAuthorized = captureAuthorized; this.expanded = false; this.progress("正在准备识别…"); }
  showExisting(question: ExtractedQuestion, response: WorkerResponse, captureAuthorized = false) {
    this.loading(question, captureAuthorized);
    this.show(response);
  }
  directLoading(question: ExtractedQuestion) { if (question !== this.requestQuestion && question !== this.question) { this.editing = false; this.viewState = new OverlayState(); this.explanationText = ""; } this.explanationText = ""; this.requestQuestion = question; this.requestKind = "direct"; this.question = question; this.probability = undefined; this.directResult = undefined; this.failure = undefined; this.preview = undefined; this.detailToken = undefined; this.diagnostic = undefined; this.detailsUnavailableReason = undefined; this.detailsLoaded = true; this.expanded = false; this.progress("正在请求普通模型答题…"); }
  progress(message: string) { this.render("", true); const status = this.root.querySelector("[role=status]"); status?.setAttribute("aria-label", message || "正在识别详情…"); status?.setAttribute("title", message || "正在识别详情…"); }
  show(response: WorkerResponse) {
    if (response.question) this.question = response.question;
    if (response.preview) this.preview = response.preview;
    if (response.ok) { this.detailToken = response.detailToken; this.detailsUnavailableReason = response.detailsUnavailableReason; }
    if (response.ok && response.diagnostic) this.diagnostic = response.diagnostic;
    if (response.ok) this.detailsLoaded = !!response.question && !response.detailToken;
    this.failure = undefined;
    if (!response.ok) {
      this.directResult = undefined;
      this.probability = undefined;
      this.failure = response;
      this.expanded = false;
      this.render(this.compact());
      return;
    }
    if (response.directAnswer?.answerLabels.some((label) => label.trim())) {
      this.directResult = response.directAnswer;
      this.probability = undefined;
      this.expanded = false;
      this.render(this.compact());
      return;
    }
    this.directResult = undefined;
    this.probability = response.probability;
    if (!this.probability?.options.length) {
      this.show({ ok: false, code: "EMPTY_RESULT", message: "没有收到可显示的答案，请重试或校正题目。", recoverable: true });
      return;
    }
    this.expanded = false;
    this.render(this.compact());
  }
  detailsLoading() { this.requestKind = "details"; this.progress(""); }
  showDetails(response: WorkerResponse) {
    if (!response.ok) { this.show(response); return; }
    if (response.question) { this.question = response.question; this.detailsLoaded = true; }
    if (response.preview) this.preview = response.preview;
    this.failure = undefined;
    if (response.directAnswer) this.directResult = response.directAnswer;
    this.detailToken = undefined;
    this.diagnostic = response.diagnostic ?? this.diagnostic;
    this.expanded = true;
    this.render(this.editing ? this.editor() : this.details());
  }
  explanation(text: string) { this.explanationText = text; const node = this.root.querySelector("#explanation"); if (node) node.textContent = text; }
  explanationChunk(text: string) { this.explanationText += text; const node = this.root.querySelector("#explanation"); if (node) node.textContent += text; }
  private compact() {
    if (this.failure) return `<div class="answer-compact" aria-label="未能得出答案，查看详情"><strong>&lt;X&gt;</strong></div>`;
    if (this.directResult) {
      const answer = escapeHtml(formatAnswerLabels(this.directResult.answerLabels));
      const spokenAnswer = escapeHtml(formatAnswerLabels(this.directResult.answerLabels, true));
      if (this.directResult.consistency === "unverified") {
        return `<div class="answer-compact" data-uncertain="true" aria-label="参考答案 ${spokenAnswer}，未完成复核" title="${escapeHtml(this.directResult.reviewWarning ?? "未完成复核，仅供参考")} "><strong>${answer}</strong> <small>未复核</small></div>`;
      }
      return `<div class="answer-compact" aria-label="答案 ${spokenAnswer}"><strong>${answer}</strong></div>`;
    }
    const probability = this.probability; if (!probability) return "";
    const summary = summarizeAnswer(probability);
    const answer = escapeHtml(summary.label);
    const spokenAnswer = escapeHtml(summarizeAnswer(probability, true).label);
    const accessibleLabel = summary.uncertain ? `不确定，倾向 ${spokenAnswer}` : `答案 ${spokenAnswer}`;
    const uncertainty = summary.uncertain ? ` data-uncertain="true" title="不确定，仅供参考"` : "";
    return `<div class="answer-compact" aria-label="${accessibleLabel}"${uncertainty}><strong>${answer}</strong></div>`;
  }
  private details() {
    if (this.failure) return this.failureDetails();
    if (this.directResult) return this.directDetails();
    const p = this.probability; if (!p) return "";
    const rows = [...p.options].sort((a, b) => b.probability - a.probability).map((x) => {
      const questionOption = this.question?.options.find((option) => option.id === x.id);
      return `<div class="row" data-option-id="${escapeHtml(x.id)}"><div class="option-copy"><b>${escapeHtml(x.label)}</b><span title="${escapeHtml(questionOption?.text ?? "")}">${escapeHtml(questionOption?.text ?? "")}</span></div><div class="bar"><i style="width:${Math.round(x.probability * 100)}%"></i></div><strong>${(x.probability * 100).toFixed(1)}%</strong></div>`;
    }).join("");
    const summary = summarizeAnswer(p);
    const confidence = p.confidence == null ? `多选项概率相互独立，不合计为 100%${summary.uncertain ? " · 不确定" : ""}` : `整体置信度 ${(p.confidence * 100).toFixed(0)}%${summary.uncertain ? " · 不确定" : ""}`;
    return `<div class="detail-view"><div class="rows">${rows}</div><small>${confidence} · ${escapeHtml(p.model)}</small>${this.warnings()}<div class="actions"><button data-action="edit">校正题目</button><button data-action="direct-answer">普通模型答题</button><button class="primary" data-action="explain">答案解析</button></div><small>普通模型答题只发送已确认的题干、上下文和选项，不上传截图。</small><div id="explanation">${escapeHtml(this.explanationText)}</div></div>`;
  }
  private failureDetails() {
    const response = this.failure; if (!response) return "";
    if (response.code === "MODEL_TIMEOUT" || /后台请求中断|message.*(?:port|channel).*closed/i.test(response.message)) {
      return `<div class="error" role="alert">${escapeHtml(response.message)}</div><div class="actions"><button class="primary" data-action="retry-request">重试本次识别</button></div>`;
    }
    if (response.code === "SNAPSHOT_RELEASED") return `<div class="error">${escapeHtml(response.message)}</div><div class="actions"><button class="primary" data-action="retry-request">重新截图并识别</button></div>${this.editor()}`;
    const consent = response.code === "VISION_CONSENT_REQUIRED" ? `<label class="remember-site"><input type="checkbox" data-remember-site>当前网站后续都允许</label><div class="actions"><button data-action="local-only">仅本地 OCR（不上传截图）</button><button class="primary" data-action="allow-vision">允许本次上传</button></div>` : "";
    const canRetryDirect = response.code === "JEV_KEY_MISSING" || response.code === "DIRECT_ANSWER_FAILED";
    const direct = canRetryDirect && this.question ? `<div class="actions"><button class="primary" data-action="direct-answer">普通模型直接答题</button></div><small>只发送已确认的题干和选项，不上传截图。</small>` : "";
    return `<div class="error">${escapeHtml(response.message)}</div>${consent}${direct}${response.code === "VISION_CONSENT_REQUIRED" ? "" : this.editor()}`;
  }
  private directDetails() {
    const result = this.directResult; if (!result) return "";
    const points = result.knowledgePoints.length ? `<ul>${result.knowledgePoints.map((point) => `<li>${escapeHtml(point)}</li>`).join("")}</ul>` : "";
    const recognized = this.detailsLoaded && this.question?.stem ? `<div class="recognized-question"><b>题干</b><p>${escapeHtml(this.question.stem)}</p><b>候选项</b><ul class="recognized-options">${this.question.options.map((option) => `<li data-option-id="${escapeHtml(option.id)}"><strong>${escapeHtml(option.label)}</strong> ${escapeHtml(option.text)}</li>`).join("")}</ul></div>` : this.detailsUnavailableReason ? `<p class="warning" role="status">${escapeHtml(this.detailsUnavailableReason)}</p>` : `<small>点击详情后识别题干和候选项；当前先显示模型给出的可能答案。</small>`;
    const diagnostic = this.diagnostic ? `<small>${escapeHtml(this.diagnostic)}</small>` : "";
    const reviewWarning = result.consistency === "unverified" ? `<div class="warning">${escapeHtml(result.reviewWarning ?? "未完成复核，仅供参考。")}</div>` : "";
    return `<div class="detail-view"><p><strong>可能答案：${escapeHtml(formatAnswerLabels(result.answerLabels))}</strong> · ${escapeHtml(result.model)}</p>${reviewWarning}${recognized}${diagnostic}<p class="explanation-copy">${escapeHtml(result.explanation)}</p>${points}<small>不确定性：${escapeHtml(result.uncertainty)}</small>${this.warnings()}<div class="actions"><button data-action="edit">${this.detailsUnavailableReason ? "手工输入 / 校正题目" : "校正题目"}</button></div></div>`;
  }
  private warnings() { return this.question?.warnings.length ? `<div class="warning">${this.question.warnings.map(warningText).join("；")}</div>` : ""; }
  private editor() {
    const q = this.question ?? viewportQuestion();
    return `<div class="editor">${this.previewHtml()}<label>题型<select id="type"><option value="unknown" ${q.questionType === "unknown" ? "selected" : ""}>请选择题型</option><option value="single" ${q.questionType === "single" ? "selected" : ""}>单选</option><option value="multiple" ${q.questionType === "multiple" ? "selected" : ""}>多选</option></select></label><label>题干<textarea id="stem">${escapeHtml(q.stem)}</textarea></label><label>选项（每行一个）<textarea id="options">${escapeHtml(q.options.map((x) => `${x.label}. ${x.text}`).join("\n"))}</textarea></label><label>补充上下文/图形描述（可选）<textarea id="context">${escapeHtml(q.context ?? "")}</textarea></label><button class="primary" data-action="retry">重新判断</button></div>`;
  }
  private previewHtml() {
    const p = this.preview; if (!p) return "";
    const boxes = p.boxes.map((box) => `<button type="button" class="ocr-box" title="${escapeHtml(box.text)} · ${(box.confidence * 100).toFixed(0)}%" style="left:${box.x / p.width * 100}%;top:${box.y / p.height * 100}%;width:${box.width / p.width * 100}%;height:${box.height / p.height * 100}%"></button>`).join("");
    const rawText = p.boxes.map((box) => box.text).join("\n");
    const excluded = p.excludedText ? `<details class="excluded"><summary>模型排除的非题目文字</summary><pre class="ocr-text">${escapeHtml(p.excludedText)}</pre></details>` : "";
    const overallConfidence = this.question ? `整体识别置信度 ${(this.question.recognitionConfidence * 100).toFixed(0)}% · ` : "";
    return `<details class="preview" open><summary>识别原图、OCR 文本与文本框</summary><div class="preview-image"><img src="${escapeHtml(p.imageDataUrl)}" alt="本次识别的题目截图">${boxes}</div><pre class="ocr-text">${escapeHtml(rawText || "（未检测到文字）")}</pre>${excluded}<small>${overallConfidence}点击或悬停文本框可查看逐项 OCR 置信度；截图仅保留在本次覆盖层内。</small></details>`;
  }
  private render(content: string, loading = false) {
    this.viewState.capture(this.root);
    if (!this.host.isConnected) document.documentElement.append(this.host);
    const toggle = this.probability || this.directResult || this.failure
      ? `<button type="button" class="details-toggle" data-action="toggle-details" aria-expanded="${this.expanded}" aria-label="${this.expanded ? "收起详情" : "查看详情"}" title="${this.expanded ? "收起详情" : "查看详情"}"><span class="chevron" aria-hidden="true"></span></button>`
      : "";
    const palette = this.nearbyPalette();
    const paletteStyle = Object.entries(palette).map(([name, value]) => `--jev-${name}:${value}`).join(";") + `;--jev-hint-auto-color:${palette.strong.startsWith("rgba(255") ? "#ffffff" : "#000000"}`;
    this.root.innerHTML = loading
      ? `<style>${CSS_TEXT}</style><section class="compact loading" style="left:${this.position.left}px;top:${this.position.top}px;${paletteStyle}"><header role="status" aria-label="正在识别"><span class="spinner" aria-hidden="true"></span><button type="button" class="cancel-icon" data-action="cancel" aria-label="取消识别">×</button></header></section>`
      : `<style>${CSS_TEXT}</style><section class="${this.expanded ? "expanded" : "compact"}" style="left:${this.position.left}px;top:${this.position.top}px;${paletteStyle}"><header><b>做题 Jev</b><span>${toggle}<button data-action="close">×</button></span></header><main>${content}</main></section>`;
    this.root.querySelector('[data-action="close"]')?.addEventListener("click", () => this.dismiss());
    this.root.querySelector('[data-action="cancel"]')?.addEventListener("click", () => this.dismiss());
    this.root.querySelector('[data-action="toggle-details"]')?.addEventListener("click", () => {
      if (this.expanded) { this.expanded = false; this.render(this.compact()); return; }
      if (this.directResult && this.detailToken && !this.detailsLoaded) { this.detailsLoading(); this.loadDetails(this.detailToken); return; }
      this.expanded = true; this.render(this.editing ? this.editor() : this.details());
    });
    this.root.querySelector('[data-action="edit"]')?.addEventListener("click", () => { this.expanded = true; this.editing = true; this.render(this.editor()); });
    this.root.querySelector('[data-action="explain"]')?.addEventListener("click", () => { if (this.question && this.probability) { this.explanation("正在生成解析…"); this.explain(this.question, this.probability); } });
    this.root.querySelector('[data-action="direct-answer"]')?.addEventListener("click", () => { if (this.question) this.direct(this.question); });
    this.root.querySelector('[data-action="retry"]')?.addEventListener("click", () => this.submitEdit());
    this.root.querySelector('[data-action="retry-request"]')?.addEventListener("click", () => {
      if (this.requestKind === "details" && this.detailToken) { this.loadDetails(this.detailToken); return; }
      const question = this.requestQuestion ?? this.question;
      if (!question) return;
      if (this.requestKind === "direct") this.direct(question);
      else this.retry(question, this.failure?.code === "SNAPSHOT_RELEASED" ? undefined : this.visionConsent, this.captureAuthorized);
    });
    this.root.querySelector('[data-action="local-only"]')?.addEventListener("click", () => { if (this.question) this.retry(this.question, "deny", this.captureAuthorized); });
    this.root.querySelector('[data-action="allow-vision"]')?.addEventListener("click", () => {
      if (this.question) this.retry(this.question, "allow", this.captureAuthorized, !!this.root.querySelector<HTMLInputElement>("[data-remember-site]")?.checked);
    });
    this.root.querySelectorAll<HTMLElement>("[data-option-id]").forEach((row) => row.addEventListener("click", () => this.highlightOption(row.dataset.optionId!)));
    this.root.querySelectorAll<HTMLElement>(".ocr-box").forEach((box) => box.addEventListener("click", () => { const summary = box.getAttribute("title"); if (summary) box.setAttribute("data-label", summary); }));
    this.viewState.restore(this.root);
    this.bindDragging();
  }
  private nearbyPalette(): OverlayPalette {
    const fallback = overlayPaletteForLuminance();
    const doc = document as Document & {
      elementsFromPoint?: (x: number, y: number) => Element[];
    };
    const getElements = doc.elementsFromPoint?.bind(document);
    if (!getElements || typeof getComputedStyle !== "function") return fallback;

    const previousPointerEvents = this.host.style.pointerEvents;
    this.host.style.pointerEvents = "none";
    try {
      const viewportWidth = typeof innerWidth === "number" ? innerWidth : 1024;
      const viewportHeight = typeof innerHeight === "number" ? innerHeight : 768;
      const points = [
        { x: this.position.left - 8, y: this.position.top - 8 },
        { x: this.position.left + 4, y: this.position.top - 8 },
        { x: this.position.left - 8, y: this.position.top + 28 },
        { x: this.position.left + 92, y: this.position.top - 8 }
      ];
      for (const point of points) {
        const x = Math.max(0, Math.min(viewportWidth - 1, point.x));
        const y = Math.max(0, Math.min(viewportHeight - 1, point.y));
        for (const element of getElements(x, y)) {
          if (element === this.host || element.closest?.("[data-jev-swot-root]")) continue;
          const luminance = backgroundLuminance(element);
          if (luminance != null) return overlayPaletteForLuminance(luminance);
        }
      }
    } finally {
      this.host.style.pointerEvents = previousPointerEvents;
    }
    return fallback;
  }
  private highlightOption(id: string) {
    const option = this.question?.options.find(option => option.id === id);
    const rects = option?.sourceRects ?? (option?.sourceRect ? [option.sourceRect] : []);
    for (const originalRect of rects) {
    const rect = { ...originalRect }, clip = this.question?.sourceClipRect;
    if (clip) {
      const right = Math.min(rect.x + rect.width, clip.x + clip.width), bottom = Math.min(rect.y + rect.height, clip.y + clip.height);
      rect.x = Math.max(rect.x, clip.x); rect.y = Math.max(rect.y, clip.y);
      rect.width = right - rect.x; rect.height = bottom - rect.y;
      if (rect.width <= 0 || rect.height <= 0) continue;
    }
    const documentSpace = this.question?.coordinateSpace === "document";
    if (documentSpace && (rect.x + rect.width < window.scrollX || rect.x > window.scrollX + window.innerWidth || rect.y + rect.height < window.scrollY || rect.y > window.scrollY + window.innerHeight)) {
      continue;
    }
    const x = documentSpace ? rect.x - window.scrollX : rect.x;
    const y = documentSpace ? rect.y - window.scrollY : rect.y;
    const marker = document.createElement("div"); marker.dataset.jevSwotRoot = "highlight";
    Object.assign(marker.style, { position: "fixed", zIndex: "2147483645", pointerEvents: "none", left: `${x}px`, top: `${y}px`, width: `${rect.width}px`, height: `${rect.height}px`, border: "2px solid #f59e0b", background: "#f59e0b22", borderRadius: "4px" });
    document.documentElement.append(marker); setTimeout(() => marker.remove(), 1800);
    }
  }
  private bindDragging() {
    const section = this.root.querySelector("section") as HTMLElement | null;
    const header = this.root.querySelector("header") as HTMLElement | null;
    if (!section || !header) return;
    header.addEventListener("pointerdown", (event) => {
      if ((event.target as Element).closest("button")) return;
      const bounds = section.getBoundingClientRect(), dx = event.clientX - bounds.left, dy = event.clientY - bounds.top;
      header.setPointerCapture(event.pointerId);
      const move = (next: PointerEvent) => {
        this.position.left = Math.max(0, Math.min(innerWidth - section.offsetWidth, next.clientX - dx));
        this.position.top = Math.max(0, Math.min(innerHeight - 40, next.clientY - dy));
        section.style.left = `${this.position.left}px`; section.style.top = `${this.position.top}px`;
      };
      header.addEventListener("pointermove", move);
      header.addEventListener("pointerup", () => header.removeEventListener("pointermove", move), { once: true });
    });
  }
  private submitEdit() {
    const original = this.question ?? viewportQuestion();
    const stem = (this.root.querySelector("#stem") as HTMLTextAreaElement).value.trim();
    const lines = (this.root.querySelector("#options") as HTMLTextAreaElement).value.split("\n").map((x) => x.trim()).filter(Boolean);
    const options = lines.map((line, i) => ({ id: `option_${i + 1}`, ...(parseOptionLine(line, i) ?? { label: fallbackOptionLabel(i), text: line }) }));
    const context = (this.root.querySelector("#context") as HTMLTextAreaElement).value.trim();
    const q: ExtractedQuestion = { ...original, source: "user-edited", stem, options, context, questionType: (this.root.querySelector("#type") as HTMLSelectElement).value as ExtractedQuestion["questionType"], recognitionConfidence: 1, warnings: [] };
    this.retry(q);
  }
}
function warningText(w: string) { return ({ LOW_OCR_CONFIDENCE: "OCR 置信度较低", POSSIBLE_FORMULA: "可能包含公式", POSSIBLE_DIAGRAM: "可能依赖图形", INCOMPLETE_OPTIONS: "选项可能不完整", VISION_MODEL_REQUIRED: "建议使用视觉模型", VISION_MODEL_UNSUPPORTED: "当前视觉模型不支持图片，已降级到本地 OCR", VISION_SERVICE_UNAVAILABLE: "视觉服务暂时不可用，已降级到本地 OCR", DOM_OCR_CONFLICT: "网页文字与 OCR 结果冲突", STRUCTURE_REVIEW_REQUIRED: "题目结构尚未确认，请校正" } as Record<string, string>)[w] ?? w; }
function escapeHtml(value: string) { return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!); }
const CSS_TEXT = `
.recognized-options{list-style:none;padding-left:0}
.remember-site{display:flex;align-items:center;gap:6px;margin:8px 0;font-size:12px}.remember-site input{width:14px;height:14px;margin:0}
:host{all:initial}
section{position:fixed;z-index:2147483647;left:12px;top:12px;width:220px;max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);overflow:auto;background:transparent;color:var(--jev-text,#111827);border:0;border-radius:0;box-shadow:none;font:13px/1.4 system-ui,sans-serif;text-shadow:var(--jev-shadow,0 1px 2px rgba(255,255,255,.98),0 -1px 2px rgba(255,255,255,.98),1px 0 2px rgba(255,255,255,.98),-1px 0 2px rgba(255,255,255,.98));transition:opacity .16s ease}
section.compact{width:max-content;min-width:0;border-radius:0;background:transparent;box-shadow:none}
section.compact header{border-bottom:0;padding:4px 6px;gap:4px;opacity:.62}
section.compact:hover header,section.compact:focus-within header{opacity:.96}
section.compact header>b{display:none}
section.compact header button{font-size:11px;padding:1px 4px}
section.compact main{padding:3px 8px 5px}
section.loading header{padding:2px 4px;gap:6px;justify-content:flex-start;align-items:center}
section.loading .spinner{width:12px;height:12px;margin:0;border-color:var(--jev-bar,rgba(17,24,39,.2));border-top-color:var(--jev-strong,#111827)}
section.loading header .cancel-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:0;background:transparent;font-size:18px;line-height:1;color:var(--jev-text,#111827)}
section.expanded{width:360px;max-width:calc(100vw - 24px)}
header{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border-bottom:0;cursor:move}
header span{display:flex;gap:4px}
header button{background:transparent;border:0;color:var(--jev-text,#111827);font-size:12px;padding:2px 5px;text-shadow:inherit}
.details-toggle{width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center}
.chevron{display:block;width:7px;height:7px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);margin-top:-4px}
.details-toggle[aria-label="收起详情"] .chevron{transform:rotate(225deg);margin-top:4px}
main{padding:10px}
.answer-compact{display:flex;align-items:baseline;white-space:nowrap;overflow:hidden;color:var(--jev-text,#111827)}
.answer-compact strong{color:var(--jev-strong,#000);font-size:18px;line-height:1.1;overflow:hidden;text-overflow:ellipsis}
section.compact .answer-compact{opacity:var(--jev-hint-opacity,.62);color:var(--jev-hint-color,var(--jev-hint-auto-color,#000))}
section.compact .answer-compact strong{font-size:var(--jev-hint-font-size,18px);color:inherit}
section.compact .answer-compact small{color:inherit}
.answer-compact[data-uncertain="true"] strong{text-decoration:underline dotted;text-decoration-thickness:1px;text-underline-offset:3px}
.answer-compact small{color:var(--jev-muted,var(--jev-text,#111827))}
.row{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(48px,1fr) 52px;gap:8px;align-items:center;margin:9px 0}
.row[data-option-id],.recognized-options [data-option-id]{cursor:pointer}
.row[data-option-id]:hover{background:rgba(255,255,255,.38);border-radius:4px}
.option-copy{min-width:0;display:flex;gap:6px;align-items:baseline}
.option-copy>b{flex:0 0 auto}
.option-copy span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--jev-text,#111827)}
.bar{height:9px;background:var(--jev-bar,rgba(17,24,39,.2));border-radius:9px;overflow:hidden}
.bar i{display:block;height:100%;background:linear-gradient(90deg,#16a34a,#2563eb)}
small{color:var(--jev-muted,var(--jev-text,#111827))}
.warning,.error{margin:10px 0;padding:9px;border-radius:8px;background:rgba(255,255,255,.82);color:#111827;border:1px solid rgba(17,24,39,.25)}
.error{background:rgba(255,255,255,.9)}
.actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
button{cursor:pointer;border:1px solid rgba(17,24,39,.38);background:rgba(255,255,255,.82);color:#111827;padding:6px 10px;border-radius:7px;text-shadow:inherit}
.primary{background:rgba(255,255,255,.95);border-color:#111827;color:#111827}
.editor label{display:block;margin:9px 0}
.editor textarea,.editor select{box-sizing:border-box;width:100%;margin-top:4px;background:rgba(255,255,255,.9);color:#111827;border:1px solid rgba(17,24,39,.45);border-radius:7px;padding:7px;text-shadow:none}
.editor textarea{min-height:64px;resize:vertical}
.preview{margin-bottom:12px}
.preview summary{cursor:pointer}
.preview-image{position:relative;margin:7px 0;line-height:0}
.preview-image img{display:block;width:100%;height:auto;background:#fff}
.ocr-text{max-height:140px;overflow:auto;white-space:pre-wrap;margin:7px 0;padding:7px;background:rgba(255,255,255,.86);color:#111827;border-radius:7px;font:12px/1.4 ui-monospace,monospace;text-shadow:none}
.ocr-box{position:absolute;padding:0;border:1px solid #0891b2;background:rgba(34,211,238,.18);border-radius:2px}
.ocr-box:hover,.ocr-box:focus{background:rgba(245,158,11,.25);border-color:#d97706}
.ocr-box[data-label]::after{content:attr(data-label);position:absolute;left:0;top:100%;z-index:2;min-width:120px;padding:4px;background:rgba(255,255,255,.94);color:#111827;font:11px/1.3 system-ui;white-space:normal;text-shadow:none;border:1px solid rgba(17,24,39,.25);border-radius:4px}
.spinner{display:inline-block;width:14px;height:14px;border:2px solid rgba(17,24,39,.35);border-top-color:#111827;border-radius:50%;animation:s .8s linear infinite;margin-right:8px}
@keyframes s{to{transform:rotate(360deg)}}
#explanation{white-space:pre-wrap;margin-top:12px;color:#111827}
`;

function parseCssColor(value: string): RgbaColor | undefined {
  const text = value.trim().toLowerCase();
  if (!text || text === "transparent") return undefined;
  if (text.startsWith("#")) {
    const hex = text.slice(1);
    if (![3, 4, 6, 8].includes(hex.length) || !/^[0-9a-f]+$/i.test(hex)) return undefined;
    const expanded = hex.length <= 4 ? [...hex].map((part) => part + part).join("") : hex;
    const hasAlpha = expanded.length === 8;
    return {
      r: Number.parseInt(expanded.slice(0, 2), 16),
      g: Number.parseInt(expanded.slice(2, 4), 16),
      b: Number.parseInt(expanded.slice(4, 6), 16),
      a: hasAlpha ? Number.parseInt(expanded.slice(6, 8), 16) / 255 : 1
    };
  }
  const match = text.match(/^rgba?\((.*)\)$/);
  if (!match) return undefined;
  const parts = match[1].replace("/", " ").split(/[\s,]+/).filter(Boolean);
  if (parts.length < 3) return undefined;
  const channel = (part: string) => {
    const parsed = Number.parseFloat(part);
    if (!Number.isFinite(parsed)) return undefined;
    return Math.max(0, Math.min(255, part.endsWith("%") ? parsed * 2.55 : parsed));
  };
  const r = channel(parts[0]);
  const g = channel(parts[1]);
  const b = channel(parts[2]);
  if (r == null || g == null || b == null) return undefined;
  const alphaValue = parts[3] == null ? 1 : Number.parseFloat(parts[3].replace("%", ""));
  if (!Number.isFinite(alphaValue)) return undefined;
  return { r, g, b, a: Math.max(0, Math.min(1, parts[3]?.endsWith("%") ? alphaValue / 100 : alphaValue)) };
}

function backgroundLuminance(element: Element): number | undefined {
  let current: Element | null = element;
  while (current) {
    const background = parseCssColor(getComputedStyle(current).backgroundColor);
    if (background && background.a > 0.04) {
      const r = background.r * background.a + 255 * (1 - background.a);
      const g = background.g * background.a + 255 * (1 - background.a);
      const b = background.b * background.a + 255 * (1 - background.a);
      return relativeLuminance(r, g, b);
    }
    current = current.parentElement;
  }
  return undefined;
}

function relativeLuminance(r: number, g: number, b: number) {
  const channel = (value: number) => {
    const normalized = value / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
