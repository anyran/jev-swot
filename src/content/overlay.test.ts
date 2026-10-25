import { describe, expect, it, vi } from "vitest";
import { overlayPaletteForLuminance, ResultOverlay, summarizeAnswer } from "./overlay";
import type { ExtractedQuestion, ProbabilityResult, WorkerResponse } from "../shared/types";

const question: ExtractedQuestion = {
  source: "dom",
  questionType: "single",
  stem: "Which number is even?",
  options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }],
  sourceRect: { x: 0, y: 0, width: 1, height: 1 },
  recognitionConfidence: 1,
  warnings: []
};
function shadow(overlay: ResultOverlay): ShadowRoot { return (overlay as unknown as { root: ShadowRoot }).root; }
function close(overlay: ResultOverlay) { shadow(overlay).querySelector<HTMLElement>('[data-action="close"]')?.click(); }
function toggleDetails(overlay: ResultOverlay) { shadow(overlay).querySelector<HTMLElement>('[data-action="toggle-details"]')!.click(); }

describe("compact answer summary", () => {
  it("updates hint style on an existing answer without replacing content or details", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.show({ ok: true, question, directAnswer: { answerOptionIds: ["option_2"], answerLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "低", model: "test" } });
    const answer = shadow(overlay).querySelector(".answer-compact");
    overlay.setHintStyle({ fontSize: 36, opacity: .25, color: "#cc2233" });
    const host = shadow(overlay).host as HTMLElement;
    expect(host.style.getPropertyValue("--jev-hint-font-size")).toBe("36px");
    expect(host.style.getPropertyValue("--jev-hint-opacity")).toBe("0.25");
    expect(host.style.getPropertyValue("--jev-hint-color")).toBe("#cc2233");
    expect(shadow(overlay).querySelector(".answer-compact")).toBe(answer);
    expect(answer?.textContent).toBe("B");
    toggleDetails(overlay);
    expect(shadow(overlay).querySelector(".explanation-copy")?.textContent).toBe("4 是偶数。");
    overlay.setHintStyle({ fontSize: 18, opacity: .62, color: "auto" });
    expect(host.style.getPropertyValue("--jev-hint-color")).toBe("");
    close(overlay);
  });
  it("shows a model timeout and retries only on click with the original capture and consent", () => {
    const retry = vi.fn();
    const overlay = new ResultOverlay(retry, vi.fn(), vi.fn(), vi.fn());
    overlay.loading(question, true, "allow");
    overlay.show({ ok: false, code: "MODEL_TIMEOUT", message: "模型请求超时（等待上限 180 秒）。", recoverable: true, question: { ...question } });
    expect(shadow(overlay).querySelector(".answer-compact")?.textContent).toBe("<X>");
    expect(shadow(overlay).querySelector('[role="alert"]')).toBeNull();
    expect(shadow(overlay).querySelector('[data-action="retry-request"]')).toBeNull();
    toggleDetails(overlay);
    expect(shadow(overlay).querySelector('[role="alert"]')?.textContent).toContain("180 秒");
    expect(shadow(overlay).querySelector(".spinner")).toBeNull();
    expect(shadow(overlay).querySelector(".editor")).toBeNull();
    expect(retry).not.toHaveBeenCalled();
    shadow(overlay).querySelector<HTMLElement>('[data-action="retry-request"]')!.click();
    expect(retry).toHaveBeenCalledWith(question, "allow", true);
    expect(retry.mock.calls[0][0]).toBe(question);
    close(overlay);
  });
  it("retries the same pending details instead of starting a new question", () => {
    const details = vi.fn(), retry = vi.fn();
    const overlay = new ResultOverlay(retry, vi.fn(), vi.fn(), vi.fn(), details);
    overlay.loading(question);
    overlay.show({ ok: true, detailToken: "same-capture", directAnswer: { answerOptionIds: [], answerLabels: ["B"], explanation: "参考解析", knowledgePoints: [], uncertainty: "低", model: "test" } });
    overlay.detailsLoading();
    overlay.showDetails({ ok: false, code: "MODEL_TIMEOUT", message: "模型请求超时。", recoverable: true });
    toggleDetails(overlay);
    shadow(overlay).querySelector<HTMLElement>('[data-action="retry-request"]')!.click();
    expect(details).toHaveBeenCalledWith("same-capture");
    expect(retry).not.toHaveBeenCalled();
    close(overlay);
  });
  it("marks a reference answer whose review could not finish in both compact and detailed views", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.loading(question);
    overlay.show({ ok: true, question, directAnswer: { answerOptionIds: ["option_2"], answerLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "较低", model: "test", consistency: "unverified", reviewWarning: "复核超时，仅供参考。" } });
    expect(shadow(overlay).querySelector(".answer-compact")?.textContent).toContain("未复核");
    expect(shadow(overlay).querySelector(".answer-compact")?.getAttribute("aria-label")).toContain("未完成复核");
    shadow(overlay).querySelector<HTMLElement>('[data-action="toggle-details"]')!.click();
    expect(shadow(overlay).textContent).toContain("复核超时，仅供参考。");
    expect(shadow(overlay).querySelector(".editor")).toBeNull();
    close(overlay);
  });
  it("clears a previous answer if details reveal a consistency failure", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.loading(question);
    overlay.show({ ok: true, directAnswer: { answerOptionIds: ["option_2"], answerLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "较低", model: "test" } });
    overlay.showDetails({ ok: false, code: "DETAILS_FAILED", message: "需复核：选项无法对应。", recoverable: true });
    expect(shadow(overlay).textContent).not.toContain("需复核");
    expect(shadow(overlay).querySelector(".answer-compact")?.textContent).toBe("<X>");
    expect((overlay as unknown as { directResult?: unknown }).directResult).toBeUndefined();
    toggleDetails(overlay);
    expect(shadow(overlay).textContent).toContain("需复核：选项无法对应。");
    close(overlay);
  });
  it.each(["STRUCTURE_REVIEW_REQUIRED", "CAPTURE_FAILED", "DIRECT_ANSWER_FAILED", "UNEXPECTED", "EXTENSION_CONTEXT_INVALIDATED", "VISION_CONSENT_REQUIRED"])("keeps %s compact until explicitly expanded, and can collapse again", (code) => {
    const retry = vi.fn(), direct = vi.fn(), loadDetails = vi.fn();
    const overlay = new ResultOverlay(retry, vi.fn(), direct, vi.fn(), loadDetails);
    overlay.show({ ok: false, code, message: "错误详情 <script>test</script>", recoverable: true, question });
    expect(shadow(overlay).querySelector("section")?.className).toBe("compact");
    expect(shadow(overlay).querySelector("main")?.textContent).toBe("<X>");
    expect(shadow(overlay).querySelector(".error, .editor, .remember-site")).toBeNull();
    expect(shadow(overlay).textContent).not.toContain("错误详情");
    toggleDetails(overlay);
    expect(shadow(overlay).querySelector("section")?.className).toBe("expanded");
    expect(shadow(overlay).querySelector(".error")?.textContent).toBe("错误详情 <script>test</script>");
    expect(shadow(overlay).querySelector("script")).toBeNull();
    expect(shadow(overlay).querySelector('[data-action="toggle-details"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(loadDetails).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(direct).not.toHaveBeenCalled();
    toggleDetails(overlay);
    expect(shadow(overlay).querySelector("main")?.textContent).toBe("<X>");
    expect(shadow(overlay).querySelector(".error, .editor")).toBeNull();
    close(overlay);
    expect(shadow(overlay).host.isConnected).toBe(false);
  });
  it.each<WorkerResponse>([
    { ok: true },
    { ok: true, probability: { mode: "single-distribution", options: [], model: "empty" } },
    { ok: true, directAnswer: { answerOptionIds: [], answerLabels: [], explanation: "没有答案", knowledgePoints: [], uncertainty: "", model: "empty" } }
  ])("replaces stale answers with X when no answer is returned: %j", (response) => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    const success: WorkerResponse = { ok: true, question, probability: { mode: "single-distribution", options: [{ id: "option_2", label: "B", probability: 1 }], model: "test" } };
    overlay.show(success);
    overlay.show(response);
    expect(shadow(overlay).querySelector(".answer-compact")?.textContent).toBe("<X>");
    toggleDetails(overlay);
    expect(shadow(overlay).querySelector(".error")?.textContent).toContain("没有收到可显示的答案");
    overlay.show(success);
    expect(shadow(overlay).querySelector(".answer-compact")?.textContent).toBe("B");
    toggleDetails(overlay);
    expect(shadow(overlay).querySelector(".error")).toBeNull();
    close(overlay);
  });
  it("shows only a spinner and cancel icon throughout recognition and removes them on cancel", () => {
    const cancel = vi.fn();
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), cancel);
    overlay.loading(question, true);
    for (const message of ["正在加载本地 PP-OCRv5 模型…", "正在让视觉模型直接判断可能答案…"]) {
      overlay.progress(message);
      expect(shadow(overlay).querySelector("section")?.textContent).toBe("×");
      expect(shadow(overlay).querySelectorAll("button")).toHaveLength(1);
      expect(shadow(overlay).querySelector(".spinner")).not.toBeNull();
      expect(shadow(overlay).querySelector("main")).toBeNull();
    }
    const icon = shadow(overlay).querySelector<HTMLButtonElement>("[data-action='cancel']")!;
    expect(icon.getAttribute("aria-label")).toBe("取消识别");
    icon.click();
    expect(cancel).toHaveBeenCalledOnce();
    expect(shadow(overlay).host.isConnected).toBe(false);
  });
  it("removes the overlay before cancelling an invalidated worker request", () => {
    const cancel = vi.fn(() => { throw new Error("Extension context invalidated."); });
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), cancel);
    overlay.loading(question, true);
    const host = shadow(overlay).host;
    expect(host.isConnected).toBe(true);
    shadow(overlay).querySelector<HTMLElement>('[data-action="cancel"]')!.click();
    expect(host.isConnected).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("uses a subtle dark palette on light pages and a light palette on dark pages", () => {
    expect(overlayPaletteForLuminance(0.9)).toMatchObject({
      text: "rgba(17,24,39,.52)",
      strong: "rgba(0,0,0,.66)"
    });
    expect(overlayPaletteForLuminance(0.08)).toMatchObject({
      text: "rgba(255,255,255,.58)",
      strong: "rgba(255,255,255,.78)"
    });
  });

  it("shows the highest-probability single answer", () => {
    const probability: ProbabilityResult = {
      mode: "single-distribution",
      options: [
        { id: "option_1", label: "A", probability: 0.27 },
        { id: "option_2", label: "B", probability: 0.73 }
      ],
      confidence: 0.82,
      model: "jev-test"
    };
    expect(summarizeAnswer(probability)).toEqual({ label: "B", uncertain: false, detail: "73%" });
  });

  it("marks a low-confidence single answer as a tendency", () => {
    const probability: ProbabilityResult = {
      mode: "single-distribution",
      options: [{ id: "option_1", label: "A", probability: 0.55 }, { id: "option_2", label: "B", probability: 0.45 }],
      confidence: 0.4,
      model: "jev-test"
    };
    expect(summarizeAnswer(probability)).toMatchObject({ label: "A", uncertain: true, detail: "55%" });
  });

  it("marks an uncertain compact answer without adding visible label text", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.show({ ok: true, question, probability: { mode: "single-distribution", options: [{ id: "option_1", label: "A", probability: 0.55 }, { id: "option_2", label: "B", probability: 0.45 }], confidence: 0.4, model: "jev-test" } });
    const compact = shadow(overlay).querySelector<HTMLElement>(".answer-compact");
    expect(compact?.textContent).toBe("A");
    expect(compact?.dataset.uncertain).toBe("true");
    expect(compact?.getAttribute("title")).toContain("不确定");
    close(overlay);
  });

  it("stays conservative when the provider omits confidence", () => {
    expect(summarizeAnswer({
      mode: "single-distribution",
      options: [{ id: "option_1", label: "A", probability: 0.55 }, { id: "option_2", label: "B", probability: 0.45 }],
      model: "jev-test"
    })).toMatchObject({ label: "A", uncertain: true });
  });

  it("does not present an empty single distribution as a confirmed answer", () => {
    expect(summarizeAnswer({ mode: "single-distribution", options: [], model: "jev-test" })).toEqual({ label: "待确认", uncertain: true, detail: "" });
  });

  it("shows all multiple-choice options above the selection threshold", () => {
    const probability: ProbabilityResult = {
      mode: "independent-selection",
      options: [
        { id: "option_1", label: "A", probability: 0.8 },
        { id: "option_2", label: "B", probability: 0.2 },
        { id: "option_3", label: "C", probability: 0.6 }
      ],
      model: "jev-test"
    };
    expect(summarizeAnswer(probability)).toEqual({ label: "AC", uncertain: false, detail: "选择倾向" });
  });

  it("falls back to the two strongest multiple-choice options when none exceeds 50%", () => {
    const probability: ProbabilityResult = {
      mode: "independent-selection",
      options: [
        { id: "option_1", label: "A", probability: 0.42 },
        { id: "option_2", label: "B", probability: 0.38 },
        { id: "option_3", label: "C", probability: 0.1 }
      ],
      model: "jev-test"
    };
    expect(summarizeAnswer(probability)).toEqual({ label: "AB", uncertain: true, detail: "暂无过半概率" });
  });

  it("marks a multiple-choice probability near the selection threshold as uncertain", () => {
    const probability: ProbabilityResult = {
      mode: "independent-selection",
      options: [{ id: "option_1", label: "A", probability: 0.51 }, { id: "option_2", label: "B", probability: 0.2 }],
      model: "jev-test"
    };
    expect(summarizeAnswer(probability)).toMatchObject({ label: "A", uncertain: true, detail: "选择倾向" });
  });

  it("offers ordinary-model direct answering from expanded probability details", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.show({ ok: true, question, probability: { mode: "single-distribution", options: [{ id: "option_1", label: "A", probability: 0.1 }, { id: "option_2", label: "B", probability: 0.9 }], confidence: 0.9, model: "jev-test" } });
    expect(shadow(overlay).querySelector(".answer-compact")?.textContent).toBe("B");
    expect(shadow(overlay).querySelector(".answer-compact span")).toBeNull();
    shadow(overlay).querySelector<HTMLElement>('[data-action="toggle-details"]')?.click();
    const toggle = shadow(overlay).querySelector<HTMLButtonElement>('[data-action="toggle-details"]');
    expect(toggle?.textContent).toBe("");
    expect(toggle?.getAttribute("aria-label")).toBe("收起详情");
    expect(shadow(overlay).querySelector('[data-action="direct-answer"]')).not.toBeNull();
    close(overlay);
  });

  it("defensively honors a detail token even when a future response includes preliminary text", () => {
    const loadDetails = vi.fn();
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn(), loadDetails);
    overlay.show({ ok: true, question, directAnswer: { answerOptionIds: [], answerLabels: ["B"], explanation: "参考", knowledgePoints: [], uncertainty: "低", model: "test" }, detailToken: "ocr-token" });
    toggleDetails(overlay);
    expect(loadDetails).toHaveBeenCalledWith("ocr-token");
    overlay.progress("正在按 OCR 行证据整理题目…");
    expect(shadow(overlay).querySelector("[role=status]")?.getAttribute("title")).toContain("OCR 行证据");
    expect(shadow(overlay).querySelector("section")?.textContent).toBe("×");
    overlay.dismiss();
  });
  it("uses the shared checkbox option parser after manual correction", () => {
    const retry = vi.fn(), overlay = new ResultOverlay(retry, vi.fn(), vi.fn(), vi.fn());
    overlay.show({ ok: false, question, code: "QUESTION_INCOMPLETE", message: "校正", recoverable: true });
    toggleDetails(overlay);
    const input = shadow(overlay).querySelector<HTMLTextAreaElement>("#options")!;
    input.value = "☐ A. 3\n☑ B. 4";
    shadow(overlay).querySelector<HTMLButtonElement>('[data-action="retry"]')!.click();
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({ options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }] }));
    overlay.dismiss();
  });
  it("keeps the answer and explanation available when a large capture cannot retain automatic details", () => {
    const loadDetails = vi.fn();
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn(), loadDetails);
    overlay.show({ ok: true, directAnswer: { answerOptionIds: [], answerLabels: ["B"], explanation: "有效的解析", knowledgePoints: [], uncertainty: "低", model: "test" }, detailsUnavailableReason: "本题截图素材超过详情缓存容量，当前答案和解析仍可查看。" });
    expect(shadow(overlay).querySelector(".answer-compact")?.textContent).toBe("B");
    toggleDetails(overlay);
    expect(loadDetails).not.toHaveBeenCalled();
    expect(shadow(overlay).querySelector(".warning")?.textContent).toContain("超过详情缓存容量");
    expect(shadow(overlay).querySelector(".explanation-copy")?.textContent).toBe("有效的解析");
    expect(shadow(overlay).textContent).not.toContain("点击详情后识别");
    overlay.dismiss();
  });
  it("displays only the question's option labels in recognized details", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.show({ ok: true, question, directAnswer: { answerOptionIds: [], answerLabels: ["B"], explanation: "解析", knowledgePoints: [], uncertainty: "低", model: "test" } });
    toggleDetails(overlay);
    expect(shadow(overlay).querySelector(".recognized-question ol")).toBeNull();
    expect([...shadow(overlay).querySelectorAll(".recognized-options strong")].map(node => node.textContent)).toEqual(["A", "B"]);
    overlay.dismiss();
  });
  it("loads question details only after opening a vision answer", () => {
    const loadDetails = vi.fn();
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn(), loadDetails);
    overlay.show({ ok: true, directAnswer: { answerOptionIds: [], answerLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "题干信息充分。", model: "vision-model" }, detailToken: "detail-1", diagnostic: "视觉模型已直接判断答案。" });
    expect(shadow(overlay).querySelector(".answer-compact")?.textContent).toBe("B");
    shadow(overlay).querySelector<HTMLElement>('[data-action="toggle-details"]')?.click();
    expect(loadDetails).toHaveBeenCalledWith("detail-1");
    expect(shadow(overlay).querySelector(".loading .spinner")).not.toBeNull();
    expect(shadow(overlay).querySelector("section")?.textContent).toBe("×");
    overlay.showDetails({ ok: true, question, directAnswer: { answerOptionIds: ["option_2"], answerLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "题干信息充分。", model: "vision-model" } });
    expect(shadow(overlay).textContent).toContain("Which number is even?");
    close(overlay);
  });

  it("attaches adaptive palette variables to the compact overlay", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.show({ ok: true, question, probability: { mode: "single-distribution", options: [{ id: "option_1", label: "A", probability: 0.1 }, { id: "option_2", label: "B", probability: 0.9 }], confidence: 0.9, model: "jev-test" } });
    const section = shadow(overlay).querySelector("section");
    expect(section?.getAttribute("style")).toContain("--jev-text:");
    expect(section?.getAttribute("style")).toContain("--jev-shadow:");
    close(overlay);
  });

  it("samples a dark page background before choosing the compact palette", () => {
    const pageSurface = document.createElement("div");
    pageSurface.style.backgroundColor = "rgb(0, 0, 0)";
    document.body.append(pageSurface);
    const previous = (document as Document & { elementsFromPoint?: unknown }).elementsFromPoint;
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: vi.fn(() => [pageSurface]) });
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    try {
      overlay.show({ ok: true, question, probability: { mode: "single-distribution", options: [{ id: "option_1", label: "A", probability: 0.1 }, { id: "option_2", label: "B", probability: 0.9 }], confidence: 0.9, model: "jev-test" } });
      expect(shadow(overlay).querySelector("section")?.getAttribute("style")).toContain("--jev-text:rgba(255,255,255,.58)");
    } finally {
      close(overlay);
      pageSurface.remove();
      if (previous) Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: previous });
      else Reflect.deleteProperty(document, "elementsFromPoint");
    }
  });

  it("keeps an unknown question type unknown until the user chooses one", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.show({ ok: false, code: "STRUCTURE_REVIEW_REQUIRED", message: "请校正", recoverable: true, question: { ...question, questionType: "unknown" } });
    toggleDetails(overlay);
    const select = shadow(overlay).querySelector<HTMLSelectElement>("#type");
    expect(select?.value).toBe("unknown");
    close(overlay);
  });

  it("keeps the shortcut capture grant when retrying vision consent", () => {
    const retry = vi.fn();
    const overlay = new ResultOverlay(retry, vi.fn(), vi.fn(), vi.fn());
    overlay.loading(question, true);
    overlay.show({ ok: false, code: "VISION_CONSENT_REQUIRED", message: "允许上传？", recoverable: true });
    expect(retry).not.toHaveBeenCalled();
    toggleDetails(overlay);
    shadow(overlay).querySelector<HTMLElement>('[data-action="allow-vision"]')?.click();
    expect(retry).toHaveBeenCalledWith(question, "allow", true, false);

    overlay.loading(question, true);
    overlay.show({ ok: false, code: "VISION_CONSENT_REQUIRED", message: "允许上传？", recoverable: true });
    toggleDetails(overlay);
    shadow(overlay).querySelector<HTMLInputElement>("[data-remember-site]")!.checked = true;
    shadow(overlay).querySelector<HTMLElement>('[data-action="allow-vision"]')?.click();
    expect(retry).toHaveBeenLastCalledWith(question, "allow", true, true);

    overlay.loading(question, true);
    overlay.show({ ok: false, code: "VISION_CONSENT_REQUIRED", message: "允许上传？", recoverable: true });
    toggleDetails(overlay);
    shadow(overlay).querySelector<HTMLElement>('[data-action="local-only"]')?.click();
    expect(retry).toHaveBeenLastCalledWith(question, "deny", true);
    close(overlay);
  });
});


describe("correction draft persistence", () => {
  it("keeps fields, caret and scroll through collapse, progress, and a failure; resets for a new question", () => {
    const retry = vi.fn();
    const overlay = new ResultOverlay(retry, vi.fn(), vi.fn(), vi.fn());
    const failure: WorkerResponse = { ok: false, code: "OCR_FAILED", message: "请校正", recoverable: true };
    overlay.loading(question); overlay.show(failure); toggleDetails(overlay);
    shadow(overlay).querySelector<HTMLElement>('[data-action="edit"]')?.click();
    const stem = shadow(overlay).querySelector<HTMLTextAreaElement>("#stem")!;
    stem.value = "未提交的题干"; stem.focus(); stem.setSelectionRange(2, 4, "backward"); stem.scrollTop = 25;
    shadow(overlay).querySelector<HTMLTextAreaElement>("#context")!.value = "草稿上下文";
    shadow(overlay).querySelector<HTMLSelectElement>("#type")!.value = "multiple";
    shadow(overlay).querySelector<HTMLElement>("section")!.scrollTop = 180;
    toggleDetails(overlay); toggleDetails(overlay);
    let restored = shadow(overlay).querySelector<HTMLTextAreaElement>("#stem")!;
    expect(restored.value).toBe("未提交的题干");
    expect([restored.selectionStart, restored.selectionEnd, restored.selectionDirection, restored.scrollTop]).toEqual([2, 4, "backward", 25]);
    expect(shadow(overlay).querySelector<HTMLElement>("section")!.scrollTop).toBe(180);
    overlay.progress("更新状态"); overlay.show(failure); toggleDetails(overlay);
    restored = shadow(overlay).querySelector<HTMLTextAreaElement>("#stem")!;
    expect(restored.value).toBe("未提交的题干");
    shadow(overlay).querySelector<HTMLElement>('[data-action="retry"]')!.click();
    expect(retry.mock.calls[0][0]).toMatchObject({ stem: "未提交的题干", context: "草稿上下文", questionType: "multiple" });
    overlay.loading({ ...question, stem: "另一道题" }); overlay.show(failure); toggleDetails(overlay);
    expect(shadow(overlay).querySelector<HTMLTextAreaElement>("#stem")!.value).toBe("另一道题");
    close(overlay);
  });
  it("highlights each evidenced OCR box rather than the gap between wrapped lines", () => {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    const rects = [{ x: 10, y: 30, width: 70, height: 10 }, { x: 10, y: 60, width: 80, height: 10 }];
    overlay.loading({ ...question, options: [{ ...question.options[0], sourceRects: rects }] });
    (overlay as unknown as { highlightOption(id: string): void }).highlightOption("option_1");
    const markers = [...document.querySelectorAll<HTMLElement>('[data-jev-swot-root="highlight"]')];
    expect(markers.map(node => [node.style.top, node.style.height])).toEqual([["30px", "10px"], ["60px", "10px"]]);
    markers.forEach(node => node.remove()); overlay.dismiss();
  });
});


it("clips multiline highlights to the question's original internal scroll viewport", () => {
  const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
  overlay.loading({ ...question, sourceClipRect: { x: 10, y: 100, width: 100, height: 200 }, options: [{ ...question.options[0], sourceRects: [{ x: 20, y: 280, width: 50, height: 40 }, { x: 20, y: 400, width: 50, height: 20 }] }] });
  (overlay as unknown as { highlightOption(id: string): void }).highlightOption("option_1");
  const markers = [...document.querySelectorAll<HTMLElement>('[data-jev-swot-root="highlight"]')];
  expect(markers).toHaveLength(1); expect(markers[0].style.top).toBe("280px"); expect(markers[0].style.height).toBe("20px");
  markers.forEach(node => node.remove()); overlay.dismiss();
});


it("allows manual entry when oversized automatic details are unavailable", () => {
  const retry = vi.fn(), overlay = new ResultOverlay(retry, vi.fn(), vi.fn(), vi.fn());
  overlay.show({ ok: true, directAnswer: { answerOptionIds: [], answerLabels: ["B"], explanation: "参考", knowledgePoints: [], uncertainty: "", model: "test" }, detailsUnavailableReason: "截图超过缓存容量" });
  toggleDetails(overlay);
  shadow(overlay).querySelector<HTMLElement>('[data-action="edit"]')!.click();
  shadow(overlay).querySelector<HTMLTextAreaElement>("#stem")!.value = "手工输入的问题";
  shadow(overlay).querySelector<HTMLTextAreaElement>("#options")!.value = "A. 甲\nB. 乙";
  shadow(overlay).querySelector<HTMLSelectElement>("#type")!.value = "single";
  shadow(overlay).querySelector<HTMLElement>('[data-action="retry"]')!.click();
  expect(retry).toHaveBeenCalledWith(expect.objectContaining({ source: "user-edited", stem: "手工输入的问题", options: [{ id: "option_1", label: "A", text: "甲" }, { id: "option_2", label: "B", text: "乙" }], warnings: [] }));
  overlay.dismiss();
});

it("keeps an absent question absent while editing and submits an explicit new question", () => {
  const retry = vi.fn(), overlay = new ResultOverlay(retry, vi.fn(), vi.fn(), vi.fn());
  overlay.show({ ok: false, code: "SNAPSHOT_RELEASED", message: "截图已释放", recoverable: true });
  toggleDetails(overlay);
  expect((overlay as unknown as { question?: ExtractedQuestion }).question).toBeUndefined();
  shadow(overlay).querySelector<HTMLTextAreaElement>("#stem")!.value = "选择偶数";
  shadow(overlay).querySelector<HTMLTextAreaElement>("#options")!.value = "A. 3\nB. 4";
  shadow(overlay).querySelector<HTMLElement>('[data-action="retry"]')!.click();
  expect(retry).toHaveBeenCalledWith(expect.objectContaining({ source: "user-edited", stem: "选择偶数", options: expect.arrayContaining([expect.objectContaining({label:"B",text:"4"})]) }));
  overlay.dismiss();
});

it.each([
  [["A", "B", "D"], "ABD"],
  [["1", "4"], "1、4"],
  [["1", "13"], "1、13"],
  [["27", "28", "29"], "27、28、29"],
  [["A", "27"], "A、27"]
] as const)("keeps answer boundaries and spoken pauses for %j", (labels, displayed) => {
  const probability: ProbabilityResult = { mode: "independent-selection", model: "test", options: labels.map((label, i) => ({ id: String(i), label, probability: 0.9 - i * 0.01 })) };
  expect(summarizeAnswer(probability).label).toBe(displayed);
  for (const mode of ["probability", "direct", "unverified"] as const) {
    const overlay = new ResultOverlay(vi.fn(), vi.fn(), vi.fn(), vi.fn());
    overlay.show(mode === "probability" ? {ok:true, question, probability} : {ok:true, directAnswer: {
      answerOptionIds: [], answerLabels: [...labels], explanation: "解析", knowledgePoints: [], uncertainty: "低", model: "test",
      ...(mode === "unverified" ? {consistency:"unverified" as const} : {})
    }});
    const compact = shadow(overlay).querySelector(".answer-compact")!;
    expect(compact.querySelector("strong")?.textContent).toBe(displayed);
    expect(compact.getAttribute("aria-label")).toContain(labels.join("、"));
    toggleDetails(overlay);
    if (mode !== "probability") expect(shadow(overlay).textContent).toContain(displayed);
    overlay.dismiss();
  }
});
