/** State that must survive replacing the shadow DOM, scoped to one session. */
export class OverlayState {
  private fields = new Map<string, { value: string; start: number | null; end: number | null; direction: "forward" | "backward" | "none" | null; top: number }>();
  private scroll = new Map<string, number>();
  private opened = new Set<string>();
  private focus?: string;
  private fresh = true;
  capture(root: ShadowRoot) {
    if (this.fresh) { this.fresh = false; return; }
    root.querySelectorAll<HTMLTextAreaElement>("textarea[id],select[id]").forEach(field => {
      this.fields.set(field.id, { value: field.value, start: field.selectionStart ?? null, end: field.selectionEnd ?? null, direction: field.selectionDirection ?? null, top: field.scrollTop });
      if (root.activeElement === field) this.focus = field.id;
    });
    const view = root.querySelector(".editor") ? "editor" : "details";
    root.querySelectorAll<HTMLElement>("section.expanded,section:not(.compact):not(.expanded) main").forEach(node => this.scroll.set(view, node.scrollTop));
    root.querySelectorAll<HTMLDetailsElement>("details").forEach(node => {
      const key = node.closest("[data-item]")?.getAttribute("data-item");
      if (key) { if (node.open) this.opened.add(key); else this.opened.delete(key); }
    });
  }
  restore(root: ShadowRoot) {
    root.querySelectorAll<HTMLTextAreaElement>("textarea[id],select[id]").forEach(field => {
      const state = this.fields.get(field.id); if (!state) return;
      field.value = state.value;
      if (this.focus === field.id) field.focus({ preventScroll: true });
      if (field instanceof HTMLTextAreaElement && state.start !== null && state.end !== null) field.setSelectionRange(state.start, state.end, state.direction ?? undefined);
      field.scrollTop = state.top;
    });
    root.querySelectorAll<HTMLDetailsElement>("details").forEach(node => { node.open = this.opened.has(node.closest("[data-item]")?.getAttribute("data-item") ?? ""); });
    const view = root.querySelector(".editor") ? "editor" : "details";
    root.querySelectorAll<HTMLElement>("section.expanded,section:not(.compact):not(.expanded) main").forEach(node => { node.scrollTop = this.scroll.get(view) ?? 0; });
  }
}
