// Browser fixtures simulate review replies separately from answer/extraction
// requests so screenshot assertions keep measuring the original capture.
export function isAnswerReview(payload) {
  return payload.messages?.[0]?.content?.includes("独立复核者") === true;
}
export function consistentAnswerReview(payload) {
  // Validation feedback is appended after the original candidate on retries.
  const candidate = payload.messages.flatMap(message => {
    if (message.role !== "user" || typeof message.content !== "string") return [];
    try { return JSON.parse(message.content).candidateAnswer ?? []; }
    catch { return []; }
  }).at(-1);
  if (!candidate?.answerOptionLabels?.length) throw new Error("Review request omitted its candidate answer");
  return { verdict: "consistent", answerOptionLabels: candidate.answerOptionLabels, reason: "Mocked consistency check" };
}
