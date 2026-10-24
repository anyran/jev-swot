export type QuestionType = "single" | "multiple" | "unknown";
export type QuestionSource = "dom" | "vision" | "local-ocr" | "user-edited";
export type RecognitionWarning =
  | "LOW_OCR_CONFIDENCE"
  | "POSSIBLE_FORMULA"
  | "POSSIBLE_DIAGRAM"
  | "INCOMPLETE_OPTIONS"
  | "VISION_MODEL_REQUIRED"
  | "VISION_MODEL_UNSUPPORTED"
  | "VISION_SERVICE_UNAVAILABLE"
  | "DOM_OCR_CONFLICT"
  | "STRUCTURE_REVIEW_REQUIRED";

export interface DOMRectLike { x: number; y: number; width: number; height: number }
export interface VisionImage { imageDataUrl: string; rect: DOMRectLike }
export interface ScrollCapturePiece { imageDataUrl: string; sourceRect: DOMRectLike; targetRect: DOMRectLike }

export interface OcrTextBox extends DOMRectLike { text: string; confidence: number }
export interface RecognitionPreview { imageDataUrl: string; width: number; height: number; boxes: OcrTextBox[]; excludedText?: string }
export interface QuestionOption { id: string; label: string; text: string; confidence?: number; sourceRect?: DOMRectLike; sourceRects?: DOMRectLike[] }
export interface ExtractedQuestion {
  source: QuestionSource;
  questionType: QuestionType;
  stem: string;
  options: QuestionOption[];
  context?: string;
  sourceRect: DOMRectLike;
  coordinateSpace?: "document";
  sourceClipRect?: DOMRectLike;
  recognitionConfidence: number;
  warnings: RecognitionWarning[];
  visualDependency?: boolean;
  visualDependencyReason?: string;
}
export interface ProbabilityResult {
  mode: "single-distribution" | "independent-selection";
  options: Array<{ id: string; label: string; probability: number }>;
  confidence?: number;
  model: string;
}
export interface DirectAnswerResult {
  answerOptionIds: string[];
  answerLabels: string[];
  explanation: string;
  knowledgePoints: string[];
  uncertainty: string;
  model: string;
  structuredOutputDetected?: Exclude<Capability, "auto">;
  consistency?: "checked" | "reconsidered" | "unverified";
  reviewWarning?: string;
}
export type Capability = "auto" | "supported" | "unsupported";
export const REASONING_EFFORTS = ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];
export interface LLMSettings {
  baseUrl: string;
  model: string;
  vision: Capability;
  structuredOutput: Capability;
  reasoningEffort?: ReasoningEffort;
  requestTimeoutSeconds?: number;
  reviewTimeoutSeconds?: number;
}
export interface JevSettings {
  endpoint: string;
  model: string;
  requestTimeoutSeconds?: number;
}
export interface HintStyle {
  fontSize: number;
  opacity: number;
  color: string;
}
export interface PersistentSettings {
  jev: JevSettings;
  llm: LLMSettings;
  hintStyle: HintStyle;
  ocrThreshold: number;
  useWebGpu: boolean;
  confirmVisionUpload: boolean;
  disabledHosts: string[];
}
/** Credentials and cached capability results persisted locally; typeSafeApiKey is retained as a legacy field name for any JEV API key. */
export interface StoredSecrets { typeSafeApiKey?: string; llmApiKey?: string; visionDetected?: Capability; structuredOutputDetected?: Capability; capabilityKey?: string }

export type WorkerRequest =
  | { type: "ANALYZE"; requestId: string; question: ExtractedQuestion; screenshot?: string; screenshotTiles?: VisionImage[]; screenshotRect?: DOMRectLike; devicePixelRatio?: number; visionConsent?: "allow" | "deny"; rememberVisionConsent?: boolean; captureAuthorized: boolean }
  | { type: "START_TOP_PAGE_SCAN" }
  | { type: "DIRECT_ANSWER"; requestId: string; question: ExtractedQuestion }
  | { type: "LOAD_DETAILS"; requestId: string; detailToken: string }
  | { type: "CANCEL"; requestId: string }
  | { type: "OCR"; requestId?: string; imageDataUrl: string; tiles?: VisionImage[]; rect: DOMRectLike; devicePixelRatio: number; useWebGpu?: boolean }
  | { type: "CANCEL_OCR"; requestId: string }
  | { type: "CROP_IMAGE"; imageDataUrl: string; rect: DOMRectLike; devicePixelRatio: number }
  | { type: "STITCH_SCROLL_CAPTURE"; pieces: ScrollCapturePiece[]; width: number; height: number; viewportWidth: number }
  | { type: "STITCH_SCROLL_IMAGES"; pieces: ScrollCapturePiece[]; width: number; height: number; viewportWidth: number }
  | { type: "RELEASE_OCR" }
  | { type: "TEST_CONNECTIONS"; imageDataUrl: string }
  | { type: "CAPTURE_VISIBLE_TAB" }
  | { type: "GET_SETTINGS" }
  | { type: "REVOKE_VISION_SITE"; origin: string }
  | { type: "CLEAR_SESSION" }
  | { type: "CLEAR_API_KEYS" };

export type AnalysisProgressStage = "capture" | "vision" | "ocr-loading" | "ocr-running" | "jev" | "details-vision" | "details-ocr";
export type RuntimeProgressMessage = { type: "ANALYZE_PROGRESS"; requestId: string; stage: AnalysisProgressStage; message: string };

export type WorkerResponse =
  | { ok: true; question?: ExtractedQuestion; probability?: ProbabilityResult; directAnswer?: DirectAnswerResult; diagnostic?: string; detailToken?: string; detailsUnavailableReason?: string; preview?: RecognitionPreview; settings?: PersistentSettings; imageDataUrl?: string; tiles?: VisionImage[]; width?: number; height?: number }
  | { ok: false; code: string; message: string; recoverable: boolean; question?: ExtractedQuestion; preview?: RecognitionPreview };

export const DEFAULT_SETTINGS: PersistentSettings = {
  jev: { endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest", requestTimeoutSeconds: 30 },
  llm: { baseUrl: "http://127.0.0.1:3425/v1", model: "Auto", vision: "auto", structuredOutput: "auto", reasoningEffort: "low", requestTimeoutSeconds: 180, reviewTimeoutSeconds: 20 },
  hintStyle: { fontSize: 18, opacity: 0.62, color: "auto" },
  ocrThreshold: 0.72,
  useWebGpu: false,
  confirmVisionUpload: true,
  disabledHosts: []
};
