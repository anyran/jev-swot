import type { DOMRectLike, QuestionVisualPart, ScrollCapturePiece, VisionImage } from "../shared/types";

const MAX_IMAGE_PIXELS = 24_000_000;
const MAX_IMAGE_DIMENSION = 32_000;
type StitchedImage = { ok: true; imageDataUrl: string; width: number; height: number; tiles?: VisionImage[] };

/** Overlap keeps text/code lines at a seam readable in at least one tile. */
export function imageTiles(width: number, height: number, size = 1600, overlap = 160): DOMRectLike[] {
  const positions = (length: number) => {
    const values = [0];
    while (values[values.length - 1] + size < length) values.push(Math.min(length - size, values[values.length - 1] + size - overlap));
    return values;
  };
  return positions(height).flatMap((y) => positions(width).map((x) => ({ x, y, width: Math.min(size, width - x), height: Math.min(size, height - y) })));
}

export function bitmapRect(bitmap: { width: number; height: number }, rect: DOMRectLike, dpr: number): DOMRectLike {
  const x = Math.max(0, Math.min(bitmap.width - 1, Math.round(rect.x * dpr)));
  const y = Math.max(0, Math.min(bitmap.height - 1, Math.round(rect.y * dpr)));
  const right = Math.max(x + 1, Math.min(bitmap.width, Math.round((rect.x + rect.width) * dpr)));
  const bottom = Math.max(y + 1, Math.min(bitmap.height, Math.round((rect.y + rect.height) * dpr)));
  return { x, y, width: right - x, height: bottom - y };
}

export async function cropImage(dataUrl: string, rect: DOMRectLike, dpr: number) {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  try {
    const bounds = bitmapRect(bitmap, rect, dpr);
    // Keep original pixels in both dimensions; tiling limits model input size
    // without shrinking code characters before recognition.
    const width = bounds.width, height = bounds.height;
    validateImageSize(width, height);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器无法裁切题目截图。");
    context.drawImage(bitmap, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, width, height);
    const imageDataUrl = await canvasDataUrl(canvas);
    const tiles: VisionImage[] = [];
    for (const tile of imageTiles(width, height)) {
      if (tile.width === width && tile.height === height) {
        tiles.push({ imageDataUrl, rect: tile });
      } else {
        const part = new OffscreenCanvas(tile.width, tile.height);
        part.getContext("2d")!.drawImage(canvas, tile.x, tile.y, tile.width, tile.height, 0, 0, tile.width, tile.height);
        tiles.push({ imageDataUrl: await canvasDataUrl(part), rect: tile });
      }
    }
    return { ok: true, imageDataUrl, width, height, tiles };
  } finally { bitmap.close(); }
}

function validateImageSize(width: number, height: number) {
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS) throw new Error("题目原图超过识别容量；页面保持原样，请分段识别。");
}

/** Stitch browser screenshots at their native pixel scale; never fetch page images. */
export async function stitchScrollImages(pieces: ScrollCapturePiece[], width: number, height: number, viewportWidth: number): Promise<StitchedImage> {
  if (!pieces.length || pieces.length > 100 || ![width, height, viewportWidth].every(value => Number.isFinite(value) && value > 0)) throw new Error("滚动截图数据无效。");
  let canvas: OffscreenCanvas | undefined;
  let scale = 1;
  for (const piece of pieces) {
    if (!piece.imageDataUrl.startsWith("data:image/png;base64,")) throw new Error("滚动截图不是浏览器 PNG 图像。");
    const bitmap = await createImageBitmap(await (await fetch(piece.imageDataUrl)).blob());
    try {
      if (!canvas) {
        scale = bitmap.width / viewportWidth;
        const outputWidth = Math.round(width * scale), outputHeight = Math.round(height * scale);
        if (outputWidth > MAX_IMAGE_DIMENSION || outputHeight > MAX_IMAGE_DIMENSION || outputWidth * outputHeight > MAX_IMAGE_PIXELS) {
          return stitchTiledScrollImages(pieces, outputWidth, outputHeight, viewportWidth, scale);
        }
        canvas = new OffscreenCanvas(outputWidth, outputHeight);
        const context = canvas.getContext("2d")!;
        context.fillStyle = "white"; context.fillRect(0, 0, outputWidth, outputHeight);
      }
      if (Math.abs(bitmap.width / viewportWidth - scale) > 0.001) throw new Error("截图期间页面缩放发生变化，请重新识别。");
      const pixels = (rect: DOMRectLike) => {
        if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0) throw new Error("滚动截图区域无效。");
        const x = Math.round(rect.x * scale), y = Math.round(rect.y * scale);
        return { x, y, width: Math.round((rect.x + rect.width) * scale) - x, height: Math.round((rect.y + rect.height) * scale) - y };
      };
      const source = pixels(piece.sourceRect), target = pixels(piece.targetRect);
      if (source.x + source.width > bitmap.width || source.y + source.height > bitmap.height || target.x + target.width > canvas.width || target.y + target.height > canvas.height) throw new Error("滚动截图区域越界，请重新识别。");
      canvas.getContext("2d")!.drawImage(bitmap, source.x, source.y, source.width, source.height, target.x, target.y, target.width, target.height);
    } finally { bitmap.close(); }
  }
  return { ok: true, imageDataUrl: await canvasDataUrl(canvas!), width: canvas!.width, height: canvas!.height };
}

/** Render a virtual long screenshot one overlapping tile at a time. The small
 * overview is only for preview; recognition always receives the native tiles. */
async function stitchTiledScrollImages(pieces: ScrollCapturePiece[], width: number, height: number, viewportWidth: number, scale: number): Promise<StitchedImage> {
  const pixels = (rect: DOMRectLike): DOMRectLike => {
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0) throw new Error("滚动截图区域无效。");
    const x = Math.round(rect.x * scale), y = Math.round(rect.y * scale);
    return { x, y, width: Math.round((rect.x + rect.width) * scale) - x, height: Math.round((rect.y + rect.height) * scale) - y };
  };
  const segments = pieces.map(piece => {
    const source = pixels(piece.sourceRect), target = pixels(piece.targetRect);
    if (target.x + target.width > width || target.y + target.height > height) throw new Error("滚动截图区域越界，请重新识别。");
    return { ...piece, source, target };
  });
  const previewScale = Math.min(1, 1600 / Math.max(width, height));
  const overview = new OffscreenCanvas(Math.max(1, Math.round(width * previewScale)), Math.max(1, Math.round(height * previewScale)));
  const preview = overview.getContext("2d")!;
  preview.fillStyle = "white"; preview.fillRect(0, 0, overview.width, overview.height);
  const tiles: VisionImage[] = [];
  for (const rect of imageTiles(width, height)) {
    const canvas = new OffscreenCanvas(rect.width, rect.height), context = canvas.getContext("2d")!;
    context.fillStyle = "white"; context.fillRect(0, 0, rect.width, rect.height);
    for (const segment of segments) {
      const left = Math.max(rect.x, segment.target.x), top = Math.max(rect.y, segment.target.y);
      const right = Math.min(rect.x + rect.width, segment.target.x + segment.target.width), bottom = Math.min(rect.y + rect.height, segment.target.y + segment.target.height);
      if (right <= left || bottom <= top) continue;
      if (!segment.imageDataUrl.startsWith("data:image/png;base64,")) throw new Error("滚动截图不是浏览器 PNG 图像。");
      const bitmap = await createImageBitmap(await (await fetch(segment.imageDataUrl)).blob());
      try {
        if (Math.abs(bitmap.width / viewportWidth - scale) > 0.001) throw new Error("截图期间页面缩放发生变化，请重新识别。");
        if (segment.source.x + segment.source.width > bitmap.width || segment.source.y + segment.source.height > bitmap.height) throw new Error("滚动截图区域越界，请重新识别。");
        const ratioX = segment.source.width / segment.target.width, ratioY = segment.source.height / segment.target.height;
        context.drawImage(bitmap, segment.source.x + (left - segment.target.x) * ratioX, segment.source.y + (top - segment.target.y) * ratioY, (right - left) * ratioX, (bottom - top) * ratioY, left - rect.x, top - rect.y, right - left, bottom - top);
      } finally { bitmap.close(); }
    }
    tiles.push({ imageDataUrl: await canvasDataUrl(canvas), rect });
    preview.drawImage(canvas, rect.x * previewScale, rect.y * previewScale, rect.width * previewScale, rect.height * previewScale);
    // Release the native pixel buffer before building the next tile.
    canvas.width = 1; canvas.height = 1;
  }
  return { ok: true, imageDataUrl: await canvasDataUrl(overview), width, height, tiles };
}

/** Build a local recognition image from text and original pixels, off-page. */
export async function composeQuestionImage(parts: QuestionVisualPart[]) {
  const bitmaps = new Map<number, ImageBitmap>();
  try {
    for (const [index, part] of parts.entries()) {
      if (!part.imageUrl) continue;
      const url = new URL(part.imageUrl);
      if (!["https:", "http:", "data:"].includes(url.protocol)) throw new Error("题目原图地址不可读取。");
      const response = await fetch(part.imageUrl, { credentials: "include", signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`无法读取题目原图 (${response.status})；页面保持原样。`);
      if (/^(?:text\/html|application\/(?:json|xhtml\+xml))/i.test(response.headers.get("content-type") ?? "")) throw new Error("原图地址返回了网页内容，可能需要登录或防盗链校验。");
      const bitmap = await decodeImage(await response.blob());
      bitmaps.set(index, bitmap);
      validateImageSize(bitmap.width, bitmap.height);
    }
    if (!bitmaps.size) throw new Error("没有可识别的图片原始数据。");
    const hasText = parts.some((part) => part.text?.trim());
    const padding = hasText ? 24 : 0;
    const width = Math.max(hasText ? 800 : 1, ...[...bitmaps.values()].map((bitmap) => bitmap.width + padding * 2));
    const measuring = new OffscreenCanvas(1, 1).getContext("2d")!;
    measuring.font = "22px monospace";
    const lines = new Map<number, string[]>();
    let height = padding;
    for (const [index, part] of parts.entries()) {
      const bitmap = bitmaps.get(index);
      if (bitmap) height += bitmap.height + (hasText ? 12 : 0);
      else if (part.text?.trim()) {
        const wrapped = wrapImageText(part.text, width - padding * 2, measuring);
        lines.set(index, wrapped);
        height += wrapped.length * 30 + 8;
      }
    }
    height += padding;
    validateImageSize(width, height);
    const canvas = new OffscreenCanvas(width, height), context = canvas.getContext("2d")!;
    context.fillStyle = "white"; context.fillRect(0, 0, width, height);
    context.fillStyle = "black"; context.font = "22px monospace"; context.textBaseline = "top";
    let y = padding;
    for (const [index] of parts.entries()) {
      const bitmap = bitmaps.get(index);
      if (bitmap) { context.drawImage(bitmap, padding, y); y += bitmap.height + (hasText ? 12 : 0); }
      else if (lines.has(index)) {
        for (const line of lines.get(index)!) { context.fillText(line, padding, y); y += 30; }
        y += 8;
      }
    }
    return { ok: true, imageDataUrl: await canvasDataUrl(canvas), width, height };
  } finally { for (const bitmap of bitmaps.values()) bitmap.close(); }
}

async function decodeImage(blob: Blob): Promise<ImageBitmap> {
  try { return await createImageBitmap(blob); }
  catch {
    // Some SVG and image formats work in <img> but not createImageBitmap(blob).
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      validateImageSize(image.naturalWidth, image.naturalHeight);
      const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
      canvas.getContext("2d")!.drawImage(image, 0, 0);
      return await createImageBitmap(canvas);
    } catch { throw new Error("图片数据无法解码，正在尝试当前可见区域截图。"); }
    finally { URL.revokeObjectURL(url); }
  }
}

function wrapImageText(text: string, width: number, context: OffscreenCanvasRenderingContext2D): string[] {
  return text.replace(/\t/g, "    ").split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [""];
    const wrapped: string[] = [];
    let current = "";
    for (const character of line) {
      if (current && context.measureText(current + character).width > width) { wrapped.push(current); current = ""; }
      current += character;
    }
    wrapped.push(current);
    return wrapped;
  });
}

async function canvasDataUrl(canvas: OffscreenCanvas): Promise<string> {
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}
