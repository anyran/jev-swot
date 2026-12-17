import { fallbackOptionLabel, parseOptionLine } from "../shared/option-lines";
import type { ExtractedQuestion, QuestionOption, RecognitionWarning } from "../shared/types";

const EXCLUDED = "script,style,noscript,nav,header,footer,aside,iframe,[role='banner'],[role='navigation'],[role='complementary'],[hidden],[aria-hidden='true'],[data-jev-swot-root],[data-ad],[data-advertisement],[aria-label*='advertisement' i],[aria-label*='广告'],[class~='ad'],[class*=' ad-'],[class^='ad-'],[class*='advertisement' i],[id*='advertisement' i]";
const VISUAL_CUE = /(?:如图|下图|图中|曲线|折线|柱状|散点|阴影|面积|图表|统计图|几何|化学(?:结构|式)|结构式|分子|坐标(?:系|轴)?|示意图|diagram|graph|figure|chart|plot|axis|geometry|chemical\s+structure|molecule)/i;

const MULTIPLE_CUE = /(?:多选|可多选|选择所有|所有正确|select all|multiple choice)/i;
const SINGLE_CUE = /(?:单选|只能选择一项|判断题|single choice|true or false)/i;
function readCache(observer?: MutationObserver) {
  return { confirmedGroups: new WeakSet<Element>(), styles: new WeakMap<Element, CSSStyleDeclaration>(), rects: new WeakMap<Element, DOMRect>(), excluded: new WeakMap<Element, boolean>(), queries: new WeakMap<Element, Map<string, Element[]>>(), hosts: new WeakMap<Element | ShadowRoot, Element[]>(), texts: new WeakMap<Element, Text[]>(), values: new WeakMap<Element, string>(), observer };
}
let reads: ReturnType<typeof readCache> | undefined;
function inReadCache<T>(cache: ReturnType<typeof readCache>, action: () => T): T {
  const previous = reads; reads = cache;
  try { return action(); } finally { reads = previous; }
}
function styleOf(element: Element) {
  const cached = reads?.styles.get(element); if (cached) return cached;
  const result = getComputedStyle(element); reads?.styles.set(element, result); return result;
}
function boundsOf(element: Element) {
  const cached = reads?.rects.get(element); if (cached) return cached;
  const result = element.getBoundingClientRect(); reads?.rects.set(element, result); return result;
}
function shadowHosts(container: Element | ShadowRoot) {
  const cached = reads?.hosts.get(container); if (cached) return cached;
  const nodes = [...container.querySelectorAll<Element>("*")];
  if (container instanceof Element) nodes.unshift(container);
  const hosts = nodes.filter(node => node.shadowRoot);
  for (const host of hosts) reads?.observer?.observe(host.shadowRoot!, { subtree: true, childList: true, characterData: true, attributes: true });
  reads?.hosts.set(container, hosts); return hosts;
}
function visible(element: Element): boolean {
  const style = styleOf(element);
  const rect = boundsOf(element);
  return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && style.opacity !== "0" && rect.width > 0 && rect.height > 0;
}
function rectOf(element: Element) { const r = boundsOf(element); return { x: r.x, y: r.y, width: r.width, height: r.height }; }
function composedParent(element: Element): Element | null {
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}
function composedTextParent(node: Text): Element | null {
  if (node.parentElement) return node.parentElement;
  const root = node.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}
function composedContains(ancestor: Element, node: Element): boolean {
  for (let current: Element | null = node; current; current = composedParent(current)) if (current === ancestor) return true;
  return false;
}
function isExcluded(element: Element): boolean {
  const path: Element[] = [];
  let excluded = false;
  for (let current: Element | null = element; current; current = composedParent(current)) {
    const cached = reads?.excluded.get(current);
    if (cached !== undefined) { excluded = cached; break; }
    path.push(current);
    if (current.matches(EXCLUDED)) { excluded = true; break; }
  }
  for (const node of path) reads?.excluded.set(node, excluded);
  return excluded;
}
// Frames stay excluded from DOM text extraction. A visible frame's pixels
// may still be needed; its own hidden/ad flags and all excluded ancestors apply.
function relevantPaint(node: Element, clip?: { x: number; y: number; width: number; height: number }, frame = false): boolean {
  if (!intersects(node, clip)) return false;
  if (frame ? node.matches(EXCLUDED.replace(",iframe,", ",")) || !!composedParent(node) && isExcluded(composedParent(node)!) : isExcluded(node)) return false;
  const paintStyle = styleOf(node);
  if (!frame && !/url\(/i.test(paintStyle.backgroundImage)) return false;
  if (!visible(node)) return false;
  for (let parent = composedParent(node); parent; parent = composedParent(parent)) {
    const style = styleOf(parent);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
  }
  const rect = boundsOf(node);
  const substantial = (width: number, height: number) => width >= 80 && height >= 40 && width * height >= 160 * 80;
  if (frame) return substantial(rect.width, rect.height);
  // The painted image can be a 16px radio glyph on a much larger label.
  // Use explicit background sizes when available, without fetching image URLs.
  return (paintStyle.backgroundSize || "auto").split(",").some(layer => {
    const [x, y = "auto"] = layer.trim().split(/\s+/);
    const length = (value: string, extent: number) => /^\d+(?:\.\d+)?(?:px|%)$/.test(value) ? parseFloat(value) * (value.endsWith("%") ? extent / 100 : 1) : extent;
    return substantial(Math.min(rect.width, length(x, rect.width)), Math.min(rect.height, length(y, rect.height)));
  });
}
function queryComposedAll<T extends Element>(root: Element, selector: string): T[] {
  const cached = reads?.queries.get(root)?.get(selector); if (cached) return cached as T[];
  const results = new Set<Element>();
  const visit = (container: Element | ShadowRoot) => {
    container.querySelectorAll(selector).forEach((element) => results.add(element));
    for (const host of shadowHosts(container)) visit(host.shadowRoot!);
  };
  visit(root);
  const result = [...results];
  if (reads && !reads.queries.has(root)) reads.queries.set(root, new Map());
  reads?.queries.get(root)?.set(selector, result);
  return result as T[];
}
function textNodesIncludingOpenShadowRoots(root: Element): Text[] {
  const cached = reads?.texts.get(root); if (cached) return cached;
  const results: Text[] = [];
  const visit = (container: Element | ShadowRoot) => {
    const walker = container.ownerDocument.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) if (node instanceof Text) results.push(node);
    for (const host of shadowHosts(container)) visit(host.shadowRoot!);
  };
  visit(root);
  reads?.texts.set(root, results);
  return results;
}
function isScrollable(element: Element): element is HTMLElement {
  if (!(element instanceof HTMLElement)) return false;
  const style = styleOf(element);
  const vertical = /^(auto|scroll|overlay)$/.test(style.overflowY) && element.scrollHeight > element.clientHeight;
  const horizontal = /^(auto|scroll|overlay)$/.test(style.overflowX) && element.scrollWidth > element.clientWidth;
  return vertical || horizontal;
}
function pageRectOf(element: Element, scrollOffset: { x: number; y: number }) {
  const rect = rectOf(element);
  let x = rect.x + scrollOffset.x, y = rect.y + scrollOffset.y;
  // Overflow descendants move in viewport coordinates as they are traversed.
  // Add ancestor offsets back so page-space coordinates remain stable.
  for (let parent = composedParent(element); parent; parent = composedParent(parent)) {
    if (isScrollable(parent)) { x += parent.scrollLeft; y += parent.scrollTop; }
  }
  return { ...rect, x, y };
}
function cleanText(text: string): string { return text.replace(/[\t ]+/g, " ").replace(/\n{3,}/g, "\n\n").trim(); }
function isOptionNode(node: Element): boolean {
  if (!visible(node)) return false;
  if (!node.matches("tr")) return true;
  const cells = node.querySelectorAll("td,th");
  return cells.length >= 2 && !node.querySelector("th:first-child");
}
function intersects(element: Element, clip?: { x: number; y: number; width: number; height: number }): boolean {
  if (!clip) return true;
  const rect = boundsOf(element);
  const right = Number.isFinite(rect.right) ? rect.right : rect.x + rect.width;
  const bottom = Number.isFinite(rect.bottom) ? rect.bottom : rect.y + rect.height;
  return right > clip.x && rect.x < clip.x + clip.width && bottom > clip.y && rect.y < clip.y + clip.height;
}

function textIntersects(node: Node, clip?: { x: number; y: number; width: number; height: number }): boolean {
  if (!clip) return true;
  const parent = node.parentElement ?? (node instanceof Text ? composedTextParent(node) : null);
  if (!parent) return false;
  try {
    const range = (node.ownerDocument ?? document).createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (rect.width || rect.height) {
      const right = Number.isFinite(rect.right) ? rect.right : rect.x + rect.width;
      const bottom = Number.isFinite(rect.bottom) ? rect.bottom : rect.y + rect.height;
      return right > clip.x && rect.x < clip.x + clip.width && bottom > clip.y && rect.y < clip.y + clip.height;
    }
  } catch {
    // Some browser-generated text nodes do not expose a measurable Range.
  }
  return intersects(parent, clip);
}

function visibleText(element: Element, clip?: { x: number; y: number; width: number; height: number }): string {
  const cached = !clip ? reads?.values.get(element) : undefined; if (cached !== undefined) return cached;
  const pieces: string[] = [];
  const debugNodes = textNodesIncludingOpenShadowRoots(element);
  for (const node of debugNodes) {
    const parent = composedTextParent(node);
    if (!parent || isExcluded(parent) || !visible(parent) || !textIntersects(node, clip)) continue;
    const value = node.textContent?.trim(); if (value) pieces.push(value);
  }
  if (pieces.length) { const value = cleanText(pieces.join("\n")); if (!clip) reads?.values.set(element, value); return value; }
  if (clip && !intersects(element, clip)) return "";
  return cleanText(element.getAttribute("aria-label") || element.getAttribute("title") || "");
}

function visibleTextExcept(element: Element, excluded: Element[], clip?: { x: number; y: number; width: number; height: number }, firstOnly = false): string {
  const pieces: string[] = [];
  for (const node of textNodesIncludingOpenShadowRoots(element)) {
    const parent = composedTextParent(node);
    if (!parent || excluded.some((candidate) => candidate !== element && composedContains(candidate, parent)) || isExcluded(parent) || !visible(parent) || !textIntersects(node, clip)) continue;
    const value = node.textContent?.trim();
    if (value) { if (firstOnly) return cleanText(value); pieces.push(value); }
  }
  return cleanText(pieces.join("\n"));
}

export function findQuestionContainer(start: Element): Element {
  let current: Element | null = start;
  let best = start;
  let bestScore = -Infinity;
  for (let depth = 0; current && depth < 8; depth++, current = composedParent(current)) {
    // Sibling options share the same prompt. Reuse only definite matches,
    // never the depth-dependent fallback score or the starting node.
    if (depth > 0 && reads?.confirmedGroups.has(current)) return current;
    if (isExcluded(current)) continue;
    const text = visibleText(current);
    const controls = queryComposedAll(current, "input[type=radio],input[type=checkbox]").length;
    const lists = queryComposedAll(current, "li,label").length;
    const semanticOptions = queryComposedAll(current, "[role=radio],[role=checkbox],[role=option],tr").length;
    const images = queryComposedAll(current, "img,canvas,svg").length;
    const rect = boundsOf(current);
    const oversize = current === document.body || current === document.documentElement || (images === 0 && rect.height > innerHeight * 1.8) || rect.width > innerWidth * 1.2 || text.length > 5000 ? 100 : 0;
    // Prefer the nearest self-contained question group.  A page with several
    // questions should not win merely because its aggregate option count is
    // larger than the group under the pointer.
    if (depth > 0 && oversize === 0 && (controls >= 2 || lists >= 2 || semanticOptions >= 2)) {
      const optionRoots = queryComposedAll(current, OPTION_NODES);
      // Labels and an options-list caption are not a question stem. Keep
      // climbing until the prompt (text, accessible label or image) is included.
      // Only existence matters here: stop at the first visible prompt fragment.
      if (visibleTextExcept(current, optionRoots, undefined, true) || questionCaption(current) ||
          visualsWithin(current).some(image => !optionRoots.some(option => composedContains(option, image)))) {
        reads?.confirmedGroups.add(current);
        return current;
      }
    }
    const score = Math.min(text.length, 1000) / 100 + Math.min(controls, 8) * 8 + Math.min(lists, 8) * 2 + Math.min(images, 4) * 2 - depth - oversize;
    if (text.length >= 10 && score > bestScore) { best = current; bestScore = score; }
  }
  return best;
}

export interface PageQuestionCandidate {
  element: Element;
  question: ExtractedQuestion;
}

const PAGE_QUESTION_SELECTORS = [
  "[data-question]", "[data-question-id]", "[data-testid*='question' i]",
  "[class*='question' i]", "[id*='question' i]", "[class*='problem' i]", "[id*='problem' i]",
  "[role='radiogroup']", "fieldset", "form", "section", "article"
].join(",");
const OPTION_NODES = "li,label,[role=radio],[role=checkbox],[role=option],tr,[data-option],[class~='option'],[class~='choice'],[class*='question-option' i]";
const PAGE_OPTION_SELECTORS = `input[type=radio],input[type=checkbox],${OPTION_NODES}`;
const VISUAL_NODES = "img,canvas,svg";
const OPTION_LABEL_ONLY = /^\s*(?:[☐☑□■○●◯◉✓✔]\s*)?([A-Za-z]|[1-9]\d{0,2}|[①②③④⑤⑥⑦⑧⑨])[.．、)）:]?\s*$/u;

function visualsWithin(element: Element, clip?: { x: number; y: number; width: number; height: number }): Element[] {
  return (element.matches(VISUAL_NODES) ? [element, ...queryComposedAll(element, VISUAL_NODES)] : queryComposedAll(element, VISUAL_NODES))
    .filter((image) => !isExcluded(image) && visible(image) && intersects(image, clip));
}
function hasSubstantialVisual(element: Element): boolean {
  return visualsWithin(element).some((image) => {
    const rect = boundsOf(image);
    return rect.width >= 160 && rect.height >= 80;
  });
}
function isPageQuestionCandidate(element: Element, question: ExtractedQuestion): boolean {
  // Option/stem subtrees are not independent questions, even when their code
  // images are large. Prefer their enclosing group during the page scan.
  if (element.matches(OPTION_NODES)) return false;
  const name = `${element.id} ${element.className}`;
  if (/(?:option|choice)/i.test(name) && !question.stem.trim()) return false;
  if (/(?:answer|stem|title)/i.test(name) && question.options.length < 2) return false;
  if (question.options.length >= 2) {
    const optionRoots = queryComposedAll(element, OPTION_NODES);
    return !!question.stem.trim() || visualsWithin(element).some(image => !optionRoots.some(option => composedContains(option, image)));
  }
  const explicit = element.matches("[data-question],[data-question-id],[data-testid*='question' i],[class*='question' i],[id*='question' i],[class*='problem' i],[id*='problem' i],[role='radiogroup'],fieldset");
  if (!hasSubstantialVisual(element)) {
    const rect = boundsOf(element);
    return explicit && question.warnings.includes("VISION_MODEL_REQUIRED") && rect.width >= 160 && rect.height >= 80;
  }
  return explicit || (!question.stem.trim() && question.options.length === 0);
}

/**
 * Finds every independently identifiable question in the current document,
 * including rendered DOM nodes outside the viewport. It deliberately returns
 * the smallest valid question roots so a page wrapper containing several
 * questions is never flattened into one probability distribution.
 */
/** Per-scan caches never survive a scan or a DOM mutation. Yield between roots
 * so input, cancellation, and paint can run while scanning a large document. */
export async function extractPageQuestions(root: Element = document.body, scrollOffset = { x: 0, y: 0 }, signal?: AbortSignal): Promise<PageQuestionCandidate[]> {
  let cache: ReturnType<typeof readCache>;
  const observer = new MutationObserver(() => { cache = readCache(observer); });
  cache = readCache(observer);
  observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
  const scan = pageQuestions(root, scrollOffset);
  try {
    // Nested timers incur a minimum delay per slice. Yield directly to the
    // browser when supported so input and paint can run without that delay.
    const scheduler = (globalThis as { scheduler?: { postTask?: (callback: () => void) => Promise<void> } }).scheduler;
    let sliceStart = performance.now();
    for (;;) {
      if (signal?.aborted) throw new DOMException("已取消页面扫描。", "AbortError");
      const step = inReadCache(cache, () => scan.next());
      if (step.done) return step.value;
      if (performance.now() - sliceStart >= 6) {
        if (scheduler?.postTask) await scheduler.postTask(() => {});
        else await new Promise<void>(resolve => setTimeout(resolve, 0));
        sliceStart = performance.now();
      }
    }
  } finally { observer.disconnect(); }
}

function* pageQuestions(root: Element, scrollOffset: { x: number; y: number }): Generator<void, PageQuestionCandidate[]> {
  const candidates = new Set<Element>();
  if (root.matches(PAGE_QUESTION_SELECTORS)) candidates.add(root);
  queryComposedAll(root, PAGE_QUESTION_SELECTORS).forEach((element) => candidates.add(element));
  for (const anchor of queryComposedAll(root, PAGE_OPTION_SELECTORS)) {
    if (!visible(anchor) || isExcluded(anchor)) continue;
    const questionRoot = findQuestionContainer(anchor);
    if (questionRoot !== root && !composedContains(root, questionRoot)) continue;
    candidates.add(questionRoot);
    yield;
  }
  const extracted: PageQuestionCandidate[] = [];
  for (const element of candidates) {
    if (!isExcluded(element) && visible(element)) {
      const question = extractFromElement(element);
      if (isPageQuestionCandidate(element, question)) extracted.push({ element, question });
    }
    yield;
  }
  const byElement = new Map(extracted.map(candidate => [candidate.element, candidate]));
  const removed = new Set<Element>();
  for (const candidate of extracted) {
    for (let parent = composedParent(candidate.element); parent; parent = composedParent(parent)) {
      const ancestor = byElement.get(parent); if (!ancestor) continue;
      if (candidate.question.options.length < 2 && ancestor.question.options.length >= 2) removed.add(candidate.element);
      if (ancestor.question.options.length < 2 || candidate.question.options.length >= 2) removed.add(parent);
    }
    yield;
  }
  const roots = extracted.filter(candidate => !removed.has(candidate.element));
  const seen = new Set<string>();
  const results: PageQuestionCandidate[] = [];
  for (const candidate of roots) {
    const question = candidate.question;
    const pageRect = pageRectOf(candidate.element, scrollOffset);
    const offsetX = pageRect.x - question.sourceRect.x, offsetY = pageRect.y - question.sourceRect.y;
    const fingerprint = [normalizeFingerprint(question.stem), ...question.options.map((option) => `${option.label}:${normalizeFingerprint(option.text)}`)].join("|");
    const key = `${fingerprint}|${Math.round(pageRect.x)}|${Math.round(pageRect.y)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      element: candidate.element,
      question: {
        ...question,
        coordinateSpace: "document",
        sourceRect: pageRect,
        options: question.options.map((option) => option.sourceRect ? {
          ...option,
          sourceRect: { ...option.sourceRect, x: option.sourceRect.x + offsetX, y: option.sourceRect.y + offsetY }
        } : option)
      }
    });
  }

  if (results.length) return results.sort((left, right) => left.question.sourceRect.y - right.question.sourceRect.y || left.question.sourceRect.x - right.question.sourceRect.x);

  const fallback = extractFromElement(root);
  return fallback.stem.trim().length > 0 && fallback.options.length >= 2
    ? (() => {
      const pageRect = pageRectOf(root, scrollOffset);
      const offsetX = pageRect.x - fallback.sourceRect.x, offsetY = pageRect.y - fallback.sourceRect.y;
      return [{ element: root, question: {
        ...fallback,
        coordinateSpace: "document",
        sourceRect: pageRect,
        options: fallback.options.map((option) => option.sourceRect ? {
          ...option,
          sourceRect: { ...option.sourceRect, x: option.sourceRect.x + offsetX, y: option.sourceRect.y + offsetY }
        } : option)
      } }];
    })()
    : (() => {
      // A single standalone long image/canvas can contain the entire question
      // without any semantic DOM wrapper. Ignore icons and excluded page UI.
      const images = visualsWithin(root).filter((image) => {
        const rect = boundsOf(image);
        return rect.width >= 280 && rect.height >= 240;
      });
      if (images.length !== 1) return [];
      const element = images[0], question = extractFromElement(element);
      return [{ element, question: { ...question, sourceRect: pageRectOf(element, scrollOffset), coordinateSpace: "document" as const } }];
    })();
}

function normalizeFingerprint(value: string): string {
  return value.normalize("NFKC").replace(/[\s\p{P}\p{S}]+/gu, "").toLocaleLowerCase();
}

function questionCaption(element: Element): string {
  const caption = cleanText(element.getAttribute("aria-label") || element.getAttribute("title") || "");
  return /^(?:(?:候选|答案)?选项(?:列表|区域)?|(?:answer\s+)?(?:options?|choices?))$/i.test(caption) ? "" : caption;
}

function controlOptionElement(input: HTMLInputElement, root: Element): Element | null {
  let option = input.closest("label") ?? (input.id ? queryComposedAll(root, `label[for='${CSS.escape(input.id)}']`).find(label => label.ownerDocument === input.ownerDocument) : undefined) ?? composedParent(input);
  // A label often contains only the radio and "选项 A"; the actual text or
  // image is its sibling. Include the enclosing single-control option, stopping
  // before a shared options list or the question itself.
  for (let parent = option && composedParent(option); parent && parent !== root && composedContains(root, parent); parent = composedParent(parent)) {
    const controls = queryComposedAll(parent, "input[type=radio],input[type=checkbox]");
    if (controls.length !== 1 || controls[0] !== input) break;
    option = parent;
  }
  return option;
}

export function extractFromElement(element: Element, clip?: { x: number; y: number; width: number; height: number }): ExtractedQuestion {
  const controls = queryComposedAll<HTMLInputElement>(element, "input[type=radio],input[type=checkbox]").filter((input) => visible(input) && intersects(input, clip));
  const optionElements = controls.length
    ? controls.map(input => controlOptionElement(input, element)).filter(Boolean) as Element[]
    : queryComposedAll(element, OPTION_NODES).filter((node) => isOptionNode(node) && intersects(node, clip));
  const unique = [...new Set(optionElements)];
  const dedup = unique.filter((node) => !unique.some((parent) => parent !== node && composedContains(parent, node)));
  const options: QuestionOption[] = dedup.map((node, index) => {
    const raw = cleanText(visibleText(node, clip) || node.getAttribute("aria-label") || node.getAttribute("title") || queryComposedAll(node, "input, [role=radio], [role=checkbox], [role=option]")[0]?.getAttribute("aria-label") || "");
    const normalized = raw.replace(/^(?:选项|option)\s*([A-Za-z]|[1-9]\d{0,2}|[①②③④⑤⑥⑦⑧⑨])(?=[\s.．、)）:]|$)/iu, "$1");
    const parsed = parseOptionLine(normalized, index);
    const labelOnly = OPTION_LABEL_ONLY.exec(normalized);
    return { id: `option_${index + 1}`, label: parsed?.label ?? labelOnly?.[1].toUpperCase() ?? fallbackOptionLabel(index), text: labelOnly ? "" : parsed?.text || raw, sourceRect: rectOf(node) };
  }).filter((option, index) => option.text || visualsWithin(dedup[index], clip).length || (!isExcluded(dedup[index]) && OPTION_LABEL_ONLY.test(visibleText(dedup[index], clip))));
  const allText = visibleText(element, clip);
  let stem = visibleTextExcept(element, dedup, clip) || (dedup.length ? questionCaption(element) : allText);
  if (stem === allText) for (const option of options) {
    const position = stem.indexOf(option.text);
    if (position > 0) { stem = stem.slice(0, position); break; }
  }
  stem = cleanText(stem.replace(/\s*[A-H][.、)）:]?\s*$/, ""));
  const hasCheckbox = controls.some((input) => input.type === "checkbox");
  const hasRadio = controls.some((input) => input.type === "radio");
  const hasCheckboxRole = queryComposedAll(element, "[role=checkbox]").length > 0;
  const hasRadioRole = queryComposedAll(element, "[role=radio]").length > 0;
  const questionType = hasCheckbox || hasCheckboxRole ? "multiple" : hasRadio || hasRadioRole ? "single" : MULTIPLE_CUE.test(allText) ? "multiple" : SINGLE_CUE.test(allText) ? "single" : "unknown";
  const visualElements = visualsWithin(element, clip);
  const imageContext = visualElements.map((image) => image.getAttribute("alt") || image.getAttribute("aria-label") || image.getAttribute("title") || "").map(cleanText).filter(Boolean).join("\n");
  const hasUnlabelledVisual = visualElements.some((image) => !cleanText(image.getAttribute("alt") || image.getAttribute("aria-label") || image.getAttribute("title") || ""));
  // Alt text such as "option A" or "code screenshot" is not a transcription
  // of the code. Image options must always go through recognition.
  const hasImageOption = dedup.some((node) => visualsWithin(node, clip).length > 0);
  const hasCssImage = [element, ...queryComposedAll(element, "*")].some(node => relevantPaint(node, clip));
  const hasEmbeddedFrame = (element.matches("iframe,frame") ? [element] : queryComposedAll(element, "iframe,frame")).some(node => relevantPaint(node, clip, true));
  const hasRelevantVisual = hasCssImage || hasEmbeddedFrame || visualElements.length > 0 && (VISUAL_CUE.test(`${allText}\n${imageContext}`) || hasUnlabelledVisual || hasImageOption || !stem || options.length < 2);
  const hasFormulaMarkup = element.matches("math,msup,msub,sup,sub,[class*='katex' i],[class*='mathjax' i]") || queryComposedAll(element, "math,msup,msub,sup,sub,[class*='katex' i],[class*='mathjax' i]").length > 0;
  const complete = !!stem && options.length >= 2 && options.every((option) => option.text.trim());
  const warnings: RecognitionWarning[] = complete ? [] : ["INCOMPLETE_OPTIONS"];
  if (hasFormulaMarkup) warnings.push("POSSIBLE_FORMULA");
  if (hasRelevantVisual) warnings.push("POSSIBLE_DIAGRAM", "VISION_MODEL_REQUIRED");
  return {
    source: "dom", questionType,
    stem, options, context: imageContext || undefined, sourceRect: clip ?? rectOf(element), recognitionConfidence: complete ? 0.95 : 0.45,
    warnings
  };
}

export function elementFromRect(rect: { x: number; y: number; width: number; height: number }): Element {
  const center = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  if (!center) return document.body;
  let current: Element = center;
  while (current.parentElement) {
    const r = current.getBoundingClientRect();
    if (r.x <= rect.x && r.y <= rect.y && r.right >= rect.x + rect.width && r.bottom >= rect.y + rect.height) return current;
    current = current.parentElement;
  }
  return center;
}
