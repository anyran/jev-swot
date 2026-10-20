import { LlmError, probeModelConnection, reasoningCompatibilityWarning } from "../core/llm";
import { askJev } from "../core/typesafe";
import type { ExtractedQuestion, PersistentSettings, StoredSecrets } from "../shared/types";

type CacheDetection = (vision?: "supported" | "unsupported", structured?: "supported" | "unsupported") => Promise<void>;
const detail = (error: unknown) => (error instanceof Error ? error.message : "未知错误").replace(/[\r\n]+/g, " ").slice(0, 240);

export async function testModelConnections(settings: PersistentSettings, secrets: StoredSecrets, imageDataUrl: string, cacheDetection: CacheDetection): Promise<string> {
  const results: string[] = [];
  if (secrets.llmApiKey?.trim()) {
    let connected = false;
    try {
      const text = await probeModelConnection(settings.llm, secrets.llmApiKey);
      connected = true;
      results.push(`普通模型：连接正常（${settings.llm.model}）`);
      results.push(text.structuredOutputDetected === "supported" ? "结构化输出：支持 JSON Schema" : text.structuredOutputDetected === "unsupported" ? "结构化输出：使用 JSON 兼容格式" : "结构化输出：本次格式未通过检测，但接口连接正常");
      if (text.structuredOutputDetected) await cacheDetection(undefined, text.structuredOutputDetected);
    } catch (error) { results.push(`普通模型：检测失败（${detail(error)}）`); }
    if (!connected) results.push("图像输入：已跳过，普通模型连接尚未通过");
    else if (settings.llm.vision === "unsupported") results.push("图像输入：按设置禁用，使用本地 OCR");
    else {
      try {
        const vision = await probeModelConnection(settings.llm, secrets.llmApiKey, imageDataUrl);
        if (vision.visionConfirmed) {
          await cacheDetection("supported", vision.structuredOutputDetected);
          results.push("图像输入：已正确读取测试图片");
        } else results.push("图像输入：请求成功，但未正确读出测试图片，尚不能确认识图能力；可选择本地 OCR");
        if (!vision.structuredOutputDetected) results.push("图像输出格式：尚未确认，不影响普通文本连接");
      } catch (error) {
        if (error instanceof LlmError && error.unsupportedVision) {
          await cacheDetection("unsupported");
          results.push("图像输入：模型不支持，使用本地 OCR；普通文本连接正常");
        } else results.push(`图像输入：本次检测未通过（${detail(error)}）；普通文本连接正常`);
      }
    }
  } else results.push("普通模型：未配置，已跳过");

  if (secrets.typeSafeApiKey?.trim()) {
    const probe: ExtractedQuestion = { source: "user-edited", questionType: "single", stem: "2 + 2 等于多少？", options: [{ id: "option_1", label: "A", text: "3" }, { id: "option_2", label: "B", text: "4" }], sourceRect: { x: 0, y: 0, width: 1, height: 1 }, recognitionConfidence: 1, warnings: [] };
    try { const answer = await askJev(probe, secrets.typeSafeApiKey, undefined, settings.jev); results.push(`JEV：连接正常（${answer.model}）`); }
    catch (error) { results.push(`JEV：检测失败（${detail(error)}）`); }
  } else results.push("JEV：未配置，已跳过（不影响普通模型使用）");

  const warning = reasoningCompatibilityWarning(settings.llm);
  if (warning && secrets.llmApiKey) results.push(warning);
  if (!secrets.llmApiKey?.trim() && !secrets.typeSafeApiKey?.trim()) results.push("请至少填写一个模型的 API Key 后再测试。");
  return results.join("\n");
}
