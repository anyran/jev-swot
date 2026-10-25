import { CaptureLayout } from "./capture-layout";
import type { DOMRectLike, ScrollCapturePiece, WorkerRequest, WorkerResponse } from "../shared/types";
import { captureViewportSnapshot, deepElementFromPoint, waitForPaint, type ViewportSnapshot } from "./viewport-snapshot";

function parentOf(node: Element): Element | null {
  const root = node.getRootNode();
  return node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
}
function belongsTo(node: Element, question: Element): boolean {
  for (let current: Element | null = node; current; current = parentOf(current)) if (current === question) return true;
  return !!node.shadowRoot?.contains(question);
}
function intersection(a: DOMRectLike, b: DOMRectLike): DOMRectLike {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
}

/** Called inside the shared capture queue, after checking native permission.
 * Assemble only this question's pixels; refuse gaps, occlusion or changing
 * layout, and restore every scroll container even if capture is cancelled. */
export async function captureQuestionPixels(
  element: Element,
  send: (request: WorkerRequest) => Promise<WorkerResponse>,
  suspend: () => () => void,
  check: () => void,
  sharedLayout?: CaptureLayout
): Promise<ViewportSnapshot> {
  const ancestors: HTMLElement[] = [];
  for (let node: Element | null = element; node && node !== document.body && node !== document.documentElement; node = parentOf(node)) if (node instanceof HTMLElement) ancestors.push(node);
  const saved = ancestors.map(node => ({ node, x: node.scrollLeft, y: node.scrollTop }));
  const original = { x: scrollX, y: scrollY, width: innerWidth, height: innerHeight, dpr: devicePixelRatio };
  const styles = new Map(ancestors.map(node => [node, getComputedStyle(node)]));
  const self = element instanceof HTMLElement && /auto|scroll/.test(`${styles.get(element)?.overflowX} ${styles.get(element)?.overflowY}`) ? element : undefined;
  const bounds = element.getBoundingClientRect();
  const size = { width: self ? self.scrollWidth : bounds.width, height: self ? self.scrollHeight : bounds.height };
  const pageRect = { x: bounds.x + scrollX + (self ? self.clientLeft - self.scrollLeft : 0), y: bounds.y + scrollY + (self ? self.clientTop - self.scrollTop : 0), ...size };
  let pageClipRect = { ...pageRect };
  for (const node of ancestors) {
    const style = styles.get(node)!, r = node.getBoundingClientRect();
    const clipX = /auto|scroll|hidden|clip/.test(style.overflowX), clipY = /auto|scroll|hidden|clip/.test(style.overflowY);
    pageClipRect = intersection(pageClipRect, {
      x: clipX ? r.x + scrollX + node.clientLeft : pageClipRect.x, y: clipY ? r.y + scrollY + node.clientTop : pageClipRect.y,
      width: clipX ? node.clientWidth : pageClipRect.width, height: clipY ? node.clientHeight : pageClipRect.height
    });
  }
  const nodes: Element[] = [];
  const collect = (root: Element | ShadowRoot) => {
    for (const node of root.querySelectorAll("*")) { nodes.push(node); if (node.shadowRoot) collect(node.shadowRoot); }
  };
  collect(element); if (element.shadowRoot) collect(element.shadowRoot);
  const layout = sharedLayout ?? new CaptureLayout();
  const blockerList = async () => (await layout.blockers(check)).filter(node => !belongsTo(element, node));
  const resume = suspend();
  const pieces: ScrollCapturePiece[] = [];
  try {
    if (!self && element instanceof HTMLElement && (element.scrollWidth > bounds.width + 1 || element.scrollHeight > bounds.height + 1)) throw new Error("题目内容超出容器边界，请展开题目或框选完整内容后重试。");
    for (const node of nodes) {
      if (node === element || !(node instanceof HTMLElement) || !belongsTo(node, element)) continue;
      const style = getComputedStyle(node);
      if ((/auto|scroll|hidden|clip/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1) || (/auto|scroll|hidden|clip/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1)) throw new Error("题目内部有独立裁切或滚动的选项，请展开该选项后重试或框选；未发送不完整截图。");
    }
    if (!(size.width > 0 && size.height > 0)) throw new Error("题目没有可截图的尺寸，请重新扫描。");
    for (let y = 0; y < size.height - .5;) {
      const row: ScrollCapturePiece[] = [];
      let endY = size.height;
      for (let x = 0; x < size.width - .5;) {
        check();
        if (pieces.length + row.length >= 100) throw new Error("单题超过截图段数上限，请分段框选。");
        if (self) self.scrollTo({ left: x, top: y, behavior: "instant" });
        const origin = () => {
          const rect = element.getBoundingClientRect();
          return { x: rect.x + (self ? self.clientLeft - self.scrollLeft : 0), y: rect.y + (self ? self.clientTop - self.scrollTop : 0) };
        };
        for (const node of ancestors) {
          if (node === self) continue;
          const style = styles.get(node)!;
          const point = origin(), area = node.getBoundingClientRect();
          node.scrollTo({
            left: /auto|scroll/.test(style.overflowX) ? node.scrollLeft + point.x + x - area.x - node.clientLeft : node.scrollLeft,
            top: /auto|scroll/.test(style.overflowY) ? node.scrollTop + point.y + y - area.y - node.clientTop : node.scrollTop,
            behavior: "instant"
          });
        }
        let fixed = await blockerList();
        let inset = 0;
        for (const node of fixed) {
          const rect = node.getBoundingClientRect();
          if (!belongsTo(node, element) && rect.y <= 1 && rect.width >= Math.min(size.width, innerWidth) * .5 && rect.height < innerHeight * .3) inset = Math.max(inset, rect.bottom);
        }
        const point = origin();
        window.scrollTo({ left: scrollX + point.x + x, top: scrollY + point.y + y - inset - 8, behavior: "instant" });
        await waitForPaint(); await new Promise(resolve => setTimeout(resolve, 150)); check();
        const current = element.getBoundingClientRect();
        if (!element.isConnected || Math.abs((self ? self.scrollWidth : current.width) - size.width) > 1 || Math.abs((self ? self.scrollHeight : current.height) - size.height) > 1 || innerWidth !== original.width || innerHeight !== original.height || devicePixelRatio !== original.dpr) throw new Error("截图期间题目尺寸发生变化，请等待加载完成后重新扫描。");
        fixed = await blockerList();
        const start = origin();
        let area: DOMRectLike = intersection({ x: 0, y: 0, width: innerWidth, height: innerHeight }, { ...start, ...size });
        for (const node of ancestors) {
          const style = styles.get(node)!, rect = node.getBoundingClientRect();
          if (node === element && !self) continue;
          area = intersection(area, {
            x: /auto|scroll|hidden|clip/.test(style.overflowX) ? rect.x + node.clientLeft : area.x,
            y: /auto|scroll|hidden|clip/.test(style.overflowY) ? rect.y + node.clientTop : area.y,
            width: /auto|scroll|hidden|clip/.test(style.overflowX) ? node.clientWidth : area.width,
            height: /auto|scroll|hidden|clip/.test(style.overflowY) ? node.clientHeight : area.height
          });
        }
        for (const node of fixed) {
          const rect = node.getBoundingClientRect();
          if (rect.width < area.width * .5 || rect.height <= 0 || rect.height > innerHeight * .3) continue;
          if (rect.x + rect.width <= area.x || rect.x >= area.x + area.width) continue;
          if (rect.y <= area.y && rect.bottom > area.y) area = intersection(area, { x: area.x, y: rect.bottom, width: area.width, height: Math.max(0, area.y + area.height - rect.bottom) });
          if (rect.bottom >= area.y + area.height && rect.y < area.y + area.height) area.height = Math.max(0, rect.y - area.y);
        }
        for (const node of fixed) {
          if (belongsTo(node, element)) continue;
          const overlap = intersection(area, node.getBoundingClientRect());
          if (overlap.width > .5 && overlap.height > .5) throw new Error("题目区域被悬浮内容遮挡，请关闭遮挡后重试。");
        }
        const sx = start.x + x, sy = start.y + y;
        const right = Math.min(size.width, area.x + area.width - start.x), bottom = Math.min(size.height, area.y + area.height - start.y);
        if (sx < area.x - .5 || sy < area.y - .5 || right <= x + .5 || bottom <= y + .5) throw new Error("这道题有无法完整展示的裁切或遮挡，请展开题目后重试或框选；其他题目继续分析。");
        const sourceRect = { x: Math.max(0, sx), y: Math.max(0, sy), width: right - x, height: bottom - y };
        // Confirm the displayed area belongs to the question, including open
        // shadow hosts. Never capture an overlaid viewer as another question.
        for (const fx of [.1, .5, .9]) for (const fy of [.1, .5, .9]) {
          const hit = deepElementFromPoint(sourceRect.x + sourceRect.width * fx, sourceRect.y + sourceRect.height * fy);
          if (!hit || !belongsTo(hit, element)) throw new Error("题目截图被其他内容遮挡，请关闭遮挡后重试。");
        }
        const shot = await captureViewportSnapshot(send, suspend); check();
        const after = origin();
        if (Math.abs(after.x - start.x) > .5 || Math.abs(after.y - start.y) > .5) throw new Error("截图期间题目位置发生变化，请重新扫描。");
        row.push({ imageDataUrl: shot.imageDataUrl, sourceRect, targetRect: { x, y, width: right - x, height: bottom - y } });
        endY = Math.min(endY, bottom); x = right;
      }
      for (const piece of row) { piece.sourceRect.height = piece.targetRect.height = endY - y; pieces.push(piece); }
      y = endY;
    }
    check();
    const result = await send({ type: "STITCH_SCROLL_CAPTURE", pieces, ...size, viewportWidth: original.width }); check();
    if (!result.ok) throw new Error(result.message);
    if (!result.imageDataUrl || !result.width || !result.height) throw new Error("单题截图没有返回完整图像。");
    return { imageDataUrl: result.imageDataUrl, tiles: result.tiles, rect: { x: 0, y: 0, width: result.width, height: result.height }, pageRect, pageClipRect, devicePixelRatio: 1 };
  } finally {
    try {
      for (const { node, x, y } of saved) if (node.scrollLeft !== x || node.scrollTop !== y) node.scrollTo({ left: x, top: y, behavior: "instant" });
      if (scrollX !== original.x || scrollY !== original.y) window.scrollTo({ left: original.x, top: original.y, behavior: "instant" });
      await waitForPaint();
    } finally { if (!sharedLayout) layout.dispose(); resume(); }
  }
}
