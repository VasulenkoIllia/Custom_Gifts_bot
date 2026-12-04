import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { RasterImage, RectPt } from "../src/modules/pdf/pdf.types";
import {
  countVisiblePixelsOutside,
  decodePageRaster,
  pixelRectCoveringPt,
} from "../src/modules/pdf/raster-region";

const { PNG } = require("pngjs") as {
  PNG: {
    new (options: { width: number; height: number }): RasterImage;
    sync: { write(png: RasterImage): Buffer };
  };
};

const mmToPt = (mm: number): number => (mm * 72) / 25.4;
const A3_WIDTH_PT = mmToPt(297);
const A3_HEIGHT_PT = mmToPt(420);

function engravingZonePt(widthMm: number) {
  return { xPt: A3_WIDTH_PT - mmToPt(widthMm), yPt: 0, widthPt: mmToPt(widthMm), heightPt: mmToPt(22) };
}

// Raster sizes are what Ghostscript pngalpha writes for an A3 page at these resolutions.
const A3_RASTER = {
  800: { rasterWidth: 9354, rasterHeight: 13228 },
  1200: { rasterWidth: 14031, rasterHeight: 19843 },
} as const;

test("pixelRectCoveringPt covers the engraving zones on the Ghostscript pixel grid", () => {
  const cases = [
    { zoneMm: 210, dpi: 800, rect: { x: 2740, y: 12535, width: 6614, height: 693 } },
    { zoneMm: 148, dpi: 800, rect: { x: 4692, y: 12535, width: 4662, height: 693 } },
    { zoneMm: 210, dpi: 1200, rect: { x: 4110, y: 18803, width: 9921, height: 1040 } },
    { zoneMm: 148, dpi: 1200, rect: { x: 7039, y: 18803, width: 6992, height: 1040 } },
  ] as const;

  for (const { zoneMm, dpi, rect } of cases) {
    const actual = pixelRectCoveringPt({
      rectPt: engravingZonePt(zoneMm),
      pageHeightPt: A3_HEIGHT_PT,
      dpi,
      ...A3_RASTER[dpi],
    });
    assert.deepEqual(actual, rect, `zone ${zoneMm} mm at ${dpi} DPI`);
  }
});

test("pixelRectCoveringPt rounds outward, adds the margin and clips to the raster", () => {
  const base = { pageHeightPt: 100, dpi: 72, rasterWidth: 200, rasterHeight: 100 };

  assert.deepEqual(pixelRectCoveringPt({ ...base, rectPt: { xPt: 10, yPt: 5, widthPt: 20, heightPt: 10 } }), {
    x: 10,
    y: 85,
    width: 20,
    height: 10,
  });
  assert.deepEqual(pixelRectCoveringPt({ ...base, rectPt: { xPt: 10.5, yPt: 5.2, widthPt: 19.7, heightPt: 9.9 } }), {
    x: 10,
    y: 84,
    width: 21,
    height: 11,
  });
  assert.deepEqual(
    pixelRectCoveringPt({ ...base, rectPt: { xPt: 190, yPt: 0, widthPt: 10, heightPt: 10 }, marginPx: 4 }),
    { x: 186, y: 86, width: 14, height: 14 },
  );
  assert.equal(pixelRectCoveringPt({ ...base, rectPt: { xPt: 250, yPt: 0, widthPt: 10, heightPt: 10 } }), null);
  assert.equal(
    pixelRectCoveringPt({ ...base, dpi: Number.NaN, rectPt: { xPt: 10, yPt: 5, widthPt: 20, heightPt: 10 } }),
    null,
  );
});

test("countVisiblePixelsOutside ignores the inner rectangle and transparent pixels", () => {
  const raster = { width: 6, height: 4, data: Buffer.alloc(6 * 4 * 4) };
  const setAlpha = (x: number, y: number, alpha: number) => {
    raster.data[(y * 6 + x) * 4 + 3] = alpha;
  };
  setAlpha(2, 1, 255);
  setAlpha(0, 0, 1);
  setAlpha(5, 3, 40);
  raster.data[(3 * 6 + 0) * 4] = 255;

  assert.equal(countVisiblePixelsOutside(raster, { x: 1, y: 1, width: 3, height: 2 }), 2);
  assert.equal(countVisiblePixelsOutside(raster, { x: 0, y: 0, width: 6, height: 4 }), 0);
});

// A 40x30 page at 72 DPI (1 px = 1 pt) on a Ghostscript-like transparent white background; the
// content rectangle is its bottom-right 20x10 pixels.
const PAGE = { width: 40, height: 30 };
const CONTENT_PT: RectPt = { xPt: 20, yPt: 0, widthPt: 20, heightPt: 10 };

async function writePage(t: TestContext, paint: (png: RasterImage) => void): Promise<{ pngPath: string; page: RasterImage }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "raster-region-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const png = new PNG(PAGE);
  for (let pixel = 0; pixel < PAGE.width * PAGE.height; pixel += 1) png.data.set([255, 255, 255, 0], pixel * 4);
  paint(png);
  const pngPath = path.join(dir, "page.png");
  await fs.writeFile(pngPath, PNG.sync.write(png));
  return { pngPath, page: png };
}

function setPixel(png: RasterImage, x: number, y: number, rgba: number[]): void {
  png.data.set(rgba, (y * png.width + x) * 4);
}

function decode(pngPath: string, contentRectPt: RectPt | null) {
  return decodePageRaster({ pngPath, contentRectPt, pageHeightPt: PAGE.height, dpi: 72, marginPx: 3 });
}

test("decodePageRaster keeps only the content rectangle plus margin when nothing is drawn outside", async (t) => {
  const { pngPath, page } = await writePage(t, (png) => {
    setPixel(png, 25, 24, [10, 20, 30, 255]);
    setPixel(png, 39, 29, [200, 200, 200, 90]);
  });

  const result = await decode(pngPath, CONTENT_PT);

  assert.equal(result.contentRectFallback, false);
  assert.deepEqual(result.placement, { pageWidth: 40, pageHeight: 30, x: 17, y: 17 });
  assert.deepEqual([result.raster.width, result.raster.height], [23, 13]);
  for (let y = 0; y < 13; y += 1) {
    const pageRow = page.data.subarray(((17 + y) * 40 + 17) * 4, ((17 + y) * 40 + 40) * 4);
    assert.ok(result.raster.data.subarray(y * 23 * 4, (y + 1) * 23 * 4).equals(pageRow), `row ${y}`);
  }
  assert.equal(result.transparentRgbPixelsOutside, 40 * 30 - 23 * 13);
  assert.equal(result.visiblePixelsOutsideContent, 0);
});

test("decodePageRaster falls back to the whole page when something is drawn outside the content", async (t) => {
  const inMargin = await writePage(t, (png) => setPixel(png, 18, 25, [0, 0, 0, 1]));
  const farAway = await writePage(t, (png) => setPixel(png, 2, 2, [0, 0, 0, 255]));

  for (const { pngPath, page } of [inMargin, farAway]) {
    const result = await decode(pngPath, CONTENT_PT);
    assert.equal(result.contentRectFallback, true);
    assert.equal(result.placement, null);
    assert.equal(result.transparentRgbPixelsOutside, 0);
    assert.equal(result.visiblePixelsOutsideContent, 1);
    assert.ok(result.raster.data.equals(page.data));
  }
});

test("decodePageRaster decodes the whole page without a content rectangle", async (t) => {
  const { pngPath, page } = await writePage(t, (png) => setPixel(png, 2, 2, [0, 0, 0, 255]));

  const result = await decode(pngPath, null);

  assert.equal(result.contentRectFallback, false);
  assert.equal(result.placement, null);
  assert.ok(result.raster.data.equals(page.data));
});
