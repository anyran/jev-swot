const OPTION_RE = /^\s*(?:(?:([A-Ha-h])(?:[.．、)）:]|\s+))|(?:([1-9]\d{0,2})[.．、)）:])|(?:([①②③④⑤⑥⑦⑧⑨])[.．、)）:]))\s*(.+)$/;
const MARKED_OPTION_RE = /^\s*(?:\[\s*[xX✓✔]?\s*\]|[☐☑□■○●◯◉◒✓✔])\s*(?:(?:([A-Ha-h])(?:[.．、)）:]|\s+))|(?:([1-9]\d{0,2})[.．、)）:])|(?:([①②③④⑤⑥⑦⑧⑨])[.．、)）:]))?\s*(.+)$/u;

export function stableOptionId(index: number): string { return `option_${index + 1}`; }
export function fallbackOptionLabel(index: number): string { return index < 26 ? String.fromCharCode(65 + index) : String(index + 1); }

/**
 * Parse one OCR/DOM line that may carry a conventional label or a checkbox /
 * radio glyph.  A glyph without an explicit label receives the next stable
 * fallback label so the caller can still present it for human confirmation.
 */
export function parseOptionLine(line: string, index: number): { label: string; text: string } | undefined {
  const normalized = line.replace(/^\s*[（(]([A-Ha-h])[）)]\s*/, "$1 ");
  const match = OPTION_RE.exec(normalized);
  const markedMatch = match ? undefined : MARKED_OPTION_RE.exec(normalized);
  if (match) return { label: match[1]?.toUpperCase() || match[2] || match[3]!, text: match[4] };
  if (markedMatch) return { label: markedMatch[1]?.toUpperCase() || markedMatch[2] || markedMatch[3] || fallbackOptionLabel(index), text: markedMatch[4] };
  return undefined;
}

/** Keep single-letter answers compact; numeric/multi-character labels need boundaries.
 * Screen readers always receive separators so each option is read individually. */
export function formatAnswerLabels(labels: readonly string[], accessible = false): string {
  return labels.join(!accessible && labels.every(label => /^[A-Za-z]$/.test(label)) ? "" : "、");
}
