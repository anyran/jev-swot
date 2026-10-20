import type { DOMRectLike } from "../shared/types";

/** Require the whole question; never turn a clipped screenshot into an answer. */
export function readOnlyViewportRect(element: Element): DOMRectLike {
  const bounds = element.getBoundingClientRect();
  const rect = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  if (!element.isConnected || rect.width <= 0 || rect.height <= 0 || rect.x < 0 || rect.y < 0 || rect.x + rect.width > innerWidth || rect.y + rect.height > innerHeight) {
    throw new Error("完整题目不在当前可见区域，无法在保持页面原样的情况下截图。可重试、框选当前可见部分或跳过这道题。");
  }
  if (element instanceof HTMLElement) {
    const style = getComputedStyle(element);
    if ((/auto|scroll|hidden|clip/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1) ||
        (/auto|scroll|hidden|clip/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 1)) throw new Error("题目自身包含未展示的滚动内容，无法截取完整题目；已保持页面原样。");
  }
  const parentOf = (node: Element): Element | null => node.parentElement ?? (node.getRootNode() instanceof ShadowRoot ? (node.getRootNode() as ShadowRoot).host : null);
  for (let parent = parentOf(element); parent; parent = parentOf(parent)) {
    const style = getComputedStyle(parent), outer = parent.getBoundingClientRect();
    if ((/auto|scroll|hidden|clip/.test(style.overflowY) && (rect.y < outer.y || rect.y + rect.height > outer.y + parent.clientHeight)) ||
        (/auto|scroll|hidden|clip/.test(style.overflowX) && (rect.x < outer.x || rect.x + rect.width > outer.x + parent.clientWidth))) {
      throw new Error("题目被内部滚动区域裁切，无法截取完整题目；已保持页面原样。");
    }
  }
  return rect;
}
