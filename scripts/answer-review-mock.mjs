// Browser fixtures simulate review replies separately from answer/extraction
// requests so screenshot assertions keep measuring the original capture.
export function isAnswerReview(payload) {
  return payload.messages?.[0]?.content?.includes("独立复核者") === true;
}
export function consistentAnswerReview(payload) {
  const candidate = JSON.parse(payload.messages.at(-1).content).candidateAnswer;
  if (!candidate?.answerOptionLabels?.length) throw new Error("Review request omitted its candidate answer");
  return { verdict: "consistent", answerOptionLabels: candidate.answerOptionLabels, reason: "Mocked consistency check" };
}
