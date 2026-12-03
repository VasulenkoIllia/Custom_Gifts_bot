import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createDeflate } from "node:zlib";
import { degrees, drawImage, type PDFDocument, type PDFPage, type PDFRef } from "pdf-lib";
import type { RasterImage } from "./pdf.types";

// Embeds raw pixels as PDF image XObjects without a PNG round trip. The objects match what
// pdf-lib's embedPng builds (DeviceRGB, 8 bpc, FlateDecode, DeviceGray SMask with Decode [0 1]),
// so the decoded image is byte-identical; only the deflate runs in native zlib off the main thread.

const RGB_BYTES_PER_PIXEL = 3;
const RGBA_BYTES_PER_PIXEL = 4;
const ALPHA_OFFSET = 3;
const OPAQUE_ALPHA = 255;
const DEFLATE_BATCH_TARGET_BYTES = 4 * 1024 * 1024;

// Fills `out` with `rowCount` consecutive image rows starting at `firstRow`; must write every byte.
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
  await pipeline(Readable.from(batches(), { highWaterMark: 1 }), createDeflate(), collector);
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
