import { afterEach, expect, it, vi } from "vitest";
import { CaptureLayout } from "./capture-layout";
const layouts: CaptureLayout[] = [];
function create() { const layout = new CaptureLayout(); layouts.push(layout); return layout; }
afterEach(() => { layouts.forEach(layout => layout.dispose()); layouts.length = 0; vi.restoreAllMocks(); document.body.innerHTML = ""; });
it("reuses the blocker index across questions and overlay changes, and invalidates changed page styles", async () => {
  document.body.innerHTML = '<div id="header" style="position:fixed"></div>'+"<section><label>question</label></section>".repeat(40);
  const style = vi.spyOn(window, "getComputedStyle"), layout = create();
  const first = await layout.blockers(() => {}), reads = style.mock.calls.length;
  expect(first.map(node=>node.id)).toEqual(["header"]);
  const overlay = document.createElement("div"); overlay.dataset.jevSwotRoot = "true"; document.documentElement.append(overlay); overlay.style.display = "none";
  expect(await layout.blockers(() => {})).toBe(first); expect(style.mock.calls).toHaveLength(reads);
  const extra = document.createElement("div"); extra.style.position = "sticky"; document.body.append(extra);
  expect(await layout.blockers(() => {})).toContain(extra);
  extra.style.position = "static";
  expect(await layout.blockers(() => {})).not.toContain(extra);
  overlay.remove();
});
it("includes open shadow blockers and supports cancellation while indexing", async () => {
  const host = document.createElement("div"); document.body.append(host); const shadow = host.attachShadow({mode:"open"}); shadow.innerHTML='<div style="position:sticky"></div>';
  const layout = create(); expect(await layout.blockers(() => {})).toContain(shadow.firstElementChild);
  host.className = "changed";
  await expect(layout.blockers(() => { throw new Error("cancelled"); })).rejects.toThrow("cancelled");
});

it("tolerates a short burst of page changes but bounds continuous updates", async () => {
  document.body.innerHTML = '<div id="changing"></div>';
  const node = document.querySelector("#changing")!;
  const native = window.getComputedStyle.bind(window); let updates = 0;
  vi.spyOn(window, "getComputedStyle").mockImplementation(element => {
    if (element === node && updates++ < 4) node.setAttribute("data-tick", String(updates));
    return native(element);
  });
  await expect(create().blockers(() => {})).resolves.toEqual([]);
  vi.mocked(window.getComputedStyle).mockImplementation(element => {
    if (element === node) node.setAttribute("data-tick", String(++updates));
    return native(element);
  });
  await expect(create().blockers(() => {})).rejects.toThrow("框选当前可见题目");
});
