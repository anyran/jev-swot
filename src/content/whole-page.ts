import { sanitizeDomQuestion } from "../core/question";
import type { DOMRectLike, ExtractedQuestion } from "../shared/types";
import { extractPageQuestions, extractPageQuestionsAsync, type PageQuestionCandidate } from "./extract";
import { deepElementFromPoint, viewportQuestion } from "./viewport-snapshot";

const captureElements = new WeakMap<ExtractedQuestion, Element>();
export function questionCaptureElement(question: ExtractedQuestion) { return captureElements.get(question); }

function belongsTo(hit: Element, container: Element): boolean {
  for (let current: Element | null = hit; current;) {
    if (current === container) return true;
    const root = current.getRootNode();
    current = current.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return !!hit.shadowRoot?.contains(container);
}
function visiblePart(element: Element): DOMRectLike | undefined {
  const bounds = element.getBoundingClientRect();
  let left = Math.max(0, bounds.x), top = Math.max(0, bounds.y), right = Math.min(innerWidth, bounds.right), bottom = Math.min(innerHeight, bounds.bottom);
  for (let node: Element | null = element; node;) {
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    if (/auto|scroll|hidden|clip/.test(style.overflowX)) { left = Math.max(left, rect.x); right = Math.min(right, rect.right); }
    if (/auto|scroll|hidden|clip/.test(style.overflowY)) { top = Math.max(top, rect.y); bottom = Math.min(bottom, rect.bottom); }
    const root = node.getRootNode(); node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}
function exposed(rect: DOMRectLike, element: Element): boolean {
  const hit = deepElementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return !!hit && belongsTo(hit, element);
}
function completeText(question: ExtractedQuestion): boolean {
  const options = question.options;
  return !!question.stem.trim() && options.length >= 2 && options.length <= 255 && !question.warnings.length &&
    options.every(option => option.label.trim() && option.text.trim()) &&
    new Set(options.map(option => option.id)).size === options.length &&
    new Set(options.map(option => option.label.trim().toUpperCase())).size === options.length;
}
function prepare(candidates: PageQuestionCandidate[]): ExtractedQuestion[] {
  // Scope a scan to a foreground viewer/panel when it covers the document.
  let foreground = deepElementFromPoint(innerWidth / 2, innerHeight / 2);
  while (foreground) {
    const rect = foreground.getBoundingClientRect();
    if (foreground.matches("dialog[open],[aria-modal=true]") || (getComputedStyle(foreground).position === "fixed" && rect.width >= innerWidth * .75 && rect.height >= innerHeight * .75)) {
      candidates = candidates.filter(candidate => belongsTo(candidate.element, foreground!));
      break;
    }
    const root = foreground.getRootNode(); foreground = foreground.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  const parts = candidates.map(candidate => ({ ...candidate, part: visiblePart(candidate.element) }));
  const visible = parts.filter(candidate => candidate.part);
  // An image viewer may cover the underlying document. Preserve the foreground
  // screenshot fallback instead of analysing hidden questions behind it.
  if (visible.length && !visible.some(candidate => exposed(candidate.part!, candidate.element))) return [viewportQuestion()];
  const questions: ExtractedQuestion[] = [];
  for (const { element, question: extracted, part } of parts) {
    if (part && !exposed(part, element)) continue;
    const rect = element.getBoundingClientRect();
    const dx = rect.x + scrollX - extracted.sourceRect.x, dy = rect.y + scrollY - extracted.sourceRect.y;
    const question = sanitizeDomQuestion({ ...extracted, coordinateSpace: "document", sourceRect: { x: rect.x + scrollX, y: rect.y + scrollY, width: rect.width, height: rect.height }, options: extracted.options.map(option => ({ ...option, sourceRect: option.sourceRect ? { ...option.sourceRect, x: option.sourceRect.x + dx, y: option.sourceRect.y + dy } : undefined })) });
    const obscuredOption = part && question.options.some(option => {
      if (!option.sourceRect) return true;
      const r = option.sourceRect;
      const left = Math.max(part.x, r.x - scrollX), top = Math.max(part.y, r.y - scrollY);
      const right = Math.min(part.x + part.width, r.x - scrollX + r.width), bottom = Math.min(part.y + part.height, r.y - scrollY + r.height);
      return right > left && bottom > top && !exposed({ x: left, y: top, width: right - left, height: bottom - top }, element);
    });
    if (!completeText(question) || obscuredOption) {
      question.warnings = [...new Set([...question.warnings, "INCOMPLETE_OPTIONS" as const])];
      captureElements.set(question, element);
    }
    questions.push(question);
  }
  // Keep the established full scrolling screenshot for a lone uncertain
  // question or unsupported markup. Mixed batches use separate capture roots.
  if (!questions.length || (questions.length === 1 && captureElements.has(questions[0]))) return [viewportQuestion()];
  return questions;
}
export function currentPageQuestions(): ExtractedQuestion[] {
  try { return prepare(extractPageQuestions()); } catch { return [viewportQuestion()]; }
}
export async function scanPageQuestions(signal?: AbortSignal): Promise<ExtractedQuestion[]> {
  try {
    const candidates = await extractPageQuestionsAsync(document.body, signal);
    if (signal?.aborted) throw new DOMException("已取消页面扫描。", "AbortError");
    return prepare(candidates);
  } catch (error) {
    if (signal?.aborted) throw error;
    return [viewportQuestion()];
  }
}
