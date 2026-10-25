import type { CaptureLayout } from "./capture-layout";
import { captureQuestionPixels } from "./question-capture";
import type { DOMRectLike, ScrollCapturePiece, WorkerRequest, WorkerResponse } from "../shared/types";
import { captureViewportSnapshot, waitForPaint as paint, type ViewportSnapshot } from "./viewport-snapshot";

type Send = (request: WorkerRequest) => Promise<WorkerResponse>;
type ScrollTarget = { element?: HTMLElement; rect: DOMRectLike; height: number; top: () => number; move: (top: number) => void };
let captureQueue = Promise.resolve();

function parentOf(element: Element): Element | null {
  const root = element.getRootNode();
  return element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
}

function captureTarget(): ScrollTarget | undefined {
  const viewport = { x: 0, y: 0, width: innerWidth, height: innerHeight };
  let hit = document.elementFromPoint?.(innerWidth / 2, innerHeight / 2) ?? document.body;
  while (hit.shadowRoot?.elementFromPoint) {
    const inner = hit.shadowRoot.elementFromPoint(innerWidth / 2, innerHeight / 2);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  let foregroundPanel = false;
  for (let node: Element | null = hit; node && node !== document.body && node !== document.documentElement; node = parentOf(node)) {
    if (!(node instanceof HTMLElement) || node.closest("[data-jev-swot-root]")) continue;
    const style = getComputedStyle(node), bounds = node.getBoundingClientRect();
    if ((style.position === "fixed" || node.matches("[role=dialog],[aria-modal=true],dialog[open]")) && bounds.width * bounds.height >= innerWidth * innerHeight * 0.25) foregroundPanel = true;
    const rect = { x: bounds.x + node.clientLeft, y: bounds.y + node.clientTop, width: node.clientWidth, height: node.clientHeight };
    if (!/auto|scroll|overlay|hidden/.test(style.overflowY) || node.scrollHeight <= node.clientHeight + 1 || rect.width < 200 || rect.height < 120) continue;
    if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > innerWidth + 1 || rect.y + rect.height > innerHeight + 1) continue;
    return { element: node, rect, height: node.scrollHeight, top: () => node.scrollTop, move: top => node.scrollTo({ top, left: node.scrollLeft, behavior: "instant" }) };
  }
  // A foreground viewer already contains the displayed question. Do not scroll
  // the unrelated document behind it when the viewer itself cannot scroll.
  if (foregroundPanel) return undefined;
  const root = document.scrollingElement as HTMLElement | null;
  const height = Math.max(root?.scrollHeight ?? 0, document.body.scrollHeight, document.documentElement.scrollHeight, innerHeight);
  if (height <= innerHeight + 1) return undefined;
  return { rect: viewport, height, top: () => scrollY, move: top => window.scrollTo({ top, left: scrollX, behavior: "instant" }) };
}

/** Exclude repeated fixed/sticky headers from subsequent screenshots. */
function edgeInsets(target: ScrollTarget) {
  let top = 0, bottom = 0;
  const nodes = target.element ? [target.element, ...target.element.querySelectorAll("*")] : [...document.querySelectorAll("*")];
  for (const node of nodes) {
    if (node.closest("[data-jev-swot-root]")) continue;
    const style = getComputedStyle(node);
    if (style.position !== "fixed" && style.position !== "sticky") continue;
    const rect = node.getBoundingClientRect(), area = target.rect;
    if (rect.width < area.width * 0.5 || rect.height <= 0 || rect.height > area.height * 0.3 || style.visibility === "hidden" || style.display === "none") continue;
    if (rect.y <= area.y + 1 && rect.y + rect.height > area.y) top = Math.max(top, Math.ceil(rect.y + rect.height - area.y));
    if (rect.y + rect.height >= area.y + area.height - 1 && rect.y < area.y + area.height) bottom = Math.max(bottom, Math.ceil(area.y + area.height - rect.y));
  }
  return { top, bottom };
}

/** Scroll the current tab in the foreground and always restore its reading position. */
export async function captureScrollingPage(send: Send, suspend: () => () => void, signal?: AbortSignal, questionElement?: Element, layout?: CaptureLayout): Promise<ViewportSnapshot> {
  const previous = captureQueue;
  let release!: () => void;
  captureQueue = new Promise<void>(resolve => { release = resolve; });
  await previous;
  const original = { x: scrollX, y: scrollY };
  let target: ScrollTarget | undefined, originalInnerTop = 0;
  let cancelled = false;
  const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { cancelled = true; event.preventDefault(); } };
  const check = () => {
    if (signal?.aborted || cancelled) throw new Error("已取消滚动截图。");
    if (document.visibilityState === "hidden") throw new Error("标签页已切换，已停止截图并恢复位置；请回到题目页重试。");
  };
  document.addEventListener("keydown", onKey, true);
  try {
    check();
    // Check native capture permission before moving the page at all.
    const initial = await captureViewportSnapshot(send, suspend);
    check();
    if (questionElement) return await captureQuestionPixels(questionElement, send, suspend, check, layout);
    target = captureTarget();
    if (!target) return initial;
    originalInnerTop = target.top();
    const { width, height: viewportHeight } = initial.rect;
    const area = target.rect;
    target.move(0); await paint(); await new Promise(resolve => setTimeout(resolve, 150)); check();
    if (target.top() > 1) throw new Error("页面未能滚动到内容顶部，请关闭滚动限制后重试。");
    const insets = edgeInsets(target);
    const stride = Math.floor(area.height - insets.top - insets.bottom - 96);
    if (stride < 60) throw new Error("题目滚动区域过小，请展开题目后重试。");
    const first = originalInnerTop === 0 ? initial : await captureViewportSnapshot(send, suspend);
    const pieces: ScrollCapturePiece[] = [];
    let covered = area.height - insets.bottom;
    pieces.push({ imageDataUrl: first.imageDataUrl, sourceRect: target.element ? initial.rect : { ...area, height: covered }, targetRect: target.element ? initial.rect : { x: 0, y: 0, width: area.width, height: covered } });
    const firstCovered = covered;
    let position = 0;
    while (covered < target.height - 1) {
      check();
      if (pieces.length >= 100) throw new Error("页面超过滚动截图段数上限，请分段识别。");
      const next = Math.min(position + stride, target.height - area.height);
      if (next <= position + 0.5) throw new Error("页面底部无法完整展示，请展开题目或框选识别。");
      target.move(next); await paint(); await new Promise(resolve => setTimeout(resolve, 150)); check();
      const actual = target.top();
      if (actual <= position + 0.5 || actual + insets.top > covered + 1) throw new Error("页面滚动受到限制，未截取不完整题目；请展开后重试。");
      if (target.element && target.element.scrollHeight !== target.height) throw new Error("滚动时题目高度发生变化，请等待页面加载完成后重试。");
      if (!target.element && Math.max(document.scrollingElement?.scrollHeight ?? 0, document.body.scrollHeight, innerHeight) !== target.height) throw new Error("滚动时页面高度发生变化，请等待页面加载完成后重试。");
      const shot = await captureViewportSnapshot(send, suspend); check();
      if (Math.abs(target.top() - actual) > 1) throw new Error("截图期间题目位置发生变化，请重试。");
      const last = actual + area.height >= target.height - 1;
      const end = Math.min(target.height, actual + area.height - (last ? 0 : insets.bottom));
      const start = covered;
      const sourceRect = { x: area.x, y: area.y + start - actual, width: area.width, height: end - start };
      const targetRect = { x: target.element ? area.x : 0, y: target.element ? viewportHeight + start - firstCovered : start, width: area.width, height: end - start };
      pieces.push({ imageDataUrl: shot.imageDataUrl, sourceRect, targetRect });
      position = actual; covered = end;
    }
    check();
    const response = await send({ type: "STITCH_SCROLL_CAPTURE", pieces, width, height: target.element ? viewportHeight + target.height - firstCovered : target.height, viewportWidth: width });
    check();
    if (!response.ok) throw new Error(response.message);
    if (!response.imageDataUrl || !response.width || !response.height) throw new Error("滚动截图拼接没有返回完整图像。");
    return { imageDataUrl: response.imageDataUrl, tiles: response.tiles, rect: { x: 0, y: 0, width: response.width, height: response.height }, devicePixelRatio: 1 };
  } finally {
    try {
      if (target?.element) target.move(originalInnerTop);
      if (scrollX !== original.x || scrollY !== original.y) window.scrollTo({ top: original.y, left: original.x, behavior: "instant" });
      await paint();
    } finally { document.removeEventListener("keydown", onKey, true); release(); }
  }
}
