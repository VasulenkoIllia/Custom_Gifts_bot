import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createDeflate } from "node:zlib";
import { degrees, drawImage, type PDFDocument, type PDFPage, type PDFRef } from "pdf-lib";
import type { PagePlacement, RasterImage } from "./pdf.types";

// Embeds raw pixels as PDF image XObjects without a PNG round trip. The objects match what
// pdf-lib's embedPng builds (DeviceRGB, 8 bpc, FlateDecode, DeviceGray SMask with Decode [0 1]),
// so the decoded image is byte-identical; only the deflate runs in native zlib off the main thread.

const RGB_BYTES_PER_PIXEL = 3;
const RGBA_BYTES_PER_PIXEL = 4;
const ALPHA_OFFSET = 3;
const OPAQUE_ALPHA = 255;
const DEFLATE_BATCH_TARGET_BYTES = 4 * 1024 * 1024;
// Fastest zlib level: with CMYK output Ghostscript re-encodes these images, so only the intermediate
// PDF grows, while an order takes ~6% less CPU (17 live orders, 2026-12-04). Decoded pixels are the same.
const DEFLATE_LEVEL = 1;

// Fills `out` with `rowCount` consecutive image rows starting at `firstRow`. `out` arrives
// zero-filled, so bytes that are 0 in the image may be left untouched.
export type FillRows = (firstRow: number, rowCount: number, out: Buffer) => void;

type ImageXObjectSource = {
  width: number;
  height: number;
  fillRgbRows: FillRows;
  fillAlphaRows?: FillRows;
};

type ImagePlacement = { x: number; y: number; width: number; height: number };

async function deflateRows(rowCount: number, rowBytes: number, fillRows: FillRows): Promise<Buffer> {
  const rowsPerBatch = Math.max(1, Math.floor(DEFLATE_BATCH_TARGET_BYTES / rowBytes));

  function* batches(): Generator<Buffer> {
    for (let firstRow = 0; firstRow < rowCount; firstRow += rowsPerBatch) {
      const batchRows = Math.min(rowsPerBatch, rowCount - firstRow);
      // Zeroed on purpose: a filler that skips bytes must never leak stale process memory.
      const batch = Buffer.alloc(batchRows * rowBytes);
      fillRows(firstRow, batchRows, batch);
      yield batch;
    }
  }

  const compressed: Buffer[] = [];
  const collector = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      compressed.push(chunk);
      callback();
    },
  });
  await pipeline(Readable.from(batches(), { highWaterMark: 1 }), createDeflate({ level: DEFLATE_LEVEL }), collector);
  return Buffer.concat(compressed);
}

export async function embedImageXObject(doc: PDFDocument, image: ImageXObjectSource): Promise<PDFRef> {
  const { width, height } = image;
  const smaskRef = image.fillAlphaRows
    ? doc.context.register(
        doc.context.stream(await deflateRows(height, width, image.fillAlphaRows), {
          Type: "XObject",
          Subtype: "Image",
          Height: height,
          Width: width,
          BitsPerComponent: 8,
          ColorSpace: "DeviceGray",
          Decode: [0, 1],
          Filter: "FlateDecode",
        }),
      )
    : undefined;

  const rgbBytes = await deflateRows(height, width * RGB_BYTES_PER_PIXEL, image.fillRgbRows);
  return doc.context.register(
    doc.context.stream(rgbBytes, {
      Type: "XObject",
      Subtype: "Image",
      BitsPerComponent: 8,
      Width: width,
      Height: height,
      ColorSpace: "DeviceRGB",
      SMask: smaskRef,
      Filter: "FlateDecode",
    }),
  );
}

// Same rule as pdf-lib's PNG loader: an SMask is emitted only when some pixel is not opaque.
function hasNonOpaquePixel(raster: RasterImage): boolean {
  const { data } = raster;
  for (let index = ALPHA_OFFSET; index < data.length; index += RGBA_BYTES_PER_PIXEL) {
    if (data[index]! < OPAQUE_ALPHA) return true;
  }
  return false;
}

function rgbRowsOf(raster: RasterImage): FillRows {
  return (firstRow, rowCount, out) => {
    const pixelCount = rowCount * raster.width;
    let sourceIndex = firstRow * raster.width * RGBA_BYTES_PER_PIXEL;
    let outIndex = 0;
    for (let pixel = 0; pixel < pixelCount; pixel += 1) {
      out[outIndex] = raster.data[sourceIndex]!;
      out[outIndex + 1] = raster.data[sourceIndex + 1]!;
      out[outIndex + 2] = raster.data[sourceIndex + 2]!;
      sourceIndex += RGBA_BYTES_PER_PIXEL;
      outIndex += RGB_BYTES_PER_PIXEL;
    }
  };
}

function alphaRowsOf(raster: RasterImage): FillRows {
  return (firstRow, rowCount, out) => {
    const pixelCount = rowCount * raster.width;
    let sourceIndex = firstRow * raster.width * RGBA_BYTES_PER_PIXEL + ALPHA_OFFSET;
    for (let pixel = 0; pixel < pixelCount; pixel += 1) {
      out[pixel] = raster.data[sourceIndex]!;
      sourceIndex += RGBA_BYTES_PER_PIXEL;
    }
  };
}

// Equivalent of `doc.embedPng(PNG.sync.write(raster))`.
export function embedRgbaRaster(doc: PDFDocument, raster: RasterImage): Promise<PDFRef> {
  const expectedBytes = raster.width * raster.height * RGBA_BYTES_PER_PIXEL;
  if (raster.data.length !== expectedBytes) {
    return Promise.reject(
      new Error(`RGBA raster has ${raster.data.length} bytes, expected ${expectedBytes}.`),
    );
  }
  return embedImageXObject(doc, {
    width: raster.width,
    height: raster.height,
    fillRgbRows: rgbRowsOf(raster),
    fillAlphaRows: hasNonOpaquePixel(raster) ? alphaRowsOf(raster) : undefined,
  });
}

// Rows of the page raster that `raster` was cut from: `fillCutRow` writes one cut row at `outIndex`,
// everything around the cut stays 0 (the batch arrives zero-filled).
function pageRowsOf(
  raster: RasterImage,
  placement: PagePlacement,
  outBytesPerPixel: number,
  fillCutRow: (sourceIndex: number, out: Buffer, outIndex: number) => void,
): FillRows {
  return (firstRow, rowCount, out) => {
    const from = Math.max(firstRow, placement.y);
    const to = Math.min(firstRow + rowCount, placement.y + raster.height);
    for (let pageRow = from; pageRow < to; pageRow += 1) {
      const sourceIndex = (pageRow - placement.y) * raster.width * RGBA_BYTES_PER_PIXEL;
      const outIndex = ((pageRow - firstRow) * placement.pageWidth + placement.x) * outBytesPerPixel;
      fillCutRow(sourceIndex, out, outIndex);
    }
  };
}

function rgbCutRow(raster: RasterImage): (sourceIndex: number, out: Buffer, outIndex: number) => void {
  return (sourceIndex, out, outIndex) => {
    for (let x = 0; x < raster.width; x += 1) {
      out[outIndex] = raster.data[sourceIndex]!;
      out[outIndex + 1] = raster.data[sourceIndex + 1]!;
      out[outIndex + 2] = raster.data[sourceIndex + 2]!;
      sourceIndex += RGBA_BYTES_PER_PIXEL;
      outIndex += RGB_BYTES_PER_PIXEL;
    }
  };
}

function alphaCutRow(raster: RasterImage): (sourceIndex: number, out: Buffer, outIndex: number) => void {
  return (sourceIndex, out, outIndex) => {
    for (let x = 0; x < raster.width; x += 1) {
      out[outIndex + x] = raster.data[sourceIndex + ALPHA_OFFSET]!;
      sourceIndex += RGBA_BYTES_PER_PIXEL;
    }
  };
}

// Equivalent of embedRgbaRaster for the whole page raster when `raster` was cut from it and every
// page pixel outside the cut is RGBA 0,0,0,0 (transparent, sanitized). The page-sized image keeps
// the decoded streams identical to the uncut page, while only the cut is held in memory.
export function embedRgbaRasterAsPage(
  doc: PDFDocument,
  raster: RasterImage,
  placement: PagePlacement,
): Promise<PDFRef> {
  const { pageWidth, pageHeight, x, y } = placement;
  const expectedBytes = raster.width * raster.height * RGBA_BYTES_PER_PIXEL;
  if (raster.data.length !== expectedBytes) {
    return Promise.reject(
      new Error(`RGBA raster has ${raster.data.length} bytes, expected ${expectedBytes}.`),
    );
  }
  const isWholePixels = [pageWidth, pageHeight, x, y].every(Number.isInteger);
  if (!isWholePixels || x < 0 || y < 0 || x + raster.width > pageWidth || y + raster.height > pageHeight) {
    return Promise.reject(new Error(`Raster cut ${JSON.stringify(placement)} lies outside the page.`));
  }

  const coversPage = raster.width === pageWidth && raster.height === pageHeight;
  return embedImageXObject(doc, {
    width: pageWidth,
    height: pageHeight,
    fillRgbRows: pageRowsOf(raster, placement, RGB_BYTES_PER_PIXEL, rgbCutRow(raster)),
    fillAlphaRows:
      !coversPage || hasNonOpaquePixel(raster) ? pageRowsOf(raster, placement, 1, alphaCutRow(raster)) : undefined,
  });
}

// Same operators and resource naming as PDFPage.drawImage without rotation, skew or opacity.
export function drawImageXObject(page: PDFPage, imageRef: PDFRef, placement: ImagePlacement): void {
  const xObjectKey = page.node.newXObject("Image", imageRef);
  page.pushOperators(
    ...drawImage(xObjectKey, {
      ...placement,
      rotate: degrees(0),
      xSkew: degrees(0),
      ySkew: degrees(0),
    }),
  );
}
