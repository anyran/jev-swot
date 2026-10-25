const MAX_CROP_PIXELS = 5_000_000;
export function ocrCropSize(width: number, height: number) {
  const scale = Math.min(2, 2400 / Math.max(width, height), Math.sqrt(MAX_CROP_PIXELS / Math.max(1, width * height)));
  // Rounding both sides up can exceed the budget (e.g. 1096 x 1141).
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), scale };
}

// A crop is already limited to 5 MP by the caller. Thresholding retains one
// gray byte per pixel and one column sum per column, instead of an 8-byte
// integral image plus a second RGBA grayscale image.
export function adaptiveThreshold(image: ImageData): ImageData {
  const { width, height, data } = image;
  if (width * height > MAX_CROP_PIXELS) throw new Error("OCR 预处理区域超过 500 万像素上限。");
  const gray = new Uint8ClampedArray(width * height), output = new ImageData(width, height), radius = 8;
  let mean = 0;
  for (let i = 0; i < gray.length; i++) mean += data[i * 4] * .299 + data[i * 4 + 1] * .587 + data[i * 4 + 2] * .114;
  mean /= gray.length;
  for (let i = 0; i < gray.length; i++) gray[i] = Math.max(0, Math.min(255, (data[i * 4] * .299 + data[i * 4 + 1] * .587 + data[i * 4 + 2] * .114 - mean) * 1.45 + 128));
  const columns = new Uint32Array(width);
  let lastRow = -1;
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - radius), bottom = Math.min(height - 1, y + radius);
    for (let row = lastRow + 1; row <= bottom; row++) for (let x = 0; x < width; x++) columns[x] += gray[row * width + x];
    lastRow = bottom;
    if (y > radius) for (let x = 0; x < width; x++) columns[x] -= gray[(y - radius - 1) * width + x];
    let sum = 0;
    for (let x = 0; x <= Math.min(width - 1, radius); x++) sum += columns[x];
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - radius), right = Math.min(width - 1, x + radius);
      const value = gray[y * width + x] < sum / ((right - left + 1) * (bottom - top + 1)) - 10 ? 0 : 255;
      const offset = (y * width + x) * 4;
      output.data[offset] = output.data[offset + 1] = output.data[offset + 2] = value; output.data[offset + 3] = 255;
      if (x >= radius) sum -= columns[x - radius];
      if (x + radius + 1 < width) sum += columns[x + radius + 1];
    }
  }
  return output;
}
