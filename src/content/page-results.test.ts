import { describe, expect, it, vi } from "vitest";
import { PageResultsOverlay } from "./page-results";
import type { ExtractedQuestion } from "../shared/types";

const question: ExtractedQuestion = { source: "dom", questionType: "single", stem: "代码题", options: [], sourceRect: { x: 0, y: 0, width: 800, height: 400 }, recognitionConfidence: 0.4, warnings: ["INCOMPLETE_OPTIONS"] };
function root(panel: PageResultsOverlay) { return (panel as unknown as { root: ShadowRoot }).root; }

describe("failed question recovery", () => {
  it("describes the current screenshot flow in every panel state", () => {
    const panel = new PageResultsOverlay([{ ...question, stem: "" }], vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn());
    expect(root(panel).textContent).toContain("已加载");
    expect(root(panel).textContent).toContain("前台滚动");
    expect(root(panel).textContent).toContain("屏幕外题目");
    expect(root(panel).textContent).not.toMatch(/后台读取|嵌入框架中已经加载/);
    panel.start();
    expect(root(panel).textContent).toContain("图片题（需要截图识别）");
    panel.dismiss();
  });
  it("starts a text batch directly and only once without another confirmation", () => {
    const onStart = vi.fn();
    const panel = new PageResultsOverlay([question, question], onStart, vi.fn(), vi.fn(), vi.fn(), vi.fn());
    panel.start(); panel.start();
    expect(onStart).toHaveBeenCalledOnce();
    expect(root(panel).querySelector("[data-action='start']")).toBeNull();
    expect(root(panel).textContent).not.toContain("开始整页分析");
    panel.dismiss();
  });
  it.each(["header", "footer"])("closes from the %s button even if worker cleanup throws", (position) => {
    const onClose = vi.fn(() => { throw new Error("Extension context invalidated."); });
    const panel = new PageResultsOverlay([question], vi.fn(), vi.fn(), vi.fn(), vi.fn(), onClose);
    panel.finishScan();
    const host = root(panel).host;
    expect(host.isConnected).toBe(true);
    root(panel).querySelector<HTMLElement>(`${position} [data-action='close']`)!.click();
    expect(host.isConnected).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
    panel.setResult(0, { ok: false, code: "CANCELLED", message: "late response", recoverable: true });
    panel.finishScan();
    expect(host.isConnected).toBe(false);
  });
  it("cancels locally even after extension context invalidation", () => {
    const panel = new PageResultsOverlay([question], vi.fn(), vi.fn(), () => { throw new Error("Extension context invalidated."); }, vi.fn(), vi.fn());
    expect(() => panel.cancel()).not.toThrow();
    expect(panel.itemAt(0).state).toBe("failed");
    panel.dismiss();
  });
  it("keeps retries, manual selection and skipping available after image decode failures", () => {
    const retry = vi.fn(), select = vi.fn();
    const panel = new PageResultsOverlay([question, question], vi.fn(), retry, vi.fn(), vi.fn(), vi.fn(), "", select);
    panel.setResult(0, { ok: false, code: "CAPTURE_FAILED", message: "图片无法解码", recoverable: true });
    panel.setResult(1, { ok: true, directAnswer: { answerOptionIds: [], answerLabels: ["B"], explanation: "", knowledgePoints: [], uncertainty: "", model: "test" } });
    root(panel).querySelector<HTMLElement>("[data-retry='0']")!.click();
    expect(retry).toHaveBeenCalledWith(0, "retry", false);
    root(panel).querySelector<HTMLElement>("[data-select='0']")!.click();
    expect(select).toHaveBeenCalledOnce();
    root(panel).querySelector<HTMLElement>("[data-skip='0']")!.click();
    expect(panel.itemAt(0).state).toBe("skipped");
    expect(panel.itemAt(1).state).toBe("done");
    panel.prepareRetry(0);
    expect(panel.itemAt(0).state).toBe("queued");
    panel.dismiss();
  });
  it("preserves a site consent checkbox while other results update and never remembers denial", () => {
    const retry = vi.fn();
    const panel = new PageResultsOverlay([question, question], vi.fn(), retry, vi.fn(), vi.fn(), vi.fn());
    panel.setResult(0, { ok: false, code: "VISION_CONSENT_REQUIRED", message: "允许上传？", recoverable: true });
    const checkbox = root(panel).querySelector<HTMLInputElement>("[data-remember-site='0']")!;
    checkbox.checked = true; checkbox.dispatchEvent(new Event("change"));
    panel.setProgress(1, "正在识别另一道题");
    expect(root(panel).querySelector<HTMLInputElement>("[data-remember-site='0']")!.checked).toBe(true);
    root(panel).querySelector<HTMLElement>("[data-retry='0'][data-consent='allow']")!.click();
    expect(retry).toHaveBeenLastCalledWith(0, "allow", true);
    root(panel).querySelector<HTMLElement>("[data-retry='0'][data-consent='deny']")!.click();
    expect(retry).toHaveBeenLastCalledWith(0, "deny", false);
    panel.dismiss();
  });
});


it("keeps batch scroll and expanded probability rows when another row progresses", () => {
  const panel = new PageResultsOverlay([question, question], vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn());
  panel.start();
  panel.setResult(0, { ok: true, probability: { mode: "single-distribution", options: [{ id: "a", label: "A", probability: 1 }], model: "test" } });
  root(panel).querySelector<HTMLDetailsElement>("details")!.open = true;
  root(panel).querySelector<HTMLElement>("main")!.scrollTop = 280;
  panel.setProgress(1, "仍在识别");
  expect(root(panel).querySelector<HTMLDetailsElement>("details")!.open).toBe(true);
  expect(root(panel).querySelector<HTMLElement>("main")!.scrollTop).toBe(280);
  panel.dismiss();
});


it("does not offer inactive retries or upload approval after batch cancellation", () => {
  const panel = new PageResultsOverlay([question, question, question], vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn());
  panel.start();
  panel.setResult(0, { ok: false, code: "VISION_CONSENT_REQUIRED", message: "请授权", recoverable: true });
  panel.skip(2);
  panel.cancel();
  expect(root(panel).querySelector("[data-retry],[data-skip],[data-remember-site]")).toBeNull();
  expect(root(panel).textContent).toContain("重新触发整页识别");
  panel.dismiss();
});

it.each([[["A", "B", "D"], "ABD"], [["1", "13"], "1、13"], [["A", "27"], "A、27"]] as const)("formats batch answers without merging numeric labels: %j", (labels, displayed) => {
  const panel = new PageResultsOverlay([question], vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn());
  panel.start();
  panel.setResult(0, {ok:true, directAnswer: {answerOptionIds:[],answerLabels:[...labels],explanation:"",knowledgePoints:[],uncertainty:"",model:"test"}});
  expect(root(panel).querySelector(".answer")?.textContent).toContain(displayed);
  panel.setResult(0, {ok:true, probability: {mode:"independent-selection",model:"test",options:labels.map((label,i)=>({id:String(i),label,probability:0.9-i*0.01}))}});
  expect(root(panel).querySelector(".answer")?.textContent).toContain(displayed);
  panel.dismiss();
});
