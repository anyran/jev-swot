import { PaddleOcr } from "./ocr";
import { composeQuestionImage, cropImage, stitchScrollImages } from "./images";
import type { WorkerRequest } from "../shared/types";

const engine = new PaddleOcr();
const ocrControllers = new Map<string, AbortController>();
let ocrQueue = Promise.resolve();
chrome.runtime.onMessage.addListener((request: WorkerRequest, _sender, sendResponse) => {
  if (request.type === "CANCEL_OCR") {
    ocrControllers.get(request.requestId)?.abort();
    sendResponse({ ok: true });
    return false;
  }
  if (request.type === "CROP_IMAGE") {
    void cropImage(request.imageDataUrl, request.rect, request.devicePixelRatio).then(sendResponse).catch((error: unknown) => sendResponse({ ok: false, message: error instanceof Error ? error.message : "截图裁切失败" }));
    return true;
  }
  if (request.type === "COMPOSE_QUESTION_IMAGE") {
    void composeQuestionImage(request.parts).then(sendResponse).catch((error: unknown) => sendResponse({ ok: false, message: error instanceof Error ? error.message : "无法读取题目原图" }));
    return true;
  }
  if (request.type === "STITCH_SCROLL_IMAGES") {
    void stitchScrollImages(request.pieces, request.width, request.height, request.viewportWidth).then(sendResponse).catch((error: unknown) => sendResponse({ ok: false, message: error instanceof Error ? error.message : "滚动截图拼接失败" }));
    return true;
  }
  if (request.type !== "OCR") return false;
  const controller = request.requestId ? new AbortController() : undefined;
  if (request.requestId && controller) ocrControllers.set(request.requestId, controller);
  const run = () => request.tiles?.length
    ? engine.recognizeTiles(request.tiles, request.useWebGpu, controller?.signal)
    : engine.recognize(request.imageDataUrl, request.rect, request.devicePixelRatio, request.useWebGpu, controller?.signal);
  const queued = ocrQueue.then(run, run);
  ocrQueue = queued.then(() => undefined, () => undefined);
  void queued
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error: unknown) => sendResponse({ ok: false, code: controller?.signal.aborted ? "OCR_CANCELLED" : "OCR_FAILED", message: error instanceof Error ? error.message : "OCR 失败", recoverable: true }))
    .finally(() => { if (request.requestId && ocrControllers.get(request.requestId) === controller) ocrControllers.delete(request.requestId); });
  return true;
});
