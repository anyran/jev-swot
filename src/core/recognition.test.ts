import { describe, expect, it } from "vitest";
import { hasOcrBoundaryEvidence, hasStructuredQuestionFields, normalizeParsed } from "./recognition";
import type { ExtractedQuestion } from "../shared/types";

const base: ExtractedQuestion = {
  source: "local-ocr",
  questionType: "single",
  stem: "图中哪条线最长？",
  options: [
    { id: "option_1", label: "A", text: "甲" },
    { id: "option_2", label: "B", text: "乙" }
  ],
  context: "DOM alt：图中有三条带标注的线段",
  sourceRect: { x: 0, y: 0, width: 320, height: 180 },
  recognitionConfidence: 0.8,
  warnings: []
};

describe("recognition normalization", () => {
  it("assigns letters to unnumbered OCR options using source order and source text", () => {
    const boxes = ["选择正确的代码", "print(a, b)", "print(b, a)"].map((text, index) => ({ x: 0, y: index * 24, width: 180, height: 10, text, confidence: .95 }));
    const parsed = normalizeParsed({
      questionType: "single", stem: "选择正确的代码", options: [{ label: "print(a, b)", text: "changed" }, { label: "print(b, a)", text: "changed again" }],
      stemLineIds: ["line_1"], optionLineIds: ["line_2", "line_3"], ignoredLineIds: []
    }, { ...base, options: [] }, "local-ocr", .95, boxes);
    expect(parsed.options.map(({ label, text }) => [label, text])).toEqual([["A", "print(a, b)"], ["B", "print(b, a)"]]);
    expect(parsed.warnings).not.toContain("STRUCTURE_REVIEW_REQUIRED");
  });
  it("keeps DOM context when a structure model returns an empty context", () => {
    const normalized = normalizeParsed({
      questionType: "single",
      stem: base.stem,
      options: base.options,
      context: "",
      visualDependency: false,
      visualDependencyReason: "",
      ignoredText: ""
    }, base, "local-ocr", 0.9);
    expect(normalized.context).toBe(base.context);
  });

  it("requires the exclusion ledger before treating model JSON as structured", () => {
    expect(hasStructuredQuestionFields({
      questionType: "single",
      stem: "题干",
      options: [],
      context: "",
      visualDependency: false,
      visualDependencyReason: ""
    })).toBe(false);
    expect(hasStructuredQuestionFields({
      questionType: "single",
      stem: "题干",
      options: [],
      context: "",
      visualDependency: false,
      visualDependencyReason: "",
      ignoredText: ""
    })).toBe(true);
  });

  it("rebuilds local OCR boundaries from visual line evidence instead of model prose", () => {
    const boxes = [
      { x: 0, y: 0, width: 120, height: 10, text: "哪个数字是偶数？", confidence: .95 },
      { x: 0, y: 24, width: 14, height: 10, text: "A.", confidence: .9 },
      { x: 20, y: 24, width: 12, height: 10, text: "3", confidence: .9 },
      { x: 0, y: 48, width: 14, height: 10, text: "B.", confidence: .9 },
      { x: 20, y: 48, width: 12, height: 10, text: "4", confidence: .9 },
      { x: 0, y: 72, width: 140, height: 10, text: "正确答案：B", confidence: .9 }
    ];
    const parsed = normalizeParsed({
      questionType: "single",
      // Deliberately put an option in the model stem and a result annotation
      // in the model option; the line ledger must override those boundaries.
      stem: "哪个数字是偶数？ A. 3",
      options: [{ label: "A", text: "3" }, { label: "B", text: "4 正确答案：B" }],
      context: "",
      visualDependency: false,
      visualDependencyReason: "",
      ignoredText: "正确答案：B",
      stemLineIds: ["line_1"],
      optionLineIds: ["line_2", "line_3"],
      ignoredLineIds: ["line_4"]
    }, { ...base, stem: "本地初始题干", options: [], warnings: ["INCOMPLETE_OPTIONS"] }, "local-ocr", .9, boxes);
    expect(parsed.stem).toBe("哪个数字是偶数？");
    expect(parsed.options.map(({ label, text }) => [label, text])).toEqual([["A", "3"], ["B", "4"]]);
    expect(parsed.warnings).not.toContain("STRUCTURE_REVIEW_REQUIRED");
    expect(hasOcrBoundaryEvidence({
      questionType: "single", stem: parsed.stem, options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }], context: "", visualDependency: false, visualDependencyReason: "", ignoredText: "正确答案：B", stemLineIds: ["line_1"], optionLineIds: ["line_2", "line_3"], ignoredLineIds: ["line_4"]
    }, boxes)).toBe(true);
  });

  it("keeps deterministic OCR text and requires review when the line ledger is invalid", () => {
    const parsed = normalizeParsed({
      questionType: "single", stem: "模型拼接了选项", options: [{ id: "option_1", label: "A", text: "错误" }, { id: "option_2", label: "B", text: "边界" }], context: "", visualDependency: false, visualDependencyReason: "", ignoredText: ""
    }, { ...base, stem: "题干", options: [{ id: "option_1", label: "A", text: "一" }, { id: "option_2", label: "B", text: "二" }], warnings: [] }, "local-ocr", .8, [{ x: 0, y: 0, width: 20, height: 10, text: "题干", confidence: .8 }]);
    expect(parsed.stem).toBe("题干");
    expect(parsed.options.map((option) => option.text)).toEqual(["一", "二"]);
    expect(parsed.warnings).toContain("STRUCTURE_REVIEW_REQUIRED");
  });
});


it("maps multiline evidence, including the last option, into source coordinates without result rows", () => {
  const boxes = ["请选择代码", "A. first()", "second()", "B. third()", "fourth()", "正确答案：A", "解析内容"].map((text, i) => ({ x: 10, y: i * 20, width: 100, height: 12, text, confidence: .9 }));
  const result = normalizeParsed({ stem: "", options: [{ text: "wrong" }, { text: "wrong" }], stemLineIds: ["line_1"], optionLineIds: ["line_2", "line_4"], ignoredLineIds: ["line_6"] }, { ...base, sourceRect: { x: 100, y: 200, width: 400, height: 600 } }, "local-ocr", .9, boxes, { width: 200, height: 300 });
  expect(result.options.map(option => option.text)).toEqual(["first() second()", "third() fourth()"]);
  expect(result.options.map(option => option.sourceRects?.map(rect => rect.y))).toEqual([[240, 280], [320, 360]]);
  expect(result.options[0].sourceRects?.[0]).toEqual({ x: 120, y: 240, width: 200, height: 24 });
});
it("does not guess a subregion of a shared OCR box for horizontal options", () => {
  const boxes = ["选择数字", "A. 甲 B. 乙"].map((text, i) => ({ x: 0, y: i * 20, width: 200, height: 12, text, confidence: .9 }));
  const result = normalizeParsed({ options: [{ text: "甲" }, { text: "乙" }], stemLineIds: ["line_1"], optionLineIds: ["line_2", "line_2"], ignoredLineIds: [] }, base, "local-ocr", .9, boxes, { width: 320, height: 180 });
  expect(result.options.map(option => option.sourceRects)).toEqual([[], []]);
});
