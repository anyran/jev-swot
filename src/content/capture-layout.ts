function parentOf(node: Element): Element | null {
  const root = node.getRootNode();
  return node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
}
function extensionNode(node: Node): boolean {
  let element = node instanceof Element ? node : node.parentElement;
  while (element) { if (element.hasAttribute("data-jev-swot-root")) return true; element = parentOf(element); }
  return false;
}
/** A batch shares one blocker index. DOM/style changes invalidate it; overlay
 * progress and scrolling do not. Building yields instead of blocking a frame. */
export class CaptureLayout {
  private observer: MutationObserver;
  private dirty = true;
  private disposed = false;
  private fixed: Element[] = [];
  constructor() {
    this.observer = new MutationObserver(records => this.changed(records));
    this.observe(document);
    window.addEventListener("resize", this.invalidate);
    document.addEventListener("load", this.invalidate, true);
  }
  private invalidate = (event?: Event) => { if (!event?.target || !extensionNode(event.target as Node)) this.dirty = true; };
  private observe(root: Document | ShadowRoot) { if (this.disposed) return; this.observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true }); }
  private changed(records: MutationRecord[]) {
    if (records.some(record => !extensionNode(record.target) && (record.type !== "childList" || [...record.addedNodes, ...record.removedNodes].some(node => !extensionNode(node))))) this.dirty = true;
  }
  async blockers(check: () => void): Promise<Element[]> {
    this.changed(this.observer.takeRecords());
    for (let attempt = 0; this.dirty; attempt++) {
      check();
      if (this.disposed) throw new Error("截图任务已关闭。");
      if (attempt >= 6) throw new Error("检测到页面持续更新（可能是倒计时或动画），暂时无法稳定截图。请暂停更新后重试，或框选当前可见题目。");
      this.dirty = false;
      const roots: Array<Document | ShadowRoot> = [document], fixed: Element[] = [];
      let start = performance.now();
      for (const root of roots) {
        this.observe(root);
        for (const node of root.querySelectorAll("*")) {
          if (extensionNode(node)) continue;
          if (node.shadowRoot) roots.push(node.shadowRoot);
          const position = getComputedStyle(node).position;
          if (position === "fixed" || position === "sticky") fixed.push(node);
          if (performance.now() - start >= 6) { check(); await new Promise<void>(resolve => setTimeout(resolve, 0)); start = performance.now(); }
        }
      }
      this.changed(this.observer.takeRecords());
      this.fixed = fixed;
    }
    check();
    return this.fixed;
  }
  dispose() {
    this.disposed = true; this.observer.disconnect(); this.fixed = [];
    window.removeEventListener("resize", this.invalidate);
    document.removeEventListener("load", this.invalidate, true);
  }
}
