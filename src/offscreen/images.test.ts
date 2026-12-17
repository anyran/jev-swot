import { afterEach, describe, expect, it, vi } from "vitest";
import { imageTiles, stitchScrollImages } from "./images";

afterEach(() => vi.unstubAllGlobals());

describe("long question image tiles", () => {
  it("keeps short screenshots as one image", () => {
    expect(imageTiles(900, 340)).toEqual([{ x: 0, y: 0, width: 900, height: 340 }]);
  });
  it("covers a long code screenshot through its final row without shrinking its width", () => {
    const tiles = imageTiles(800, 5000);
    expect(tiles[0]).toMatchObject({ x: 0, y: 0, width: 800 });
    expect(tiles.at(-1)!.y + tiles.at(-1)!.height).toBe(5000);
    for (let index = 1; index < tiles.length; index++) {
      expect(tiles[index].width).toBe(800);
      expect(tiles[index].y).toBeLessThanOrEqual(tiles[index - 1].y + tiles[index - 1].height - 160);
    }
  });
  it("covers wide images in reading order with bounded tile dimensions", () => {
    const tiles = imageTiles(2400, 4000);
    expect(tiles.every((tile) => tile.width <= 1600 && tile.height <= 1600)).toBe(true);
    expect(tiles.slice(0, 2).map(({ x, y }) => [x, y])).toEqual([[0, 0], [800, 0]]);
    const last = tiles.at(-1)!;
    expect(last.x + last.width).toBe(2400);
    expect(last.y + last.height).toBe(4000);
  });
});

describe("foreground screenshot stitching", () => {
  function setup() {
    const drawImage = vi.fn(), close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 2000, height: 1400, close })));
    vi.stubGlobal("OffscreenCanvas", class {
      constructor(public width: number, public height: number) {}
      getContext() { return { fillStyle: "", fillRect: vi.fn(), drawImage }; }
      async convertToBlob() { return new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }); }
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ blob: async () => new Blob() })));
    return { drawImage, close };
  }
  it("keeps native screenshot pixels and draws each segment at its full-page coordinate", async () => {
    const { drawImage, close } = setup();
    const result = await stitchScrollImages([
      { imageDataUrl: "data:image/png;base64,first", sourceRect: { x: 0, y: 0, width: 1000, height: 700 }, targetRect: { x: 0, y: 0, width: 1000, height: 700 } },
      { imageDataUrl: "data:image/png;base64,last", sourceRect: { x: 0, y: 300, width: 1000, height: 400 }, targetRect: { x: 0, y: 700, width: 1000, height: 400 } }
    ], 1000, 1100, 1000);
    expect(result).toMatchObject({ ok: true, width: 2000, height: 2200 });
    expect(drawImage).toHaveBeenLastCalledWith(expect.anything(), 0, 600, 2000, 800, 0, 1400, 2000, 800);
    expect(close).toHaveBeenCalledTimes(2);
  });
  it("rejects out-of-bounds segments and closes their bitmap", async () => {
    const { close } = setup();
    await expect(stitchScrollImages([{ imageDataUrl: "data:image/png;base64,bad", sourceRect: { x: 0, y: 600, width: 1000, height: 300 }, targetRect: { x: 0, y: 0, width: 1000, height: 300 } }], 1000, 300, 1000)).rejects.toThrow("区域越界（源图 2000×1400，区域右下角 2000, 1800）");
    expect(close).toHaveBeenCalledOnce();
  });
  it("distinguishes canvas overflow from a valid source crop", async () => {
    const { drawImage, close } = setup();
    const sourceRect = { x: 0, y: 0, width: 1000, height: 300 };
    await expect(stitchScrollImages([{
      imageDataUrl: "data:image/png;base64,bad", sourceRect, targetRect: { ...sourceRect, y: 1 }
    }], 1000, 300, 1000)).rejects.toThrow("画布 2000×600，区域右下角 2000, 602");
    expect(drawImage).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
  it.each([13000, 35000])("keeps native tiles for %i CSS pixels without allocating a giant canvas", async (height) => {
    const { close } = setup();
    const canvases: Array<{ width: number; height: number }> = [];
    vi.stubGlobal("OffscreenCanvas", class {
      constructor(public width: number, public height: number) { canvases.push({ width, height }); }
      getContext() { return { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() }; }
      async convertToBlob() { return new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }); }
    });
    const pieces = Array.from({ length: Math.ceil(height / 700) }, (_, index) => ({
      imageDataUrl: "data:image/png;base64,segment",
      sourceRect: { x: 0, y: 0, width: 1000, height: Math.min(700, height - index * 700) },
      targetRect: { x: 0, y: index * 700, width: 1000, height: Math.min(700, height - index * 700) }
    }));
    const result = await stitchScrollImages(pieces, 1000, height, 1000);
    expect(result).toMatchObject({ ok: true, width: 2000, height: height * 2 });
    expect(canvases.every(canvas => canvas.width <= 1600 && canvas.height <= 1600)).toBe(true);
    expect(result.tiles?.map(tile => tile.rect)).toEqual(imageTiles(2000, height * 2));
    const last = result.tiles!.at(-1)!.rect;
    expect(last.y + last.height).toBe(height * 2);
    expect(createImageBitmap).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });
});
