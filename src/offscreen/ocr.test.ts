import { describe, expect, it, vi } from "vitest";
import * as ort from "onnxruntime-web/webgpu";
import { recognitionBatches, recognitionSize, decodeCtc, detectFormulaLayout, mapBoxToSource, mergeOcrTiles, PaddleOcr, projectQuadPoint, sortTextBoxes, unrotateBox, type OcrResult } from "./ocr";

describe("long screenshot OCR", () => {
  it("preserves long code line proportions beyond 640 pixels", () => {
    expect(recognitionSize(1200, 24)).toEqual({ width: 2400, height: 48 });
    const extreme = recognitionSize(8000, 24);
    expect(extreme.width).toBe(4096);
    expect(extreme.height).toBeCloseTo(24 * 4096 / 8000, 0);
  });
  it("separates long and short OCR rows and bounds the padded input tensor", () => {
    const boxes = [120, 4096, 160, 150, 140, 130, 170, 180].map((width, id) => ({ id, width, height: 48 }));
    const batches = recognitionBatches(boxes);
    expect(batches.map(batch => batch.length).sort((a,b) => a-b)).toEqual([1, 7]);
    expect(batches.flat().map(box => box.id).sort((a,b) => a-b)).toEqual(boxes.map(box => box.id));
    const paddedColumns = batches.reduce((sum, batch) => sum + batch.length * Math.max(...batch.map(box => box.width)), 0);
    expect(paddedColumns).toBeLessThan(8 * 4096 / 3);
    const wide = recognitionBatches(Array.from({ length: 9 }, () => ({ width: 4096, height: 48 })));
    expect(wide.every(batch => batch.length <= 2)).toBe(true);
  });
  it("reads native image tiles rather than the overview and merges their global coordinates", async () => {
    const engine = new PaddleOcr();
    const recognize = vi.spyOn(engine, "recognize").mockImplementation(async (url) => ({ text: "", confidence: .9, backend: "wasm", warnings: [], boxes: [{ x: 10, y: 20, width: 100, height: 20, confidence: .9, text: url.endsWith("first") ? "A. code" : "D. final code" }] }));
    const result = await engine.recognizeTiles([
      { imageDataUrl: "data:image/png;base64,first", rect: { x: 0, y: 0, width: 1000, height: 1600 } },
      { imageDataUrl: "data:image/png;base64,last", rect: { x: 0, y: 34400, width: 1000, height: 1600 } }
    ]);
    expect(result.boxes.map(box => [box.text, box.y])).toEqual([["A. code", 20], ["D. final code", 34420]]);
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(recognize.mock.calls[1][1]).toEqual({ x: 0, y: 0, width: 1000, height: 1600 });
    recognize.mockRestore();
  });
  it("stops a tiled OCR job between images without returning partial text", async () => {
    const engine = new PaddleOcr(), controller = new AbortController();
    const recognize = vi.spyOn(engine, "recognize").mockImplementation(async () => {
      controller.abort();
      return { text: "partial", boxes: [], confidence: .9, backend: "wasm", warnings: [] };
    });
    await expect(engine.recognizeTiles([0, 1440].map(y => ({ imageDataUrl: "data:image/png;base64,tile", rect: { x: 0, y, width: 1000, height: 1600 } })), false, controller.signal)).rejects.toThrow("已取消");
    expect(recognize).toHaveBeenCalledOnce();
    recognize.mockRestore();
  });
  it("merges overlapping tiles without duplicating lines or removing repeated code on different rows", () => {
    const result = (boxes: OcrResult["boxes"]): OcrResult => ({ text: "", boxes, confidence: 0.9, warnings: [], backend: "wasm" });
    const box = (text: string, y: number, confidence = 0.9) => ({ text, x: 20, y, width: 150, height: 20, confidence });
    const merged = mergeOcrTiles([
      { rect: { x: 0, y: 0, width: 800, height: 1200 }, result: result([box("题干", 20), box("A. print(1)", 1100), box("print(1)", 1140)]) },
      { rect: { x: 0, y: 1040, width: 800, height: 1200 }, result: result([box("A. print(1)", 60, 0.95), box("print(1)", 100), box("B. print(2)", 600)]) }
    ]);
    expect(merged.boxes.map(({ text, y }) => [text, y])).toEqual([["题干", 20], ["A. print(1)", 1100], ["print(1)", 1140], ["B. print(2)", 1640]]);
    expect(merged.boxes[1].confidence).toBe(0.95);
    expect(merged.text.match(/A\. print\(1\)/g)).toHaveLength(1);
  });
});

describe("OCR perspective mapping", () => {
  it("maps destination corners onto a skewed source quadrilateral", () => {
    const quad = [{ x: 10, y: 20 }, { x: 110, y: 10 }, { x: 100, y: 80 }, { x: 20, y: 90 }] as const;
    [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], index) => {
      const point = projectQuadPoint([...quad], u, v);
      expect(point.x).toBeCloseTo(quad[index].x);
      expect(point.y).toBeCloseTo(quad[index].y);
    });
  });

  it("interpolates the center of an affine rectangle", () => {
    const center = projectQuadPoint([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 40 }, { x: 0, y: 40 }], 0.5, 0.5);
    expect(center.x).toBeCloseTo(50);
    expect(center.y).toBeCloseTo(20);
  });
});

describe("OCR CTC decoding", () => {
  it("collapses repeated symbols and reports low-confidence characters", () => {
    const tensor = new ort.Tensor("float32", new Float32Array([
      .01, .9, .09,
      .01, .8, .19,
      .8, .1, .1,
      .1, .2, .4
    ]), [1, 4, 3]);
    const decoded = decodeCtc(tensor, ["blank", "A", "B"]);
    expect(decoded.text).toBe("AB");
    expect(decoded.lowConfidenceRatio).toBe(0.5);
  });
});

describe("OCR rotation coordinates", () => {
  it("maps clockwise rotated boxes back to the original crop", () => {
    const box = unrotateBox({ x: 20, y: 10, width: 30, height: 40, confidence: 1, text: "x" }, 100, 200, 90);
    expect(box.x).toBe(10);
    expect(box.y).toBe(150);
    expect(box.width).toBe(40);
    expect(box.height).toBe(30);
  });

  it("maps boxes back after small-crop enlargement", () => {
    const box = mapBoxToSource({ x: 20, y: 10, width: 30, height: 40, confidence: 1, text: "x", quad: [{ x: 20, y: 10 }, { x: 50, y: 10 }, { x: 50, y: 50 }, { x: 20, y: 50 }] }, 2);
    expect(box).toMatchObject({ x: 10, y: 5, width: 15, height: 20 });
    expect(box.quad?.[2]).toEqual({ x: 25, y: 25 });
  });
});

describe("OCR visual warning heuristics", () => {
  it("flags a thin fraction-like line and small superscript boxes", () => {
    expect(detectFormulaLayout([
      { x: 0, y: 0, width: 60, height: 20 },
      { x: 0, y: 24, width: 70, height: 2 },
      { x: 4, y: 32, width: 8, height: 8 },
      { x: 30, y: 32, width: 8, height: 8 }
    ])).toBe(true);
  });
  it("does not flag ordinary same-size text rows", () => {
    expect(detectFormulaLayout([
      { x: 0, y: 0, width: 120, height: 20 },
      { x: 0, y: 28, width: 110, height: 20 },
      { x: 0, y: 56, width: 100, height: 20 }
    ])).toBe(false);
  });
});

describe("OCR reading order", () => {
  it("groups overlapping text boxes into rows before sorting left to right", () => {
    const ordered = sortTextBoxes([
      { x: 80, y: 42, width: 30, height: 14, text: "B" },
      { x: 10, y: 8, width: 40, height: 14, text: "题干" },
      { x: 10, y: 40, width: 30, height: 16, text: "A" },
      { x: 80, y: 9, width: 30, height: 12, text: "内容" }
    ]);
    expect(ordered.map((box) => box.text)).toEqual(["题干", "内容", "A", "B"]);
  });
});

describe("OCR cancellation", () => {
  it("stops before loading models when the request is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(new PaddleOcr().recognize("data:image/png;base64,AA==", { x: 0, y: 0, width: 1, height: 1 }, 1, false, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});
