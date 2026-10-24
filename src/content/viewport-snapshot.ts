import type { DOMRectLike, ExtractedQuestion, VisionImage, WorkerRequest, WorkerResponse } from "../shared/types";

export class SnapshotCaptureError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export interface ViewportSnapshot { imageDataUrl: string; tiles?: VisionImage[]; rect: DOMRectLike; pageRect?: DOMRectLike; pageClipRect?: DOMRectLike; devicePixelRatio: number }

export function waitForPaint(): Promise<void> {
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(timeout); resolve(); } };
    const timeout = setTimeout(finish, 250);
    requestAnimationFrame(() => requestAnimationFrame(finish));
  });
}

export function viewportQuestion(): ExtractedQuestion {
  return {
    source: "dom", questionType: "unknown", stem: "", options: [],
    sourceRect: { x: 0, y: 0, width: innerWidth, height: innerHeight },
    recognitionConfidence: 0, warnings: ["INCOMPLETE_OPTIONS"]
  };
}

/** Capture the browser's displayed pixels, without reading or changing page nodes. */
export async function captureViewportSnapshot(
  send: (request: WorkerRequest) => Promise<WorkerResponse>,
  suspend: () => () => void
): Promise<ViewportSnapshot> {
  const resume = suspend();
  try {
    await waitForPaint();
    const rect = { x: 0, y: 0, width: innerWidth, height: innerHeight };
    const viewport = { x: scrollX, y: scrollY, dpr: devicePixelRatio };
    const response = await send({ type: "CAPTURE_VISIBLE_TAB" });
    if (!response.ok) throw new SnapshotCaptureError(response.code, response.message);
    if (!response.imageDataUrl) throw new Error("浏览器没有返回当前画面的截图，请重试。");
    if (innerWidth !== rect.width || innerHeight !== rect.height || scrollX !== viewport.x || scrollY !== viewport.y || devicePixelRatio !== viewport.dpr) {
      throw new Error("截图期间页面视口发生变化，请在当前画面稳定后重新识别。");
    }
    return { imageDataUrl: response.imageDataUrl, rect, devicePixelRatio: viewport.dpr };
  } finally { resume(); }
}

/** Resolve the actual painted node through open shadow hosts. */
export function deepElementFromPoint(x: number, y: number): Element | null {
  let hit = document.elementFromPoint?.(x, y) ?? null;
  while (hit?.shadowRoot?.elementFromPoint) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}
