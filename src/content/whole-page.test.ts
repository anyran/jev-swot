import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentPageQuestion, currentPageQuestions } from "./whole-page";

beforeEach(() => {
  document.body.innerHTML = '<section class="question"><h2>哪个数字是偶数？</h2><label><input type="radio">A. 3</label><label><input type="radio">B. 4</label></section>';
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function(this: Element) {
    return { x: 20, y: 20, width: 500, height: this.tagName === "SECTION" ? 240 : 30, right: 520, bottom: this.tagName === "SECTION" ? 260 : 50 } as DOMRect;
  });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: vi.fn(() => document.querySelector("section")) });
});
afterEach(() => { vi.restoreAllMocks(); delete (document as Partial<Document>).elementFromPoint; document.body.innerHTML = ""; });

describe("whole page DOM first", () => {
  it("extracts complete text, labels and type without a screenshot or DOM changes", () => {
    const before = document.body.innerHTML;
    const question = currentPageQuestion();
    expect(question).toMatchObject({ stem: "哪个数字是偶数？", questionType: "single", warnings: [], options: [{ label: "A", text: "3" }, { label: "B", text: "4" }] });
    expect(question.coordinateSpace).toBeUndefined();
    expect(document.body.innerHTML).toBe(before);
  });
  it("keeps complete DOM text when custom labels do not declare the question type", () => {
    document.querySelectorAll("input").forEach(input => input.remove());
    expect(currentPageQuestion()).toMatchObject({ stem: "哪个数字是偶数？", questionType: "unknown", options: [{ text: "3" }, { text: "4" }], warnings: [] });
  });
  it.each(["missing option", "empty option text", "duplicate options", "image option", "formula", "CSS image"])("falls back to the current viewport for %s", (scenario) => {
    const labels = document.querySelectorAll("label");
    if (scenario === "missing option") labels[1].remove();
    if (scenario === "empty option text") labels[1].innerHTML = '<input type="radio">B.';
    if (scenario === "duplicate options") labels[1].innerHTML = '<input type="radio">B. 3';
    if (scenario === "image option") labels[1].innerHTML = '<input type="radio">B.<img alt="4">';
    if (scenario === "formula") document.querySelector("h2")!.innerHTML = '求 x<sup>2</sup> 的值？';
    if (scenario === "CSS image") labels[1].setAttribute("style", "background-image:url(code.png)");
    expect(currentPageQuestion()).toMatchObject({ stem: "", options: [], sourceRect: { x: 0, y: 0, width: innerWidth, height: innerHeight }, warnings: ["INCOMPLETE_OPTIONS"] });
  });
  it("keeps multiple complete text questions separate", () => {
    document.body.insertAdjacentHTML("beforeend", '<section class="question"><h2>下一个偶数？</h2><label><input type="radio">A. 5</label><label><input type="radio">B. 6</label></section>');
    const [first, second] = document.querySelectorAll("section");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(first).mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(second) });
    const questions = currentPageQuestions();
    expect(questions.map(question => question.stem)).toEqual(["哪个数字是偶数？", "下一个偶数？"]);
    expect(questions.map(question => question.options.map(option => option.text))).toEqual([["3", "4"], ["5", "6"]]);
  });
  it("does not use the underlying text question when a picture viewer covers it", () => {
    document.body.insertAdjacentHTML("beforeend", '<div id="viewer"><img></div>');
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => document.getElementById("viewer") });
    expect(currentPageQuestion().stem).toBe("");
  });
  it("uses screenshots for unsupported question markup instead of returning zero questions", () => {
    document.body.innerHTML = '<div id="viewer"><img></div>';
    expect(currentPageQuestion().sourceRect).toMatchObject({ width: innerWidth, height: innerHeight });
    expect(currentPageQuestion().warnings).toContain("INCOMPLETE_OPTIONS");
  });
});
