import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmError, answerWithLlm, answerWithRawText, answerWithVision, parseJsonObject, probeModelConnection, reasoningCompatibilityWarning, recognizeWithVision, streamExplanation, structureOcrText, validateLlmBaseUrl } from "./llm";
import type { ExtractedQuestion, LLMSettings } from "../shared/types";

const settings: LLMSettings = { baseUrl: "https://example.test/v1", model: "model", vision: "auto", structuredOutput: "auto" };
const questionOutput = (overrides: object = {}) => ({ questionType: "single", stem: "q", options: [{ label: "A", text: "x" }, { label: "B", text: "y" }], context: "", visualDependency: false, visualDependencyReason: "", ignoredText: "", stemLineIds: [], optionLineIds: [], ignoredLineIds: [], ...overrides });
const response = (data: object) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify("stem" in data ? questionOutput(data) : data) } }] }), { status: 200 });
function mockCheckedAnswer(answer: object, labels = ["B"]) {
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body as string);
    if (body.messages[0].content.includes("先确定题目边界")) { const { stemLineIds: _stem, optionLineIds: _option, ignoredLineIds: _ignored, ...parsed } = questionOutput(); return response(parsed); }
    return response(body.messages[0].content.includes("独立复核者")
      ? { verdict: "consistent", answerOptionLabels: labels, reason: "答案与题目要求及解析一致。" } : answer);
  }));
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
describe("answer consistency review", () => {
  const question: ExtractedQuestion = {
    source: "dom", questionType: "single", stem: "下列对文学名著的表述，不正确的一项是：",
    options: [
      { id: "option_1", label: "A", text: "《史记》被称为史家之绝唱，无韵之离骚。" },
      { id: "option_2", label: "B", text: "《红楼梦》以贾、王、史、薛四大家族的兴衰为背景。" },
      { id: "option_3", label: "C", text: "《朝花夕拾》是鲁迅唯一的一部散文集。" },
      { id: "option_4", label: "D", text: "《水浒传》塑造了宋江、吴用、林冲、诸葛亮。" }
    ], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: []
  };
  const draft = { answerOptionIds: ["option_4"], explanation: "C 不正确，因为鲁迅还写过《野草》。", knowledgePoints: ["鲁迅作品"], uncertainty: "较低" };
  const corrected = { ...draft, explanation: "D 不正确：诸葛亮是《三国演义》人物。《野草》是散文诗集，不构成 C 的反例。" };
  const consistent = { verdict: "consistent", answerOptionLabels: ["D"], reason: "否定问法应选 D，解析支持 D。" };
  const conflict = { verdict: "inconsistent", answerOptionLabels: ["D"], reason: "答案选 D，解析却否定 C，且混淆散文集和散文诗集。" };
  function sequence(...values: object[]) {
    const mock = vi.fn<(_url: string, init: { body: string; signal: AbortSignal }) => Promise<Response>>(async () => response(values.at(-1)!));
    values.forEach((value) => mock.mockResolvedValueOnce(response(value)));
    vi.stubGlobal("fetch", mock);
    return mock;
  }
  it("caps all reconsideration rounds at one answer-plus-review deadline", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      calls++;
      const value = calls === 2 ? conflict : corrected;
      if (calls <= 2) {
        await new Promise(resolve => setTimeout(resolve, calls === 1 ? 14_000 : 4_000));
        return response(value);
      }
      return new Promise<Response>((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    }));
    const pending = answerWithLlm(question, { ...settings, requestTimeoutSeconds: 15, reviewTimeoutSeconds: 5 }, "secret");
    const assertion = expect(pending).rejects.toThrow(/已发现冲突.*20 秒/);
    await vi.advanceTimersByTimeAsync(20_001);
    await assertion;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("normalizes delimited labels inside arrays without guessing compact words", async () => {
    sequence({ ...corrected, answerOptionIds: ["A、D"] }, { ...consistent, answerOptionLabels: ["D，A"] });
    expect(await answerWithLlm({ ...question, questionType: "multiple" }, settings, "secret")).toMatchObject({ answerLabels: ["A", "D"], consistency: "checked" });
  });
  it("reconsiders a contradictory explanation without forcing the letter to change", async () => {
    const fetchMock = sequence(draft, conflict, corrected, consistent);
    const result = await answerWithLlm(question, settings, "secret");
    expect(result).toMatchObject({ answerLabels: ["D"], explanation: corrected.explanation, consistency: "reconsidered" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies[1].response_format.json_schema.name).toBe("answer_consistency_review");
    expect(JSON.parse(bodies[1].messages[1].content).stem).toContain("不正确");
    expect(bodies[2].messages.at(-1).content).toContain("允许改变全部答案选项");
    expect(bodies[2].messages.at(-1).content).toContain("混淆散文集和散文诗集");
  });
  it("can replace the selected answer as well as the explanation", async () => {
    sequence({ ...draft, answerOptionIds: ["option_3"] }, conflict, corrected, consistent);
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ answerLabels: ["D"], explanation: corrected.explanation });
  });
  it("does not accept a consistent verdict whose independent selection disagrees", async () => {
    sequence({ ...draft, answerOptionIds: ["option_3"] }, consistent, corrected, consistent);
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ answerLabels: ["D"], consistency: "reconsidered" });
  });
  it("checks all multiple-choice selections independent of order", async () => {
    sequence({ ...corrected, answerOptionIds: ["option_1", "option_4"] }, { ...consistent, answerOptionLabels: ["D", "A"] });
    expect(await answerWithLlm({ ...question, questionType: "multiple" }, settings, "secret")).toMatchObject({ answerLabels: ["A", "D"], consistency: "checked" });
  });
  it.each(["inconsistent", "uncertain"])("withholds an answer after a known conflict when reconsideration remains %s", async (verdict) => {
    const mock = sequence(draft, conflict, draft, { ...conflict, verdict }, draft, { ...conflict, verdict }, draft, { ...conflict, verdict });
    await expect(answerWithLlm(question, settings, "secret")).rejects.toMatchObject({ name: "AnswerConsistencyError", retryable: false, message: expect.stringContaining("需复核") });
    expect(mock).toHaveBeenCalledTimes(8);
  });
  it.each([{}, { verdict: "consistent", answerOptionLabels: ["D"] }, { ...consistent, answerOptionLabels: ["Z"] }, { ...consistent, answerOptionLabels: ["C", "D"] }])("retries an invalid review three times before rejecting: %j", async (review) => {
    sequence(corrected, review);
    await expect(answerWithLlm(question, settings, "secret")).rejects.toMatchObject({ name: "LlmOutputError", message: expect.stringContaining("已重试 3 次") });
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it("accepts scalar full-width labels in an otherwise valid review", async () => {
    sequence({ ...corrected, answerOptionIds: "选项Ｄ）" }, { ...consistent, answerOptionLabels: "（Ｄ）" });
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ answerLabels: ["D"], consistency: "checked" });
  });
  it("maps labels to known IDs when a compatible API returns the label field", async () => {
    sequence({ ...corrected, answerOptionIds: undefined, answerOptionLabels: "D" }, consistent);
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ answerOptionIds: ["option_4"], consistency: "checked" });
  });
  it("does not turn uncertainty with a different tentative answer into a confirmed conflict", async () => {
    sequence(corrected, { verdict: "uncertain", answerOptionLabels: ["C"], reason: "图片太模糊，无法核实。" }, corrected).mockResolvedValueOnce(new Response("busy", { status: 503 }));
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ answerLabels: ["D"], consistency: "unverified", reviewWarning: expect.stringContaining("仅供参考") });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it("keeps an explicit conflict blocking even when its other review fields are incomplete", async () => {
    sequence(corrected, { verdict: "inconsistent", reason: "答案与解析矛盾。" });
    await expect(answerWithLlm(question, settings, "secret")).rejects.toThrow("已发现答案与解析存在冲突");
  });
  it("keeps an identified conflict blocking when the second review returns missing fields", async () => {
    sequence(draft, conflict, corrected, {});
    await expect(answerWithLlm(question, settings, "secret")).rejects.toThrow("已发现答案与解析存在冲突");
  });
  it("keeps a clearly marked reference when the review service is temporarily unavailable", async () => {
    sequence(corrected).mockResolvedValueOnce(new Response("busy", { status: 503 }));
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ answerLabels: ["D"], consistency: "unverified", reviewWarning: expect.stringContaining("仅供参考") });
  });
  it("feeds uncertain review back to the model and can recover", async () => {
    const mock = sequence(corrected, { ...consistent, verdict: "uncertain", reason: "无法进一步核实全部细节。" }, corrected, consistent);
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ consistency: "reconsidered" });
    expect(mock).toHaveBeenCalledTimes(4);
  });
  it("does not release an answer after an identified conflict and a subsequent review outage", async () => {
    sequence(draft, conflict, corrected).mockResolvedValueOnce(new Response("busy", { status: 503 }));
    await expect(answerWithLlm(question, settings, "secret")).rejects.toThrow("已发现答案与解析存在冲突");
  });
  it("limits review waiting to twenty seconds and marks the reference instead of opening the editor", async () => {
    vi.useFakeTimers();
    const mock = sequence(corrected);
    mock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }));
    const pending = answerWithLlm(question, settings, "secret");
    await vi.advanceTimersByTimeAsync(20_001);
    expect(await pending).toMatchObject({ answerLabels: ["D"], consistency: "unverified" });
    expect(mock).toHaveBeenCalledTimes(2);
  });
  it("keeps the review deadline active while receiving a stalled JSON response body", async () => {
    vi.useFakeTimers();
    const mock = sequence(corrected);
    mock.mockImplementationOnce(async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"choices":['));
        init.signal.addEventListener("abort", () => controller.error(init.signal.reason), { once: true });
      }
    })));
    const pending = answerWithLlm(question, settings, "secret");
    await vi.advanceTimersByTimeAsync(20_001);
    expect(await pending).toMatchObject({ consistency: "unverified" });
  });
  it("propagates cancellation during review and never starts reconsideration", async () => {
    const controller = new AbortController();
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      calls++;
      if (calls === 1) return response(draft);
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")));
        controller.abort();
      });
    }));
    await expect(answerWithLlm(question, settings, "secret", controller.signal)).rejects.toThrow("已取消");
    expect(calls).toBe(2);
  });
  it("reconsiders OCR and vision answers using their original sources", async () => {
    for (const mode of ["ocr", "vision"]) {
      const mock = sequence(
        { ...draft, answerOptionLabels: ["C"] }, conflict,
        { ...corrected, answerOptionLabels: ["D"] }, consistent
      );
      const result = mode === "ocr" ? await answerWithRawText("原始 OCR 题目", settings, "secret") : await answerWithVision("data:image/png;base64,AA==", settings, "secret");
      expect(result).toMatchObject({ answerLabels: ["D"], consistency: "reconsidered" });
      for (const [, init] of mock.mock.calls) {
        const content = JSON.parse(init.body).messages[1].content;
        if (mode === "ocr") expect(content).toContain("原始 OCR 题目");
        else expect(content.some((part: { image_url?: { url: string } }) => part.image_url?.url === "data:image/png;base64,AA==")).toBe(true);
      }
    }
  });
});
describe("OpenAI-compatible structured output", () => {
  it("waits beyond the old 45-second boundary for a slow model", async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal;
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      requestSignal = init.signal;
      await new Promise(resolve => setTimeout(resolve, 60_000));
      return response({ stem: "slow model result" });
    }));
    const pending = structureOcrText("q", settings, "secret");
    await vi.advanceTimersByTimeAsync(45_001);
    expect(requestSignal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toMatchObject({ stem: "slow model result" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("uses the configured timeout and stops without automatically resending", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    })));
    const pending = expect(structureOcrText("q", { ...settings, requestTimeoutSeconds: 60 }, "secret")).rejects.toMatchObject({ name: "LlmTimeoutError", message: expect.stringContaining("60 秒") });
    await vi.advanceTimersByTimeAsync(60_001);
    await pending;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("accepts DeepSeek-style keepalive lines before a delayed JSON result", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode("\n\n"));
      setTimeout(() => {
        const data = { choices: [{ message: { content: JSON.stringify(questionOutput({ stem: "queued result" })) } }] };
        controller.enqueue(new TextEncoder().encode(JSON.stringify(data)));
        controller.close();
      }, 65_000);
    } }))));
    const pending = structureOcrText("q", settings, "secret");
    await vi.advanceTimersByTimeAsync(65_001);
    expect(await pending).toMatchObject({ stem: "queued result" });
  });
  it("keeps timeout and cancellation active after streamed response headers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(': keep-alive\n\n'));
    } }), { headers: { "content-type": "text/event-stream" } })));
    const pending = expect(streamExplanation({ source: "dom", questionType: "single", stem: "q", options: [], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] }, { mode: "single-distribution", options: [], model: "jev" }, { ...settings, requestTimeoutSeconds: 60 }, "secret", () => {})).rejects.toMatchObject({ name: "LlmTimeoutError" });
    await vi.advanceTimersByTimeAsync(60_001);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const)("sends reasoning effort %s for ordinary model requests", async (reasoningEffort) => {
    mockCheckedAnswer({ answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "低" });
    await answerWithRawText("A. 3 B. 4，哪个是偶数？", { ...settings, reasoningEffort }, "secret");
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body.reasoning_effort).toBe(reasoningEffort);
      expect(body).not.toHaveProperty("temperature");
    }
  });
  it("omits reasoning control in model-default mode", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ stem: "q" })));
    await structureOcrText("q", { ...settings, reasoningEffort: "auto" }, "secret");
    expect(JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string)).not.toHaveProperty("reasoning_effort");
  });
  it("retries an explicitly rejected reasoning parameter once and remembers compatibility for that model", async () => {
    const custom = { ...settings, model: "rejects-effort", reasoningEffort: "none" as const };
    const mock = vi.fn().mockResolvedValueOnce(new Response("Unsupported parameter: reasoning_effort", { status: 400 })).mockImplementation(async () => response({ stem: "q" }));
    vi.stubGlobal("fetch", mock);
    await structureOcrText("q", custom, "secret");
    await structureOcrText("q", custom, "secret");
    const bodies = mock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies[0].reasoning_effort).toBe("none");
    expect(bodies[1]).not.toHaveProperty("reasoning_effort");
    expect(bodies[2]).not.toHaveProperty("reasoning_effort");
    expect(bodies[2]).not.toHaveProperty("temperature");
    expect(reasoningCompatibilityWarning(custom)).toContain("已回退模型默认");
    expect(reasoningCompatibilityWarning({ ...custom, model: "other-model" })).toBeUndefined();
  });
  it("applies thinking level to streamed explanations", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('data: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })));
    await streamExplanation({ source: "dom", questionType: "single", stem: "q", options: [], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] }, { mode: "single-distribution", options: [], model: "jev" }, { ...settings, reasoningEffort: "minimal" }, "secret", () => {});
    expect(JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string)).toMatchObject({ reasoning_effort: "minimal", stream: true });
  });
  it("allows HTTPS providers and local HTTP development endpoints only", () => {
    expect(validateLlmBaseUrl("https://example.test/v1")).toBeUndefined();
    expect(validateLlmBaseUrl("http://localhost:8787/v1")).toBeUndefined();
    expect(validateLlmBaseUrl("http://192.168.1.8:8787/v1")).toContain("HTTPS");
    expect(validateLlmBaseUrl("https://user:pass@example.test/v1")).toContain("账号密码");
  });
  it("parses fenced JSON", () => expect(parseJsonObject("```json\n{\"stem\":\"q\"}\n```")).toMatchObject({ stem: "q" }));
  it("asks the structure model to separate question text from results", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(questionOutput({ questionType: "single", stem: "q", context: "", ignoredText: "正确答案：B；解析：…", options: [{ label: "A", text: "x" }, { label: "B", text: "y" }] })) } }] }), { status: 200 })));
    await structureOcrText("题目\nA. x\nB. y\n正确答案：B\n解析：…", settings, "secret");
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format.json_schema.schema.required).toContain("ignoredText");
    expect(body.messages[0].content).toContain("正确答案");
    expect(body.messages[0].content).toContain("不能放进 stem、options、context");
  });
  it("keeps model-reported excluded OCR text separate from the question", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(questionOutput({ questionType: "single", stem: "q", context: "", ignoredText: "正确答案：B", options: [{ label: "A", text: "x" }, { label: "B", text: "y" }] })) } }] }), { status: 200 })));
    const result = await structureOcrText("q\nA. x\nB. y\n正确答案：B", settings, "secret");
    expect(result.ignoredText).toBe("正确答案：B");
    expect(result.stem).toBe("q");
    expect(result.options).toHaveLength(2);
  });
  it("can answer a confirmed question directly with the ordinary model", async () => {
    mockCheckedAnswer({ answerOptionIds: ["option_2"], explanation: "4 是偶数。", knowledgePoints: ["偶数可被 2 整除"], uncertainty: "题干信息充分。" });
    const result = await answerWithLlm({ source: "dom", questionType: "single", stem: "哪个数字是偶数？", options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] }, settings, "secret");
    expect(result).toMatchObject({ answerOptionIds: ["option_2"], answerLabels: ["B"], explanation: "4 是偶数。", structuredOutputDetected: "supported" });
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format.json_schema.name).toBe("direct_answer");
  });
  it("lets a vision model answer first and keeps question extraction available for details", async () => {
    mockCheckedAnswer({ answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: ["偶数"], uncertainty: "题干信息充分。" });
    const result = await answerWithVision("data:image/png;base64,AA==", settings, "secret");
    expect(result.answerOptionLabels).toEqual(["B"]);
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format.json_schema.name).toBe("vision_direct_answer");
    expect(body.messages[1].content.some((part: { type: string }) => part.type === "image_url")).toBe(true);
  });
  it("sends every long-question tile in one vision request and reuses them for details", async () => {
    mockCheckedAnswer({ answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: [], uncertainty: "清晰" });
    const images = [
      { imageDataUrl: "data:image/png;base64,AA==", rect: { x: 0, y: 0, width: 800, height: 1600 } },
      { imageDataUrl: "data:image/png;base64,BB==", rect: { x: 0, y: 1440, width: 800, height: 1600 } }
    ];
    await answerWithVision(images, settings, "secret");
    await recognizeWithVision(images, settings, "secret");
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      const body = JSON.parse((init as RequestInit).body as string);
      const content = body.messages[1].content;
      expect(content.filter((part: { type: string }) => part.type === "image_url").map((part: { image_url: object }) => part.image_url)).toEqual(images.map((image) => ({ url: image.imageDataUrl, detail: "high" })));
      expect(content[0].text).toContain("同一道题");
      expect(content[0].text).toContain("重叠内容只计一次");
      expect(content[0].text).toContain("缩进和标点");
    }
  });
  it("can answer from raw OCR text without inventing a prior split", async () => {
    mockCheckedAnswer({ answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: ["偶数"], uncertainty: "OCR 清晰。" });
    const result = await answerWithRawText("Which number is even?\nA. 3\nB. 4", settings, "secret");
    expect(result).toMatchObject({ answerLabels: ["B"], answerOptionIds: [], explanation: "4 是偶数。" });
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format.json_schema.name).toBe("raw_text_answer");
    expect(body.messages[0].content).toContain("原始题目文字");
  });
  it("rejects a direct answer that references an unknown option", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answerOptionIds: ["option_9"], explanation: "不可靠", knowledgePoints: [], uncertainty: "不确定" }) } }] }), { status: 200 })));
    await expect(answerWithLlm({ source: "dom", questionType: "single", stem: "q", options: [{ id: "option_1", label: "A", text: "x" }, { id: "option_2", label: "B", text: "y" }], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] }, settings, "secret")).rejects.toThrow("不存在的选项");
  });
  it("falls back from json_schema to json_object", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("unsupported response_format json_schema", { status: 400 })).mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(questionOutput({ questionType: "single", stem: "q", context: "", options: [{ label: "A", text: "x" }, { label: "B", text: "y" }] })) } }] }), { status: 200 })));
    const result = await structureOcrText("q A.x B.y", settings, "secret");
    expect(result.stem).toBe("q"); expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("falls back from json_schema on a provider's 422 schema rejection", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("json_schema is not supported", { status: 422 })).mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(questionOutput({ questionType: "single", stem: "q", context: "", options: [{ label: "A", text: "x" }, { label: "B", text: "y" }] })) } }] }), { status: 200 })));
    const result = await structureOcrText("q A.x B.y", settings, "secret");
    expect(result.stem).toBe("q"); expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("sends OCR text-box coordinates to the structure model", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(questionOutput({ stemLineIds: ["line_1"], optionLineIds: ["line_2", "line_3"] }))));
    await structureOcrText("q\nA. x\nB. y", settings, "secret", undefined, [
      { x: 1, y: 2, width: 20, height: 8, text: "q", confidence: .9 },
      { x: 1, y: 22, width: 20, height: 8, text: "A. x", confidence: .9 },
      { x: 1, y: 42, width: 20, height: 8, text: "B. y", confidence: .9 }
    ]);
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(JSON.parse(body.messages[1].content).boxes[0]).toMatchObject({ text: "q", x: 1, y: 2 });
  });
  it("rejects non-JSON text", () => expect(() => parseJsonObject("no object here")).toThrow(LlmError));
  it("decodes streamed explanation chunks", async () => {
    const body = 'data: {"choices":[{"delta":{"content":"答案"}}]}\n\ndata: {"choices":[{"delta":{"content":"是 B"}}]}\n\ndata: [DONE]\n\n';
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })));
    const chunks: string[] = [];
    const result = await streamExplanation({ source: "dom", questionType: "single", stem: "q", options: [], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] }, { mode: "single-distribution", options: [], model: "jev" }, settings, "secret", (chunk) => chunks.push(chunk));
    expect(result).toBe("答案是 B"); expect(chunks).toEqual(["答案", "是 B"]);
  });
  it("flushes an SSE data line that has no trailing newline", async () => {
    const body = 'data: {"choices":[{"delta":{"content":"最后一段"}}]}';
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })));
    const chunks: string[] = [];
    const result = await streamExplanation({ source: "dom", questionType: "single", stem: "q", options: [], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] }, { mode: "single-distribution", options: [], model: "jev" }, settings, "secret", (chunk) => chunks.push(chunk));
    expect(result).toBe("最后一段"); expect(chunks).toEqual(["最后一段"]);
  });
  it("classifies an image rejection as unsupported vision", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("image_url is not supported", { status: 400 })));
    await expect(recognizeWithVision("data:image/png;base64,AA==", settings, "secret")).rejects.toMatchObject({ unsupportedVision: true, retryable: false });
  });
  it("redacts an API key from provider error details", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Authorization: Bearer secret; token=secret", { status: 500 })));
    await expect(structureOcrText("q", settings, "secret")).rejects.toThrow(/\[redacted\]/);
    await expect(structureOcrText("q", settings, "secret")).rejects.not.toThrow(/secret/);
  });
  it("classifies an OpenAI-compatible 415 image rejection as unsupported vision", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("content type image_url is unsupported", { status: 415 })));
    await expect(recognizeWithVision("data:image/png;base64,AA==", settings, "secret")).rejects.toMatchObject({ unsupportedVision: true, retryable: false });
  });
  it("classifies a provider's invalid image input response as unsupported vision", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("invalid image input for this model", { status: 400 })));
    await expect(recognizeWithVision("data:image/png;base64,AA==", settings, "secret")).rejects.toMatchObject({ unsupportedVision: true, retryable: false });
  });
  it("does not cache an empty 400 response as unsupported vision", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 400 })));
    await expect(recognizeWithVision("data:image/png;base64,AA==", settings, "secret")).rejects.toMatchObject({ unsupportedVision: false });
  });
  it("keeps a transient vision 429 retryable instead of marking the model unsupported", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 429 })));
    await expect(recognizeWithVision("data:image/png;base64,AA==", settings, "secret")).rejects.toMatchObject({ unsupportedVision: false, retryable: true, status: 429 });
  });
  it("keeps network failures retryable for the vision fallback path", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    await expect(recognizeWithVision("data:image/png;base64,AA==", settings, "secret")).rejects.toMatchObject({ unsupportedVision: false, retryable: true });
  });
  it("does not retry when the caller already cancelled", async () => {
    const controller = new AbortController(); controller.abort();
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    await expect(structureOcrText("ignored", settings, "secret", controller.signal)).rejects.toMatchObject({ retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("omits page geometry from explanation requests", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "解析" } }] }), { status: 200 })));
    await (await import("./llm")).explainAnswer({ source: "dom", questionType: "single", stem: "q", options: [{ id: "option_1", label: "A", text: "x", sourceRect: { x: 1, y: 2, width: 3, height: 4 } }], sourceRect: { x: 10, y: 20, width: 30, height: 40 }, recognitionConfidence: 1, warnings: [] }, { mode: "single-distribution", options: [], model: "jev" }, settings, "secret");
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body.messages[1].content).not.toContain("sourceRect");
  });
});


describe("minimal connection probes", () => {
  it("accepts a normal reply without requiring question/OCR fields", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ answer: "4" })));
    expect(await probeModelConnection(settings, "secret")).toEqual({ structuredOutputDetected: "supported" });
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format.json_schema.schema.required).toEqual(["answer"]);
    expect(body.response_format.json_schema.schema.required).not.toContain("ignoredText");
  });
  it("keeps plain-text connectivity separate from JSON capability", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "4" } }] }))));
    expect(await probeModelConnection(settings, "secret")).toEqual({});
  });
  it("negotiates rejected output formats without misclassifying image support", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("response_format json_schema is not supported", { status: 400 })).mockResolvedValueOnce(response({ answer: "4" })));
    expect(await probeModelConnection(settings, "secret", "data:image/png;base64,AA==")).toEqual({ structuredOutputDetected: "unsupported", visionConfirmed: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("rejects an actual image-capability failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("image input unsupported", { status: 415 })));
    await expect(probeModelConnection(settings, "secret", "data:image/png;base64,AA==")).rejects.toMatchObject({ unsupportedVision: true });
  });
  it("does not confirm vision when an API accepts but ignores the image", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ answer: "无法读取图片" })));
    expect(await probeModelConnection(settings, "secret", "data:image/png;base64,AA==")).toMatchObject({ visionConfirmed: false });
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body.messages[0].content).not.toContain('"4"');
    expect(body.messages[1].content[0].text).not.toContain("2 + 2");
  });
  it("rejects empty replies or unrelated successful HTTP payloads", async () => {
    for (const envelope of [null, { choices: [{ message: { content: "" } }] }, { message: "proxy is online" }]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(envelope))));
      await expect(probeModelConnection(settings, "secret")).rejects.toThrow("空回复");
    }
  });
  it("preserves authentication errors without exposing provider-reflected API keys", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("invalid key secret", { status: 401 })));
    await expect(probeModelConnection(settings, "secret")).rejects.toThrow("401");
    await expect(probeModelConnection(settings, "secret")).rejects.not.toThrow("secret");
  });
});

describe("compatible provider output recovery", () => {
  const answer = { answerOptionLabels: ["B"], explanation: "4 是偶数。", knowledgePoints: ["偶数"], uncertainty: "较低" };
  const review = { verdict: "consistent", answerOptionLabels: ["B"], reason: "答案与解析一致。" };
  const raw = (content: string, finishReason = "stop") => new Response(JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content } }] }));
  it("retains schema and examples in every JSON-object/plain-text fallback and review", async () => {
    const mock = vi.fn()
      .mockResolvedValueOnce(new Response("This model does not support response_format json_schema", { status: 400 }))
      .mockResolvedValueOnce(response(answer))
      .mockResolvedValueOnce(response(review));
    vi.stubGlobal("fetch", mock);
    expect(await answerWithVision("data:image/png;base64,AA==", settings, "secret")).toMatchObject({ answerLabels: ["B"], consistency: "checked", structuredOutputDetected: "unsupported" });
    const bodies = mock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies.map((body) => body.response_format.type)).toEqual(["json_schema", "json_object", "json_object"]);
    for (const body of bodies) {
      expect(body.messages[0].content).toContain('"answerOptionLabels"');
      expect(body.messages[0].content).toContain("格式示例");
    }
    expect(bodies[2].messages[0].content).toContain('"verdict"');
    expect(bodies[2].messages[0].content).toContain('"reason"');
  });
  it("preserves the contract after both response formats are rejected", async () => {
    const mock = vi.fn()
      .mockResolvedValueOnce(new Response("unsupported json_schema", { status: 422 }))
      .mockResolvedValueOnce(new Response("response_format unsupported", { status: 400 }))
      .mockResolvedValueOnce(response({ stem: "q" }));
    vi.stubGlobal("fetch", mock);
    expect(await structureOcrText("q", settings, "secret")).toMatchObject({ stem: "q", structuredOutputDetected: "unsupported" });
    const body = JSON.parse(mock.mock.calls[2][1].body);
    expect(body).not.toHaveProperty("response_format");
    expect(body.messages[0].content).toContain('"optionLineIds"');
    expect(body.messages[0].content).toContain('"ignoredText"');
  });
  it("ignores MiniMax thinking containing JSON and reads only the final answer", async () => {
    const mock = vi.fn()
      .mockResolvedValueOnce(raw(`<think>先考虑 {"answerOptionLabels":["A"]}，但还未得出结论。</think>\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``))
      .mockResolvedValueOnce(raw(`<think>{"verdict":"inconsistent"}</think>\n${JSON.stringify(review)}`));
    vi.stubGlobal("fetch", mock);
    expect(await answerWithRawText("哪个是偶数？ A.3 B.4", settings, "secret")).toMatchObject({ answerLabels: ["B"], consistency: "checked" });
    expect(mock).toHaveBeenCalledTimes(2);
  });
  it("repairs malformed output once using the same source and field contract", async () => {
    const mock = vi.fn().mockResolvedValueOnce(raw('{"answerOptionLabels":["B"],}')).mockResolvedValueOnce(response(answer)).mockResolvedValueOnce(response(review));
    vi.stubGlobal("fetch", mock);
    expect(await answerWithVision("data:image/png;base64,AA==", settings, "secret")).toMatchObject({ consistency: "checked" });
    const repair = JSON.parse(mock.mock.calls[1][1].body);
    expect(repair.messages[1].content.some((part: { image_url?: { url: string } }) => part.image_url?.url === "data:image/png;base64,AA==")).toBe(true);
    expect(repair.messages.at(-1).content).toContain("不要重新解题");
    expect(mock).toHaveBeenCalledTimes(3);
  });
  it("rejects an unreadable review after three feedback retries", async () => {
    const mock = vi.fn(async () => raw("仍然无法输出JSON")).mockResolvedValueOnce(response(answer)).mockResolvedValueOnce(raw("无法输出JSON"));
    vi.stubGlobal("fetch", mock);
    await expect(answerWithRawText("哪个是偶数？ A.3 B.4", settings, "secret")).rejects.toThrow("已重试 3 次");
    expect(mock).toHaveBeenCalledTimes(5);
  });
  it("normalizes separated labels", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response({ ...answer, answerOptionLabels: "Ａ、Ｂ" })).mockResolvedValueOnce(response({ ...review, answerOptionLabels: ["B", "A"] })));
    expect(await answerWithRawText("选择所有偶数 A.2 B.4 C.3", settings, "secret")).toMatchObject({ answerLabels: ["A", "B"], consistency: "checked" });
  });
  it.each(["vision", "ocr"])("repairs option text into letters before displaying an unnumbered %s answer", async (mode) => {
    const mock = vi.fn()
      .mockResolvedValueOnce(response({ ...answer, answerOptionLabels: ["print(a, b)"] }))
      .mockResolvedValueOnce(response({ ...answer, answerOptionLabels: ["A"] }))
      .mockResolvedValueOnce(response({ ...review, answerOptionLabels: ["A"] }));
    vi.stubGlobal("fetch", mock);
    const result = mode === "vision"
      ? await answerWithVision("data:image/png;base64,AA==", settings, "secret")
      : await answerWithRawText("请选择代码\nprint(a, b)\nprint(b, a)", settings, "secret");
    expect(result).toMatchObject({ answerLabels: ["A"], consistency: "checked" });
    const bodies = mock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies[1].messages.at(-1).content).toContain("不能返回选项全文");
    expect(bodies[0].messages[0].content).toContain("补 A、B、C、D");
    expect(bodies[2].messages[0].content).toContain("补 A、B、C、D");
    expect(mock).toHaveBeenCalledTimes(3);
  });
  it("stops after the retry budget when the model keeps returning option text", async () => {
    const mock = vi.fn(async () => response({ ...answer, answerOptionLabels: ["print(a, b)"] }));
    vi.stubGlobal("fetch", mock);
    await expect(answerWithRawText("请选择代码\nprint(a, b)\nprint(b, a)", settings, "secret")).rejects.toThrow("不能返回选项全文");
    expect(mock).toHaveBeenCalledTimes(4);
  });
  it("feeds truncation back three times and then stops", async () => {
    const mock = vi.fn(async () => raw('{"answerOptionLabels":', "length"));
    vi.stubGlobal("fetch", mock);
    await expect(answerWithVision("data:image/png;base64,AA==", settings, "secret")).rejects.toThrow("被截断");
    expect(mock).toHaveBeenCalledTimes(4);
  });
  it("parses nested objects and braces inside strings", () => {
    expect(parseJsonObject('结果：{"stem":"if (x) { return \\\"}\\\"; }", "extra":{"x":1}}')).toMatchObject({ extra: { x: 1 } });
    expect(parseJsonObject('{"stem":"<think>这是题目代码</think>"}')).toEqual({ stem: "<think>这是题目代码</think>" });
  });
  it.each(['<think>{"stem":"思考中的对象"}', '{"stem":"q"} {"stem":"other"}', '[{"stem":"q"}]', 'null'])("rejects ambiguous or non-final JSON: %s", (content) => {
    expect(() => parseJsonObject(content)).toThrow(LlmError);
  });
});

describe("bounded generate/validate/feedback loop", () => {
  const question: ExtractedQuestion = { source: "dom", questionType: "single", stem: "哪个是偶数？", options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }], sourceRect: { x: 0, y: 0, width: 10, height: 10 }, recognitionConfidence: 1, warnings: [] };
  const answer = { answerOptionIds: ["option_2"], explanation: "4 是偶数。", knowledgePoints: ["偶数"], uncertainty: "低" };
  const review = { verdict: "consistent", answerOptionLabels: ["B"], reason: "答案与解析一致。" };
  const conflict = { ...review, verdict: "inconsistent", reason: "答案与解析存在具体矛盾，需要重新检查。" };
  const raw = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  const bodies = () => vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(init!.body as string));
  it("can recover on the third retry and feeds each concrete error back", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(raw("不是JSON"))
      .mockResolvedValueOnce(response({ ...answer, answerOptionIds: ["option_9"] }))
      .mockResolvedValueOnce(response({ ...answer, explanation: " " }))
      .mockResolvedValueOnce(response(answer))
      .mockResolvedValueOnce(response(review)));
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ answerLabels: ["B"], consistency: "checked" });
    const requests = bodies();
    expect(requests).toHaveLength(5);
    const feedback = requests.slice(1, 4).map(body => JSON.parse(body.messages.at(-1).content));
    expect(feedback.map(item => item.retry)).toEqual([1, 2, 3]);
    expect(feedback[0].validationErrors.join()).toContain("JSON");
    expect(feedback[1].validationErrors.join()).toContain("不存在的选项");
    expect(feedback[2].validationErrors.join()).toContain("explanation");
    for (const request of requests) expect(JSON.parse(request.messages[1].content).stem).toBe(question.stem);
  });
  it.each([
    {},
    { answerOptionIds: ["option_2"], explanation: 42, knowledgePoints: [], uncertainty: "低" },
    { ...answer, answerOptionIds: [] },
    { ...answer, answerOptionIds: ["option_1", "option_2"] },
    { ...answer, knowledgePoints: "不是数组" }
  ])("stops after the initial output and three invalid regenerations: %j", async invalid => {
    vi.stubGlobal("fetch", vi.fn(async () => response(invalid)));
    await expect(answerWithLlm(question, settings, "secret")).rejects.toMatchObject({ name: "LlmOutputError", retryable: false, message: expect.stringContaining("已重试 3 次") });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(bodies().some(body => body.messages[0].content.includes("独立复核者"))).toBe(false);
  });
  it("can resolve consistency on the third regeneration and reviews it again", async () => {
    const mock = vi.fn();
    for (let attempt = 0; attempt < 4; attempt++) mock.mockResolvedValueOnce(response(answer)).mockResolvedValueOnce(response(attempt === 3 ? review : conflict));
    vi.stubGlobal("fetch", mock);
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ consistency: "reconsidered", answerLabels: ["B"] });
    expect(mock).toHaveBeenCalledTimes(8);
    const feedback = bodies().filter(body => body.messages.some((message: { role: string }) => message.role === "assistant"));
    expect(feedback.map(body => JSON.parse(body.messages.at(-1).content).retry)).toEqual([1, 2, 3]);
  });
  it("shares the retry budget across syntax, answer mapping, and consistency failures", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(raw("invalid JSON"))
      .mockResolvedValueOnce(response(answer))
      .mockResolvedValueOnce(response(conflict))
      .mockResolvedValueOnce(response({ ...answer, answerOptionIds: ["option_9"] }))
      .mockResolvedValueOnce(response(answer))
      .mockResolvedValueOnce(response(conflict)));
    await expect(answerWithLlm(question, settings, "secret")).rejects.toMatchObject({ name: "AnswerConsistencyError", message: expect.stringContaining("已重试 3 次") });
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it("repairs missing review fields before accepting the answer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response(answer)).mockResolvedValueOnce(response({ ...review, reason: undefined })).mockResolvedValueOnce(response(review)));
    expect(await answerWithLlm(question, settings, "secret")).toMatchObject({ consistency: "checked" });
    expect(JSON.parse(bodies()[2].messages.at(-1).content).validationErrors.join()).toContain("reason");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("keeps a conflict blocking if malformed review feedback is followed by an outage", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response(answer)).mockResolvedValueOnce(response({ verdict: "inconsistent", reason: "明确矛盾" })).mockResolvedValueOnce(new Response("busy", { status: 503 })));
    await expect(answerWithLlm(question, settings, "secret")).rejects.toThrow("已发现答案与解析存在冲突");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("cancels during feedback regeneration without using the remaining attempts", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(raw("invalid JSON")).mockImplementationOnce(async () => { controller.abort(); throw new DOMException("cancelled", "AbortError"); }));
    await expect(answerWithLlm(question, settings, "secret", controller.signal)).rejects.toThrow("已取消");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("keeps the original deadline across validation retries", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(raw("invalid JSON")), 10_000))).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }))));
    const pending = expect(answerWithLlm(question, { ...settings, requestTimeoutSeconds: 15 }, "secret")).rejects.toMatchObject({ name: "LlmTimeoutError", message: expect.stringContaining("15 秒") });
    await vi.advanceTimersByTimeAsync(15_001);
    await pending;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not turn authentication failure into a validation retry", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("invalid key", { status: 401 })));
    await expect(answerWithLlm(question, settings, "secret")).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("feeds OCR evidence and duplicate option labels back before accepting structure", async () => {
    const boxes = ["q", "A. x", "B. y"].map((text, index) => ({ x: 0, y: index * 20, width: 100, height: 10, text, confidence: .9 }));
    const valid = questionOutput({ stemLineIds: ["line_1"], optionLineIds: ["line_2", "line_3"] });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response({ ...valid, optionLineIds: ["line_2", "line_404"] }))
      .mockResolvedValueOnce(response({ ...valid, options: [{ label: "A", text: "x" }, { label: "A", text: "y" }] }))
      .mockResolvedValueOnce(response(valid)));
    expect(await structureOcrText("q\nA. x\nB. y", settings, "secret", undefined, boxes)).toMatchObject({ optionLineIds: ["line_2", "line_3"] });
    expect(bodies()[1].messages.at(-1).content).toContain("line_404");
    expect(bodies()[2].messages.at(-1).content).toContain("选项标签重复");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("reuses every authorized image tile during structure feedback", async () => {
    const images = [{ imageDataUrl: "data:image/png;base64,AA==", rect: question.sourceRect }, { imageDataUrl: "data:image/png;base64,BB==", rect: { ...question.sourceRect, y: 8 } }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response(questionOutput({ visualDependency: true, context: "" }))).mockResolvedValueOnce(response(questionOutput({ visualDependency: true, context: "三角形三边分别为3、4、5。" }))));
    expect(await recognizeWithVision(images, settings, "secret")).toMatchObject({ visualDependency: true });
    for (const body of bodies()) expect(body.messages[1].content.filter((part: { type: string }) => part.type === "image_url").map((part: { image_url: { url: string } }) => part.image_url.url)).toEqual(images.map(image => image.imageDataUrl));
    expect(bodies()[1].messages.at(-1).content).toContain("context");
  });
});

describe("exhausted model budgets", () => {
  it("does not report a fictitious zero or one second wait limit", async () => {
    const { LlmTimeoutError } = await import("./llm");
    expect(new LlmTimeoutError(0).message).toContain("总等待预算已耗尽");
    expect(new LlmTimeoutError(-1).message).not.toMatch(/上限 [01] 秒/);
    expect(new LlmTimeoutError(15_000).message).toContain("15 秒");
  });
});
