import type { DOMRectLike, ExtractedQuestion } from "../shared/types";
import { extractFromElement, extractPageQuestions } from "./extract";
import { readOnlyViewportRect } from "./viewport-capture";
import { viewportQuestion } from "./viewport-snapshot";

function belongsTo(hit: Element, container: Element): boolean {
  for (let current: Element | null = hit; current;) {
    if (current === container) return true;
    const root = current.getRootNode();
    current = current.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  // elementFromPoint returns the host for an open shadow tree.
  return !!hit.shadowRoot?.contains(container);
}

function exposed(rect: DOMRectLike, element: Element): boolean {
  if (typeof document.elementFromPoint !== "function") return false;
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return !!hit && belongsTo(hit, element);
}

function completeText(question: ExtractedQuestion, element: Element): boolean {
  const options = question.options;
  if (!question.stem.trim() || options.length < 2 || options.length > 255 || options.some(option => !option.label.trim() || !option.text.trim())) return false;
  if (new Set(options.map(option => option.id)).size !== options.length ||
      new Set(options.map(option => option.label.trim().toUpperCase())).size !== options.length ||
      new Set(options.map(option => option.text.trim().toLowerCase())).size !== options.length) return false;
  if (question.warnings.length) return false;
  // Image labels/alt text and CSS backgrounds are not transcriptions.
  if (element.querySelector("img,canvas,svg,iframe,frame,math") || element.matches("img,canvas,svg,iframe,frame,math")) return false;
  return ![element, ...element.querySelectorAll("*")].some(node => /url\(/i.test(getComputedStyle(node).backgroundImage));
}

/** Read DOM first; fall back to the displayed screenshot whenever uncertain. */
export function currentPageQuestions(): ExtractedQuestion[] {
  try {
    const candidates = extractPageQuestions().filter(({ element }) => {
      try {
        const rect = readOnlyViewportRect(element);
        return exposed(rect, element);
      } catch { return false; }
    });
    if (!candidates.length) return [viewportQuestion()];
    const questions: ExtractedQuestion[] = [];
    for (const { element } of candidates) {
      // Re-extract in viewport coordinates, including open shadow roots.
      const question = extractFromElement(element);
      if (!completeText(question, element) || question.options.some(option => !option.sourceRect || !exposed(option.sourceRect, element))) return [viewportQuestion()];
      questions.push(question);
    }
    return questions;
  } catch {
    // Unsupported DOM layouts must reach screenshot recognition, not 0 / 0.
    return [viewportQuestion()];
  }
}

export function currentPageQuestion(): ExtractedQuestion { return currentPageQuestions()[0]; }
