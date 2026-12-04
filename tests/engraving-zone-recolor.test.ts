import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { inflateSync } from "node:zlib";
import { PDFDocument, PDFName, type PDFPage, PDFRawStream, rgb } from "pdf-lib";
import type { RasterImage } from "../src/modules/pdf/pdf.types";
import {
  __materialGeneratorTestUtils,
  generateMaterialFiles,
} from "../src/modules/pdf/material-generator";

const { detectPremultipliedAlpha, replaceWhiteInPdfWithOffWhiteInPlace, resolveEngravingZoneRectPt } =
  __materialGeneratorTestUtils;

type RecolorOptions = Parameters<typeof replaceWhiteInPdfWithOffWhiteInPlace>[0];

const mmToPt = (mm: number): number => (mm * 72) / 25.4;
const A3 = { width: mmToPt(297), height: mmToPt(420) };

// The recolor options generateMaterialFiles uses for non-poster pages.
const PIPELINE_RECOLOR = {
  offWhiteHex: "F7F6F2",
  threshold: 252,
  maxSaturation: 0.03,
  stripSoftMask: false,
  mode: "photoshop_like",
  labDeltaEMax: 5,
  labSoftness: 2.5,
  minLightness: 98,
  featherPx: 2,
  minAlpha: 0,
  cleanupPasses: 3,
  cleanupMinChannel: 244,
  cleanupMaxSaturation: 0.35,
  hardCleanupPasses: 2,
  hardCleanupMinChannel: 242,
  hardCleanupMinLightness: 98.5,
  hardCleanupDeltaEMax: 14,
  hardCleanupMaxSaturation: 0.6,
  sanitizeTransparentRgb: true,
  allowSoftMaskFallback: false,
  secondPass: null,
} satisfies Partial<RecolorOptions>;
const CONTENT_RECT_KEYS = ["content_rect_pages", "content_rect_fallback_pages", "content_rect_outside_pixels"];

function hasGhostscript(): boolean {
  return spawnSync("gs", ["--version"], { stdio: "ignore" }).status === 0;
}

async function tempDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "engraving-zone-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

// Decoded image streams of the PDF, so compressed bytes do not matter.
async function decodedImages(pdfPath: string): Promise<string[]> {
  const doc = await PDFDocument.load(await fs.readFile(pdfPath));
  const images: string[] = [];
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    if (String(object.dict.get(PDFName.of("Subtype"))) !== "/Image") continue;
    const size = `${object.dict.get(PDFName.of("Width"))}x${object.dict.get(PDFName.of("Height"))}`;
    images.push(`${size}:${inflateSync(object.contents).toString("base64")}`);
  }
  return images.sort();
}

function withoutContentRectKeys(stats: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(stats).filter(([key]) => !CONTENT_RECT_KEYS.includes(key)));
}

// An A3 page that draws near-white, white, black and semi-transparent shapes inside the A4
// engraving zone, so every recolor pass and the feathering have work to do.
async function writeZonePage(filePath: string, extra?: (page: PDFPage) => void) {
  const zone = resolveEngravingZoneRectPt("A4");
  const doc = await PDFDocument.create();
  const page = doc.addPage([A3.width, A3.height]);
  const x = zone.xPt + 8;
  page.drawRectangle({ x, y: 8, width: 120, height: 40, color: rgb(1, 1, 1), borderColor: rgb(0, 0, 0), borderWidth: 2 });
  page.drawText("Zone text", { x: x + 140, y: 20, size: 28, color: rgb(0, 0, 0) });
  page.drawText("near white", { x: x + 300, y: 30, size: 22, color: rgb(0.99, 0.99, 0.985) });
  page.drawCircle({ x: x + 480, y: 30, size: 20, color: rgb(0.97, 0.98, 0.99), opacity: 0.7 });
  page.drawRectangle({ x: x + 520, y: 10, width: 30, height: 30, color: rgb(1, 1, 1), opacity: 0.4 });
  extra?.(page);
  await fs.writeFile(filePath, await doc.save());
}

async function recolorBothWays(dir: string, source: string, dpi: number, overrides: Partial<RecolorOptions> = {}) {
  const cut = path.join(dir, "cut.pdf");
  const whole = path.join(dir, "whole.pdf");
  await fs.copyFile(source, cut);
  await fs.copyFile(source, whole);
  const options = { ...PIPELINE_RECOLOR, ...overrides, dpi };
  const cutStats = await replaceWhiteInPdfWithOffWhiteInPlace({
    ...options,
    filePath: cut,
    contentRectPt: resolveEngravingZoneRectPt("A4"),
  });
  const wholeStats = await replaceWhiteInPdfWithOffWhiteInPlace({ ...options, filePath: whole });
  return { cut, whole, cutStats, wholeStats };
}

// Thin white and black stripes along the left and top edges of the A4 engraving zone, plus a
// near-white block in its corner. Feathering blends the black next to an edge with the white mask
// read from past the edge, so a cut whose margin is too thin recolors these pixels differently.
async function writeZoneEdgePage(filePath: string) {
  const zone = resolveEngravingZoneRectPt("A4");
  const doc = await PDFDocument.create();
  const page = doc.addPage([A3.width, A3.height]);
  const top = zone.yPt + zone.heightPt;
  const white = rgb(1, 1, 1);
  const black = rgb(0, 0, 0);
  page.drawRectangle({ x: zone.xPt, y: 4, width: 12, height: 30, color: black });
  page.drawRectangle({ x: zone.xPt + 100, y: top - 12, width: 80, height: 12, color: black });
  for (const offsetPt of [0, 2, 4]) {
    page.drawRectangle({ x: zone.xPt + offsetPt, y: 4, width: 1, height: 30, color: white });
    page.drawRectangle({ x: zone.xPt + 100, y: top - offsetPt - 1, width: 80, height: 1, color: white });
  }
  page.drawRectangle({ x: zone.xPt, y: top - 20, width: 60, height: 20, color: rgb(0.99, 0.99, 0.99) });
  await fs.writeFile(filePath, await doc.save());
}

test("detectPremultipliedAlpha samples a page cut on the grid of the whole page", () => {
  const page: RasterImage = { width: 1000, height: 1000, data: Buffer.alloc(1000 * 1000 * 4) };
  const placement = { pageWidth: 1000, pageHeight: 1000, x: 900, y: 900 };
  const setSemiBlack = (x: number, y: number) => page.data.set([0, 0, 0, 128], (y * 1000 + x) * 4);
  const cutOf = (): RasterImage => {
    const data = Buffer.alloc(100 * 100 * 4);
    for (let y = 0; y < 100; y += 1) page.data.copy(data, y * 400, ((900 + y) * 1000 + 900) * 4, ((900 + y) * 1000 + 1000) * 4);
    return { width: 100, height: 100, data };
  };

  // Page sampling (every 40th pixel) misses columns that are not multiples of 40.
  for (let y = 900; y < 1000; y += 1) for (let x = 900; x < 1000; x += 1) if (x % 40 !== 0 && (x + y) % 3 === 0) setSemiBlack(x, y);
  assert.equal(detectPremultipliedAlpha(page), false);
  assert.equal(detectPremultipliedAlpha(cutOf()), true, "the cut alone samples differently");
  assert.equal(detectPremultipliedAlpha(cutOf(), placement), false);

  for (let y = 900; y < 1000; y += 1) for (const x of [920, 960]) setSemiBlack(x, y);
  assert.equal(detectPremultipliedAlpha(page), true);
  assert.equal(detectPremultipliedAlpha(cutOf(), placement), true);
});

test("white recolor of the engraving zone cut equals the whole-page recolor", async (t) => {
  if (!hasGhostscript()) {
    t.skip("Ghostscript is not available in the test environment.");
    return;
  }
  const dir = await tempDir(t);
  const source = path.join(dir, "zone.pdf");
  await writeZonePage(source);

  const { cut, whole, cutStats, wholeStats } = await recolorBothWays(dir, source, 150);

  assert.equal(cutStats.content_rect_pages, 1);
  assert.equal(cutStats.content_rect_fallback_pages, 0);
  assert.ok(Number(wholeStats.replaced_pixels) > 0, "the page must exercise the recolor");
  assert.ok(Number(wholeStats.zeroed_transparent_pixels) > 1_000_000);
  assert.deepEqual(withoutContentRectKeys(cutStats), wholeStats);
  assert.deepEqual(await decodedImages(cut), await decodedImages(whole));
});

test("the cut margin covers the widest feathering of either recolor pass at the zone edges", async (t) => {
  if (!hasGhostscript()) {
    t.skip("Ghostscript is not available in the test environment.");
    return;
  }
  const dir = await tempDir(t);
  const source = path.join(dir, "edge.pdf");
  await writeZoneEdgePage(source);
  const variants: Array<[string, Partial<RecolorOptions>]> = [
    ["main pass feather 6", { featherPx: 6 }],
    // The second pass selects the off-white the first pass wrote, so its feathering does the work.
    [
      "second pass feather 6",
      {
        secondPass: {
          mode: "photoshop_like",
          threshold: 240,
          maxSaturation: 0.05,
          minLightness: 90,
          labDeltaEMax: 20,
          featherPx: 6,
        },
      },
    ],
  ];

  for (const [name, overrides] of variants) {
    const { cut, whole, cutStats, wholeStats } = await recolorBothWays(dir, source, 150, overrides);
    assert.equal(cutStats.content_rect_pages, 1, name);
    assert.ok(Number(wholeStats.replaced_pixels) > 0, name);
    if (overrides.secondPass) assert.ok(Number(wholeStats.second_pass_replaced_pixels) > 0, name);
    assert.deepEqual(withoutContentRectKeys(cutStats), wholeStats, name);
    assert.deepEqual(await decodedImages(cut), await decodedImages(whole), name);
  }
});

test("white recolor falls back to the whole page when something is drawn outside the zone", async (t) => {
  if (!hasGhostscript()) {
    t.skip("Ghostscript is not available in the test environment.");
    return;
  }
  const dir = await tempDir(t);
  const source = path.join(dir, "outside.pdf");
  await writeZonePage(source, (page) => page.drawText("outside", { x: 40, y: 600, size: 30, color: rgb(1, 1, 1) }));

  const { cut, whole, cutStats, wholeStats } = await recolorBothWays(dir, source, 150);

  assert.equal(cutStats.content_rect_pages, 0);
  assert.equal(cutStats.content_rect_fallback_pages, 1);
  assert.ok(Number(cutStats.content_rect_outside_pixels) > 0);
  for (const key of CONTENT_RECT_KEYS) assert.equal(wholeStats[key], undefined, key);
  assert.deepEqual(withoutContentRectKeys(cutStats), wholeStats);
  assert.deepEqual(await decodedImages(cut), await decodedImages(whole));
});

// Outside the cut the page image is written as RGBA 0, which is the page only after sanitizing
// and with the soft mask kept; otherwise the zone rectangle must be ignored.
test("white recolor ignores the zone without sanitizing or with a stripped soft mask", async (t) => {
  if (!hasGhostscript()) {
    t.skip("Ghostscript is not available in the test environment.");
    return;
  }
  const dir = await tempDir(t);
  const source = path.join(dir, "zone.pdf");
  await writeZonePage(source);
  const variants: Array<[string, Partial<RecolorOptions>]> = [
    ["no sanitizing", { sanitizeTransparentRgb: false }],
    ["stripped soft mask", { stripSoftMask: true, allowSoftMaskFallback: true }],
  ];

  for (const [name, overrides] of variants) {
    const { cut, whole, cutStats, wholeStats } = await recolorBothWays(dir, source, 150, overrides);
    for (const key of CONTENT_RECT_KEYS) assert.equal(cutStats[key], undefined, `${name}: ${key}`);
    assert.deepEqual(cutStats, wholeStats, name);
    assert.deepEqual(await decodedImages(cut), await decodedImages(whole), name);
  }
});

test("generateMaterialFiles recolors the engraving page through its zone", async (t) => {
  if (!hasGhostscript()) {
    t.skip("Ghostscript is not available in the test environment.");
    return;
  }
  const outputRoot = await tempDir(t);
  const result = await generateMaterialFiles({
    layoutPlan: {
      orderNumber: "test-zone",
      urgent: false,
      flags: [],
      notes: [],
      previewImages: [],
      qr: { requested: false, valid: false, shouldGenerate: false, originalUrl: null, shortUrl: null, url: null },
      materials: [
        {
          type: "engraving",
          code: "G",
          productId: 1,
          sourceUrl: null,
          text: "Zone 12.12",
          format: "A5",
          standType: null,
          index: 1,
          total: 1,
          filename: "TEST_G_1_1",
        },
      ],
    },
    outputRoot,
    orderId: "test-zone",
    fontPath: path.resolve(process.cwd(), "assets/fonts/Caveat-VariableFont_wght.ttf"),
    colorSpace: "RGB",
    rasterizeDpi: 100,
  });

  assert.deepEqual(result.failed, []);
  const whiteRecolor = result.generated[0]?.details.white_recolor as Record<string, unknown> | undefined;
  assert.equal(whiteRecolor?.content_rect_pages, 1);
  assert.equal(whiteRecolor?.content_rect_fallback_pages, 0);
});
