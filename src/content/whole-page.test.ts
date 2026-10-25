import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { questionCaptureElement, scanPageQuestions } from "./whole-page";

const currentPageQuestion = async () => (await scanPageQuestions())[0];

beforeEach(() => {
  document.body.innerHTML = '<section class="question"><h2>哪个数字是偶数？</h2><label><input type="radio">A. 3</label><label><input type="radio">B. 4</label></section>';
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function(this: Element) {
    const height = this.tagName === "SECTION" ? 240 : parseFloat((this as HTMLElement).style.height) || 30;
    return { x: 20, y: 20, width: 500, height, right: 520, bottom: 20 + height } as DOMRect;
  });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: vi.fn(() => document.querySelector("section")) });
});
afterEach(() => { vi.restoreAllMocks(); delete (document as Partial<Document>).elementFromPoint; document.body.innerHTML = ""; });

describe("whole page DOM first", () => {
  it("extracts complete text, labels and type without a screenshot or DOM changes", async () => {
    const before = document.body.innerHTML;
    const question = (await currentPageQuestion());
    expect(question).toMatchObject({ stem: "哪个数字是偶数？", questionType: "single", warnings: [], options: [{ label: "A", text: "3" }, { label: "B", text: "4" }] });
    expect(question.coordinateSpace).toBe("document");
    expect(document.body.innerHTML).toBe(before);
  });
  it("keeps complete DOM text when custom labels do not declare the question type", async () => {
    document.querySelectorAll("input").forEach(input => input.remove());
    expect((await currentPageQuestion())).toMatchObject({ stem: "哪个数字是偶数？", questionType: "unknown", options: [{ text: "3" }, { text: "4" }], warnings: [] });
  });
  it.each(["missing option", "empty option text", "image option", "formula", "CSS image"])("falls back to the current viewport for %s", async (scenario) => {
    const labels = document.querySelectorAll("label");
    if (scenario === "missing option") labels[1].remove();
    if (scenario === "empty option text") labels[1].innerHTML = '<input type="radio">B.';
    if (scenario === "image option") labels[1].innerHTML = '<input type="radio">B.<img alt="4">';
    if (scenario === "formula") document.querySelector("h2")!.innerHTML = '求 x<sup>2</sup> 的值？';
    if (scenario === "CSS image") labels[1].setAttribute("style", "background-image:url(code.png);height:100px");
    expect((await currentPageQuestion())).toMatchObject({ stem: "", options: [], sourceRect: { x: 0, y: 0, width: innerWidth, height: innerHeight }, warnings: ["INCOMPLETE_OPTIONS"] });
  });
  it("keeps multiple complete text questions separate", async () => {
    document.body.insertAdjacentHTML("beforeend", '<section class="question"><h2>下一个偶数？</h2><label><input type="radio">A. 5</label><label><input type="radio">B. 6</label></section>');
    const [first, second] = document.querySelectorAll("section");
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function(this: Element) {
      const y = this === second ? 300 : 20, height = this.tagName === "SECTION" ? 240 : 30;
      return { x: 20, y, width: 500, height, right: 520, bottom: y + height } as DOMRect;
    });
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: (_x: number, y: number) => y < 300 ? first : second });
    const questions = (await scanPageQuestions());
    expect(questions.map(question => question.stem)).toEqual(["哪个数字是偶数？", "下一个偶数？"]);
    expect(questions.map(question => question.options.map(option => option.text))).toEqual([["3", "4"], ["5", "6"]]);
  });
  it("does not use the underlying text question when a picture viewer covers it", async () => {
    document.body.insertAdjacentHTML("beforeend", '<div id="viewer"><img></div>');
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => document.getElementById("viewer") });
    expect((await currentPageQuestion()).stem).toBe("");
  });
  it("uses screenshots for unsupported question markup instead of returning zero questions", async () => {
    document.body.innerHTML = '<div id="viewer"><img></div>';
    expect((await currentPageQuestion()).sourceRect).toMatchObject({ width: innerWidth, height: innerHeight });
    expect((await currentPageQuestion()).warnings).toContain("INCOMPLETE_OPTIONS");
  });
});


it("keeps three text questions, one image question, and an offscreen text question separate", async () => {
  document.body.innerHTML = Array.from({ length: 5 }, (_, i) => `<section class="question"><h2>第 ${i + 1} 题</h2><label><input type="radio">A. 甲</label><label><input type="radio">B. ${i === 3 ? '<img alt="代码选项">' : '乙'}</label></section>`).join("");
  const sections = [...document.querySelectorAll("section")];
  vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function(this: Element) {
    const i = sections.indexOf(this.closest("section")!);
    const y = Math.max(0, i) * 250 + 10;
    return { x: 20, y, width: 500, height: this.tagName === "SECTION" ? 200 : 30, right: 520, bottom: y + (this.tagName === "SECTION" ? 200 : 30) } as DOMRect;
  });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: (_x: number, y: number) => sections[Math.floor(y / 250)] });
  const questions = await scanPageQuestions();
  expect(questions).toHaveLength(5);
  expect(questions.map(question => question.stem)).toEqual(["第 1 题", "第 2 题", "第 3 题", "第 4 题", "第 5 题"]);
  expect(questions.map(question => !!questionCaptureElement(question))).toEqual([false, false, false, true, false]);
  expect(questions[4].sourceRect.y).toBeGreaterThan(innerHeight);
});
it("does not return a screenshot fallback after cancellation", async () => {
  const controller = new AbortController(); controller.abort();
  await expect(scanPageQuestions(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});


it("keeps an explicit CSS image question in a mixed batch even without text or options", async () => {
  document.body.insertAdjacentHTML("beforeend", '<section class="question" style="background-image:url(code.png);height:100px"></section>');
  const [first, second] = [...document.querySelectorAll("section")];
  vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function(this: Element) {
    const y = this === second ? 300 : 20, height = this.tagName === "SECTION" ? 240 : 30;
    return { x: 20, y, width: 500, height, right: 520, bottom: y + height } as DOMRect;
  });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: (_x: number, y: number) => y < 300 ? first : second });
  const questions = (await scanPageQuestions());
  expect(questions).toHaveLength(2);
  expect(questions[0].warnings).toEqual([]);
  expect(questionCaptureElement(questions[1])).toBe(second);
});


it("scopes a loaded-document scan to the foreground modal", async () => {
  document.body.insertAdjacentHTML("beforeend", '<dialog open><section class="question"><h2>前景题目</h2><label><input type="radio">A. 是</label><label><input type="radio">B. 否</label></section></dialog>');
  const foreground = document.querySelector("dialog section")!;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => foreground });
  expect((await scanPageQuestions()).map(question => question.stem)).toEqual(["前景题目"]);
});


it("keeps a complete question with CSS radio styling and excluded decorations on the DOM path", async () => {
  document.querySelectorAll("label").forEach(label => { label.style.backgroundImage = "url(radio.svg)"; label.style.backgroundSize = "16px 16px"; label.style.height = "100px"; });
  document.querySelector("section")!.insertAdjacentHTML("beforeend", '<div data-ad style="background-image:url(ad.png);height:100px"></div><iframe style="display:none"></iframe>');
  const [question] = await scanPageQuestions();
  expect(question.warnings).toEqual([]); expect(question.options.map(option => option.text)).toEqual(["3", "4"]);
  expect(questionCaptureElement(question)).toBeUndefined();
});
