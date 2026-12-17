import type { DOMRectLike, ScrollCapturePiece, VisionImage } from "../shared/types";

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

function checkCaptureBounds(rect: DOMRectLike, width: number, height: number, surface: "源图" | "画布") {
  const right = rect.x + rect.width, bottom = rect.y + rect.height;
  if (right > width || bottom > height) {
    throw new Error(`滚动截图区域越界（${surface} ${width}×${height}，区域右下角 ${right}, ${bottom}），请重新识别。`);
  }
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
      checkCaptureBounds(source, bitmap.width, bitmap.height, "源图");
      checkCaptureBounds(target, canvas.width, canvas.height, "画布");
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
    checkCaptureBounds(target, width, height, "画布");
    return { ...piece, source, target };
  });
  const previewScale = Math.min(1, 1600 / Math.max(width, height));
  const overview = new OffscreenCanvas(Math.max(1, Math.round(width * previewScale)), Math.max(1, Math.round(height * previewScale)));
  const preview = overview.getContext("2d")!;
  preview.fillStyle = "white"; preview.fillRect(0, 0, overview.width, overview.height);
  const tiles: VisionImage[] = [];
  const decoded = new Map<string, { bitmap: ImageBitmap; bottom: number }>();
  try {
    for (const rect of imageTiles(width, height)) {
      for (const [url, entry] of decoded) if (entry.bottom <= rect.y) {
        entry.bitmap.close(); decoded.delete(url);
      }
      const canvas = new OffscreenCanvas(rect.width, rect.height), context = canvas.getContext("2d")!;
      context.fillStyle = "white"; context.fillRect(0, 0, rect.width, rect.height);
      for (const segment of segments) {
        const left = Math.max(rect.x, segment.target.x), top = Math.max(rect.y, segment.target.y);
        const right = Math.min(rect.x + rect.width, segment.target.x + segment.target.width), bottom = Math.min(rect.y + rect.height, segment.target.y + segment.target.height);
        if (right <= left || bottom <= top) continue;
        if (!segment.imageDataUrl.startsWith("data:image/png;base64,")) throw new Error("滚动截图不是浏览器 PNG 图像。");
        let entry = decoded.get(segment.imageDataUrl);
        if (!entry) {
          const bitmap = await createImageBitmap(await (await fetch(segment.imageDataUrl)).blob());
          const bottom = Math.max(...segments.filter(piece => piece.imageDataUrl === segment.imageDataUrl).map(piece => piece.target.y + piece.target.height));
          entry = { bitmap, bottom }; decoded.set(segment.imageDataUrl, entry);
        }
        const bitmap = entry.bitmap;
        if (Math.abs(bitmap.width / viewportWidth - scale) > 0.001) throw new Error("截图期间页面缩放发生变化，请重新识别。");
        checkCaptureBounds(segment.source, bitmap.width, bitmap.height, "源图");
        const ratioX = segment.source.width / segment.target.width, ratioY = segment.source.height / segment.target.height;
        context.drawImage(bitmap, segment.source.x + (left - segment.target.x) * ratioX, segment.source.y + (top - segment.target.y) * ratioY, (right - left) * ratioX, (bottom - top) * ratioY, left - rect.x, top - rect.y, right - left, bottom - top);
      }
      tiles.push({ imageDataUrl: await canvasDataUrl(canvas), rect });
      preview.drawImage(canvas, rect.x * previewScale, rect.y * previewScale, rect.width * previewScale, rect.height * previewScale);
      // Release the native pixel buffer before building the next tile.
      canvas.width = 1; canvas.height = 1;
    }
  } finally { for (const { bitmap } of decoded.values()) bitmap.close(); }
  return { ok: true, imageDataUrl: await canvasDataUrl(overview), width, height, tiles };
}

async function canvasDataUrl(canvas: OffscreenCanvas): Promise<string> {
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}
