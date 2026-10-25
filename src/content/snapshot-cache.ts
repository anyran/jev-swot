import type { RecognitionPreview } from "../shared/types";
import type { ViewportSnapshot } from "./viewport-snapshot";

export interface QuestionImages { snapshot?: ViewportSnapshot; preview?: RecognitionPreview }

/** One budget for snapshots AND previews. Aliases retain IDs, never images. */
export class SnapshotCache {
  private ids = new WeakMap<object, number>();
  private entries = new Map<number, { value: QuestionImages; bytes: number; until: number; timer: ReturnType<typeof setTimeout> }>();
  private nextId = 0;
  private bytes = 0;
  constructor(private maxBytes = 64 * 1024 * 1024, private maxEntries = 8, private ttlMs = 10 * 60 * 1000) {}
  get size() { return this.entries.size; }
  get retainedBytes() { return this.bytes; }
  get(key: object): QuestionImages | undefined {
    const id = this.ids.get(key), entry = id === undefined ? undefined : this.entries.get(id);
    if (!entry || id === undefined) return undefined;
    if (entry.until <= Date.now()) { this.remove(id); return undefined; }
    this.entries.delete(id); this.entries.set(id, entry);
    return entry.value;
  }
  put(key: object, value: QuestionImages): boolean {
    const previous = this.ids.get(key);
    const id = previous !== undefined && this.entries.has(previous) ? previous : ++this.nextId;
    this.remove(id);
    const bytes = stringBytes(value);
    if (bytes > this.maxBytes) return false;
    while (this.entries.size && (this.bytes + bytes > this.maxBytes || this.entries.size >= this.maxEntries)) this.remove(this.entries.keys().next().value!);
    this.ids.set(key, id);
    const timer = setTimeout(() => this.remove(id), this.ttlMs);
    this.entries.set(id, { value, bytes, until: Date.now() + this.ttlMs, timer }); this.bytes += bytes;
    return true;
  }
  alias(from: object, to: object) {
    const id = this.ids.get(from); if (id !== undefined && this.entries.has(id)) this.ids.set(to, id);
  }
  delete(key: object) { const id = this.ids.get(key); if (id !== undefined) this.remove(id); this.ids.delete(key); }
  clear() { for (const id of this.entries.keys()) this.remove(id); this.ids = new WeakMap(); }
  private remove(id: number) {
    const entry = this.entries.get(id); if (!entry) return;
    clearTimeout(entry.timer); this.bytes -= entry.bytes; this.entries.delete(id);
  }
}
function stringBytes(value: unknown): number {
  if (typeof value === "string") return value.length * 2;
  if (!value || typeof value !== "object") return 0;
  return Object.values(value).reduce<number>((sum, item) => sum + stringBytes(item), 0);
}
