/** Temporary screenshots are bounded by both retained string bytes and count.
 * UTF-16 accounting is conservative; this is not a process heap limit. */
export class DetailCache<T> {
  private entries = new Map<string, { value: T; bytes: number; expiresAt: number; timer: ReturnType<typeof setTimeout> }>();
  private bytes = 0;
  constructor(private maxBytes = 64 * 1024 * 1024, private maxEntries = 8, private ttlMs = 10 * 60 * 1000) {}

  add(value: T): string {
    const token = crypto.randomUUID();
    const bytes = retainedStringBytes(value);
    // An oversized entry still gets a token so the UI can explain eviction.
    if (bytes > this.maxBytes) return token;
    while (this.entries.size && (this.bytes + bytes > this.maxBytes || this.entries.size >= this.maxEntries)) {
      this.delete(this.entries.keys().next().value!);
    }
    const timer = setTimeout(() => this.delete(token), this.ttlMs);
    this.entries.set(token, { value, bytes, expiresAt: Date.now() + this.ttlMs, timer });
    this.bytes += bytes;
    return token;
  }

  get(token: string): T | undefined {
    const entry = this.entries.get(token);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) { this.delete(token); return undefined; }
    this.entries.delete(token);
    this.entries.set(token, entry);
    return entry.value;
  }

  delete(token: string): void {
    const entry = this.entries.get(token);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.bytes;
    this.entries.delete(token);
  }

  clear(): void { for (const token of this.entries.keys()) this.delete(token); }
}

function retainedStringBytes(value: unknown): number {
  if (typeof value === "string") return value.length * 2;
  if (!value || typeof value !== "object") return 0;
  return Object.values(value).reduce<number>((sum, item) => sum + retainedStringBytes(item), 0);
}
