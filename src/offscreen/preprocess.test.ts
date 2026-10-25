import { afterEach, expect, it, vi } from "vitest";
import { adaptiveThreshold, ocrCropSize } from "./preprocess";
afterEach(() => vi.unstubAllGlobals());
it.each([[1, 1], [7, 25], [31, 19]])("preserves local threshold pixels and clipped edge windows for %ix%i", (width, height) => {
  vi.stubGlobal("ImageData", class { data: Uint8ClampedArray; constructor(public width: number, public height: number) { this.data = new Uint8ClampedArray(width * height * 4); } });
  const image = new ImageData(width, height);
  for (let i = 0; i < image.data.length; i++) image.data[i] = (i * 43 + 37) % 256;
  let mean = 0;
  for (let i = 0; i < width * height; i++) mean += image.data[i * 4] * .299 + image.data[i * 4 + 1] * .587 + image.data[i * 4 + 2] * .114;
  mean /= width * height;
  const gray = new Uint8ClampedArray(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = (image.data[i * 4] * .299 + image.data[i * 4 + 1] * .587 + image.data[i * 4 + 2] * .114 - mean) * 1.45 + 128;
  const output = adaptiveThreshold(image);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let sum = 0, count = 0;
    for (let row = Math.max(0, y - 8); row <= Math.min(height - 1, y + 8); row++) for (let col = Math.max(0, x - 8); col <= Math.min(width - 1, x + 8); col++) { sum += gray[row * width + col]; count++; }
    const expected = gray[y * width + x] < sum / count - 10 ? 0 : 255;
    expect([...output.data.slice((y * width + x) * 4, (y * width + x + 1) * 4)]).toEqual([expected, expected, expected, 255]);
  }
});
it("rejects preprocessing regions beyond the crop pixel budget", () => {
  expect(() => adaptiveThreshold({ width: 2400, height: 2400 } as ImageData)).toThrow("500 万像素");
});


it.each([[1096,1141],[1200,1200],[1200,600]])("keeps a %ix%i crop within the pixel budget after integer sizing", (width,height) => {
  const size = ocrCropSize(width,height);
  expect(size.width*size.height).toBeLessThanOrEqual(5_000_000);
  expect(Math.max(size.width,size.height)).toBeLessThanOrEqual(2400);
  expect(Math.abs(size.width/size.scale-width)).toBeLessThan(1);
  expect(Math.abs(size.height/size.scale-height)).toBeLessThan(1);
});
