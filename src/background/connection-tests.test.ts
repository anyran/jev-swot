import { beforeEach, describe, expect, it, vi } from "vitest";
import { LlmError, probeModelConnection } from "../core/llm";
import { askJev } from "../core/typesafe";
import { DEFAULT_SETTINGS } from "../shared/types";
import { testModelConnections } from "./connection-tests";

vi.mock("../core/llm", async importOriginal => ({ ...await importOriginal<typeof import("../core/llm")>(), probeModelConnection: vi.fn(), reasoningCompatibilityWarning: vi.fn(() => undefined) }));
vi.mock("../core/typesafe", () => ({ askJev: vi.fn() }));
beforeEach(() => { vi.clearAllMocks(); });
describe("configured model connection checks", () => {
  const settings = { ...DEFAULT_SETTINGS, jev: { endpoint: "not configured", model: "" }, llm: { ...DEFAULT_SETTINGS.llm, vision: "unsupported" as const } };
  it("tests ordinary-model-only settings without calling or validating JEV", async () => {
    vi.mocked(probeModelConnection).mockResolvedValueOnce({ structuredOutputDetected: "supported" });
    const cache = vi.fn();
    const result = await testModelConnections(settings, { llmApiKey: "ordinary-only" }, "data:image/png;base64,AA==", cache);
    expect(result).toContain("普通模型：连接正常");
    expect(result).toContain("JEV：未配置，已跳过");
    expect(result).not.toContain("检测失败");
    expect(askJev).not.toHaveBeenCalled();
    expect(probeModelConnection).toHaveBeenCalledTimes(1);
    expect(cache).toHaveBeenCalledWith(undefined, "supported");
  });
  it("does not turn a plain-text reply into a connection failure", async () => {
    vi.mocked(probeModelConnection).mockResolvedValueOnce({});
    const cache = vi.fn();
    const result = await testModelConnections(settings, { llmApiKey: "key" }, "sample", cache);
    expect(result).toContain("普通模型：连接正常");
    expect(result).toContain("格式未通过检测");
    expect(cache).not.toHaveBeenCalled();
  });
  it("reports unsupported images separately from a successful text connection", async () => {
    vi.mocked(probeModelConnection).mockResolvedValueOnce({ structuredOutputDetected: "unsupported" }).mockRejectedValueOnce(new LlmError("当前模型不支持图像输入。", 415, true));
    const cache = vi.fn();
    const result = await testModelConnections({ ...settings, llm: { ...settings.llm, vision: "auto" } }, { llmApiKey: "key" }, "sample", cache);
    expect(result).toContain("普通模型：连接正常");
    expect(result).toContain("模型不支持，使用本地 OCR");
    expect(result).not.toContain("检测失败");
    expect(cache).toHaveBeenCalledWith("unsupported");
  });
  it("does not send a second image request after authentication or connectivity fails", async () => {
    vi.mocked(probeModelConnection).mockRejectedValueOnce(new LlmError("模型连接失败 (401)"));
    const result = await testModelConnections({ ...settings, llm: { ...settings.llm, vision: "auto" } }, { llmApiKey: "wrong-key" }, "sample", vi.fn());
    expect(result).toContain("401");
    expect(result).toContain("图像输入：已跳过");
    expect(probeModelConnection).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])("only caches image capability after the picture is read correctly: %s", async (visionConfirmed) => {
    vi.mocked(probeModelConnection).mockResolvedValueOnce({ structuredOutputDetected: "supported" }).mockResolvedValueOnce({ visionConfirmed });
    const cache = vi.fn();
    const result = await testModelConnections({ ...settings, llm: { ...settings.llm, vision: "auto" } }, { llmApiKey: "key" }, "sample", cache);
    if (visionConfirmed) {
      expect(result).toContain("已正确读取测试图片");
      expect(cache).toHaveBeenCalledWith("supported", undefined);
    } else {
      expect(result).toContain("尚不能确认识图能力");
      expect(cache).not.toHaveBeenCalledWith("supported", undefined);
    }
  });
  it("tests JEV independently when no ordinary model is configured", async () => {
    vi.mocked(askJev).mockResolvedValueOnce({ mode: "single-distribution", options: [], model: "jev-test" });
    const result = await testModelConnections(DEFAULT_SETTINGS, { typeSafeApiKey: "jev-only" }, "sample", vi.fn());
    expect(result).toContain("JEV：连接正常");
    expect(result).toContain("普通模型：未配置，已跳过");
    expect(probeModelConnection).not.toHaveBeenCalled();
  });
  it("reports missing configurations without network requests", async () => {
    const result = await testModelConnections(settings, {}, "sample", vi.fn());
    expect(result).toContain("请至少填写一个模型");
    expect(probeModelConnection).not.toHaveBeenCalled();
    expect(askJev).not.toHaveBeenCalled();
  });
});
