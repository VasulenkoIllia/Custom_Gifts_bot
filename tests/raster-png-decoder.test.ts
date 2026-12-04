import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import { PDFDocument, rgb } from "pdf-lib";
import { decodeRgbaPngFile, decodeRgbaPngFileRegion } from "../src/modules/pdf/raster-png-decoder";
import type { PixelRect } from "../src/modules/pdf/pdf.types";

type PngjsImage = { width: number; height: number; data: Buffer };

const { PNG } = require("pngjs") as {
  PNG: {
    new (options: { width: number; height: number }): PngjsImage;
    sync: {
      read(buffer: Buffer): PngjsImage;
      write(png: PngjsImage, options?: { filterType?: number; colorType?: number }): Buffer;
    };
  };
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0);
  return Buffer.concat([header, data, crc]);
}

function createPatternImage(width: number, height: number, seed: number): PngjsImage {
  const png = new PNG({ width, height });
  let state = seed;
  for (let index = 0; index < png.data.length; index += 4) {
    state = (state * 1103515245 + 12345) >>> 0;
    const pixel = index / 4;
    const x = pixel % width;
    const y = Math.floor(pixel / width);
    // Gradients make every PNG filter worthwhile; noise keeps rows distinct.
    png.data[index] = (x * 7 + (state & 0x0f)) & 0xff;
    png.data[index + 1] = (y * 5 + ((state >>> 8) & 0x0f)) & 0xff;
    png.data[index + 2] = ((x + y) * 3) & 0xff;
    png.data[index + 3] = x % 11 === 0 ? 0 : (200 + (state >>> 24)) & 0xff;
  }
  return png;
}

async function withTempDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "raster-png-decoder-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function decodeBuffer(dir: string, name: string, bytes: Buffer) {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, bytes);
  return decodeRgbaPngFile(filePath);
}

test("decodeRgbaPngFile matches pngjs for every PNG filter type", async (t) => {
  const dir = await withTempDir(t);
  const image = createPatternImage(37, 23, 7);

  for (const filterType of [-1, 0, 1, 2, 3, 4]) {
    const bytes = PNG.sync.write(image, { filterType });
    const decoded = await decodeBuffer(dir, `filter-${filterType}.png`, bytes);
    const reference = PNG.sync.read(bytes);

    assert.equal(decoded.width, reference.width);
    assert.equal(decoded.height, reference.height);
    assert.ok(decoded.data.equals(reference.data), `pixels differ for filterType ${filterType}`);
  }
});

test("decodeRgbaPngFile reassembles image data split across many IDAT chunks", async (t) => {
  const dir = await withTempDir(t);
  const image = createPatternImage(64, 40, 11);
  const rawRows = Buffer.alloc((image.width * 4 + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    const rowStart = y * (image.width * 4 + 1);
    rawRows[rowStart] = 0;
    image.data.copy(rawRows, rowStart + 1, y * image.width * 4, (y + 1) * image.width * 4);
  }
  const compressed = deflateSync(rawRows);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(image.width, 0);
  ihdr.writeUInt32BE(image.height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idatParts: Buffer[] = [];
  for (let offset = 0; offset < compressed.length; offset += 97) {
    idatParts.push(pngChunk("IDAT", compressed.subarray(offset, offset + 97)));
  }
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("tEXt", Buffer.from("Software\0test", "latin1")),
    ...idatParts,
    pngChunk("IEND", Buffer.alloc(0)),
  ]);

  const decoded = await decodeBuffer(dir, "split.png", bytes);
  assert.ok(idatParts.length > 5);
  assert.ok(decoded.data.equals(image.data));
  assert.ok(decoded.data.equals(PNG.sync.read(bytes).data));
});

test("decodeRgbaPngFile rejects layouts other than 8-bit RGBA", async (t) => {
  const dir = await withTempDir(t);
  const rgbOnly = PNG.sync.write(createPatternImage(8, 8, 3), { colorType: 2 });

  await assert.rejects(decodeBuffer(dir, "rgb.png", rgbOnly), /Unsupported PNG layout .*colorType=2/);
});

test("decodeRgbaPngFile rejects truncated or malformed files", async (t) => {
  const dir = await withTempDir(t);
  const bytes = PNG.sync.write(createPatternImage(16, 16, 5));

  await assert.rejects(decodeBuffer(dir, "not-png.png", Buffer.from("not a png")), /bad signature/);
  await assert.rejects(decodeBuffer(dir, "cut.png", bytes.subarray(0, bytes.length - 20)), /truncated/);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(16, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const shortImage = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.alloc((16 * 4 + 1) * 3))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  await assert.rejects(decodeBuffer(dir, "short.png", shortImage), /truncated: 3 of 16 rows/);
});

test("decodeRgbaPngFile matches pngjs on Ghostscript pngalpha output", async (t) => {
  if (spawnSync("gs", ["--version"], { stdio: "ignore" }).status !== 0) {
    t.skip("Ghostscript is not available in the test environment.");
    return;
  }
  const dir = await withTempDir(t);
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([120, 90]);
  page.drawRectangle({ x: 10, y: 10, width: 60, height: 40, color: rgb(1, 1, 1) });
  page.drawCircle({ x: 80, y: 50, size: 25, color: rgb(0.2, 0.5, 0.9), opacity: 0.6 });
  page.drawText("Off-white", { x: 15, y: 60, size: 14, color: rgb(0.98, 0.98, 0.97) });
  const pdfPath = path.join(dir, "source.pdf");
  await fs.writeFile(pdfPath, await pdf.save());
  const pngPath = path.join(dir, "page.png");
  const gs = spawnSync("gs", [
    "-q",
    "-dSAFER",
    "-dBATCH",
    "-dNOPAUSE",
    "-sDEVICE=pngalpha",
    "-dTextAlphaBits=4",
    "-dGraphicsAlphaBits=4",
    "-r144",
    `-sOutputFile=${pngPath}`,
    pdfPath,
  ]);
  assert.equal(gs.status, 0, gs.stderr?.toString());

  const decoded = await decodeRgbaPngFile(pngPath);
  const reference = PNG.sync.read(await fs.readFile(pngPath));
  assert.equal(decoded.width, reference.width);
  assert.equal(decoded.height, reference.height);
  assert.ok(decoded.data.equals(reference.data));
});

function buildRawRgbaPng(params: {
  width: number;
  height: number;
  filterByteAt?: (row: number) => number;
  extraRows?: number;
  idatPartBytes?: number;
  mutateCompressed?: (compressed: Buffer) => void;
}): Buffer {
  const { width, height, filterByteAt = () => 0, extraRows = 0, idatPartBytes = 64 * 1024 } = params;
  const rowBytes = width * 4 + 1;
  const raw = Buffer.alloc(rowBytes * (height + extraRows));
  for (let row = 0; row < height + extraRows; row += 1) {
    raw[row * rowBytes] = filterByteAt(row);
    for (let i = 1; i < rowBytes; i += 1) raw[row * rowBytes + i] = (row * 31 + i * 7) & 0xff;
  }
  const compressed = deflateSync(raw, { level: 1 });
  params.mutateCompressed?.(compressed);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts: Buffer[] = [];
  for (let offset = 0; offset < compressed.length; offset += idatPartBytes) {
    parts.push(pngChunk("IDAT", compressed.subarray(offset, offset + idatPartBytes)));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    ...parts,
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("decodeRgbaPngFile keeps the real error when decoding fails mid-stream", async (t) => {
  const dir = await withTempDir(t);
  const badFilter = buildRawRgbaPng({ width: 1500, height: 1500, filterByteAt: (row) => (row === 3 ? 9 : 0) });
  await assert.rejects(
    decodeBuffer(dir, "bad-filter.png", badFilter),
    /Cannot decode rasterized page bad-filter\.png: Invalid PNG filter type 9 at row 3/,
  );

  const extraRows = buildRawRgbaPng({ width: 1500, height: 200, extraRows: 600 });
  await assert.rejects(decodeBuffer(dir, "extra.png", extraRows), /longer than its declared size/);

  const badChecksum = buildRawRgbaPng({
    width: 64,
    height: 64,
    mutateCompressed: (compressed) => {
      const lastIndex = compressed.length - 1;
      compressed[lastIndex] = compressed[lastIndex]! ^ 0xff;
    },
  });
  await assert.rejects(decodeBuffer(dir, "adler.png", badChecksum), /adler\.png: incorrect data check/);
});

// Expected result of decodeRgbaPngFileRegion, computed straight from the source pixels.
function expectedRegion(image: PngjsImage, rect: PixelRect) {
  const crop = Buffer.alloc(rect.width * rect.height * 4);
  let visiblePixelsOutside = 0;
  let transparentRgbPixelsOutside = 0;
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const index = (y * image.width + x) * 4;
      const inside = x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
      if (inside) {
        image.data.copy(crop, ((y - rect.y) * rect.width + (x - rect.x)) * 4, index, index + 4);
      } else if (image.data[index + 3] !== 0) {
        visiblePixelsOutside += 1;
      } else if (image.data[index] || image.data[index + 1] || image.data[index + 2]) {
        transparentRgbPixelsOutside += 1;
      }
    }
  }
  return { crop, visiblePixelsOutside, transparentRgbPixelsOutside };
}

test("decodeRgbaPngFileRegion keeps the rectangle and counts the rest for every filter type", async (t) => {
  const dir = await withTempDir(t);
  const image = createPatternImage(37, 23, 9);
  const rect = { x: 5, y: 3, width: 20, height: 11 };
  const expected = expectedRegion(image, rect);
  assert.ok(expected.visiblePixelsOutside > 0 && expected.transparentRgbPixelsOutside > 0);

  for (const filterType of [-1, 0, 1, 2, 3, 4]) {
    const filePath = path.join(dir, `region-${filterType}.png`);
    await fs.writeFile(filePath, PNG.sync.write(image, { filterType }));
    const sizes: number[][] = [];
    const region = await decodeRgbaPngFileRegion(filePath, (width, height) => {
      sizes.push([width, height]);
      return rect;
    });

    assert.deepEqual(sizes, [[37, 23]]);
    assert.ok(region, `no region for filterType ${filterType}`);
    assert.deepEqual(region.rect, rect);
    assert.deepEqual([region.pageWidth, region.pageHeight], [37, 23]);
    assert.deepEqual([region.raster.width, region.raster.height], [20, 11]);
    assert.ok(region.raster.data.equals(expected.crop), `pixels differ for filterType ${filterType}`);
    assert.equal(region.visiblePixelsOutside, expected.visiblePixelsOutside);
    assert.equal(region.transparentRgbPixelsOutside, expected.transparentRgbPixelsOutside);
  }
});

test("decodeRgbaPngFileRegion counts Ghostscript-style transparent page areas", async (t) => {
  const dir = await withTempDir(t);
  const image = new PNG({ width: 30, height: 12 });
  for (let pixel = 0; pixel < 30 * 12; pixel += 1) {
    const isBlackBand = Math.floor(pixel / 30) >= 4 && Math.floor(pixel / 30) < 8;
    image.data.set(isBlackBand ? [0, 0, 0, 0] : [255, 255, 255, 0], pixel * 4);
  }
  image.data.set([10, 20, 30, 200], (1 * 30 + 1) * 4);
  image.data.set([10, 0, 0, 0], (5 * 30 + 2) * 4);
  image.data.set([0, 0, 0, 255], (6 * 30 + 15) * 4);
  const rect = { x: 10, y: 2, width: 10, height: 8 };
  const expected = expectedRegion(image, rect);
  const filePath = path.join(dir, "bands.png");
  await fs.writeFile(filePath, PNG.sync.write(image));

  const region = await decodeRgbaPngFileRegion(filePath, () => rect);

  assert.ok(region);
  assert.equal(region.visiblePixelsOutside, 1);
  // White rows outside the rectangle, minus the visible pixel, plus the coloured transparent one.
  assert.equal(expected.transparentRgbPixelsOutside, 30 * 8 - 10 * 4 - 1 + 1);
  assert.equal(region.transparentRgbPixelsOutside, expected.transparentRgbPixelsOutside);
  assert.ok(region.raster.data.equals(expected.crop));
});

test("decodeRgbaPngFileRegion resolves null without a rectangle and rejects one outside the page", async (t) => {
  const dir = await withTempDir(t);
  const filePath = path.join(dir, "page.png");
  await fs.writeFile(filePath, PNG.sync.write(createPatternImage(16, 16, 5)));

  assert.equal(await decodeRgbaPngFileRegion(filePath, () => null), null);
  await assert.rejects(
    decodeRgbaPngFileRegion(filePath, () => ({ x: 10, y: 0, width: 7, height: 4 })),
    /page\.png: Region .* is outside the 16x16 page raster/,
  );
  await assert.rejects(
    decodeRgbaPngFileRegion(filePath, () => ({ x: 0, y: 0, width: 0, height: 4 })),
    /outside the 16x16 page raster/,
  );
});
