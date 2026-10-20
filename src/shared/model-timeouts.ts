import type { LLMSettings } from "./types";

export function timeoutSeconds(value: unknown, fallback: number, minimum: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(Math.min(600, Math.max(minimum, value))) : fallback;
}

export function modelRequestTimeoutMs(settings: LLMSettings): number {
  return timeoutSeconds(settings.requestTimeoutSeconds, 180, 15) * 1000;
}

export function modelReviewTimeoutMs(settings: LLMSettings): number {
  return timeoutSeconds(settings.reviewTimeoutSeconds, 20, 5) * 1000;
}
