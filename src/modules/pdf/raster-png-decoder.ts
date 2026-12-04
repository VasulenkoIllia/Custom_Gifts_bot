import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";
import type { PixelRect, RasterImage } from "./pdf.types";

// Decodes Ghostscript `pngalpha` output (8-bit RGBA, non-interlaced) straight into one RGBA
// buffer. Unlike PNG.sync.read it never holds the inflated or unfiltered image as extra
// full-size copies: IDAT is inflated as a stream and unfiltered row by row.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BYTES_PER_PIXEL = 4;
const SUPPORTED_BIT_DEPTH = 8;
const SUPPORTED_COLOR_TYPE_RGBA = 6;
const INFLATE_CHUNK_BYTES = 1024 * 1024;
const CHUNK_HEADER_BYTES = 8;
const CHUNK_CRC_BYTES = 4;

type PngLayout = {
  width: number;
  height: number;
  idatChunks: Buffer[];
};

function parseIhdr(data: Buffer): { width: number; height: number } {
  if (data.length < 13) {
    throw new Error("PNG IHDR chunk is too short.");
  }

  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const bitDepth = data[8];
  const colorType = data[9];
  const compression = data[10];
  const filterMethod = data[11];
  const interlace = data[12];

  if (
    bitDepth !== SUPPORTED_BIT_DEPTH ||
    colorType !== SUPPORTED_COLOR_TYPE_RGBA ||
    compression !== 0 ||
    filterMethod !== 0 ||
    interlace !== 0
  ) {
    throw new Error(
      `Unsupported PNG layout (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}); ` +
        "expected 8-bit RGBA non-interlaced Ghostscript pngalpha output.",
    );
  }
  if (width <= 0 || height <= 0) {
    throw new Error(`PNG has empty dimensions ${width}x${height}.`);
  }

  return { width, height };
}

function readPngLayout(file: Buffer): PngLayout {
  if (file.length < PNG_SIGNATURE.length || !file.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error("File is not a PNG (bad signature).");
  }

  let offset = PNG_SIGNATURE.length;
  let size: { width: number; height: number } | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + CHUNK_HEADER_BYTES <= file.length) {
    const length = file.readUInt32BE(offset);
    const type = file.toString("latin1", offset + 4, offset + CHUNK_HEADER_BYTES);
    const dataStart = offset + CHUNK_HEADER_BYTES;
    const dataEnd = dataStart + length;
    if (dataEnd + CHUNK_CRC_BYTES > file.length) {
      throw new Error(`PNG chunk ${type} is truncated.`);
    }

    if (type === "IHDR") {
      size = parseIhdr(file.subarray(dataStart, dataEnd));
    } else if (type === "IDAT") {
      idatChunks.push(file.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      if (!size) throw new Error("PNG has no IHDR chunk.");
      if (idatChunks.length === 0) throw new Error("PNG has no IDAT chunks.");
      return { ...size, idatChunks };
    }

    // Chunk CRCs are not verified: zlib's adler32 already guards the pixel stream.
    offset = dataEnd + CHUNK_CRC_BYTES;
  }

  throw new Error("PNG has no IEND chunk (truncated file).");
}

function paethPredictor(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpLeft = Math.abs(estimate - upLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) return left;
  if (distanceUp <= distanceUpLeft) return up;
  return upLeft;
}

// Reverses PNG row filters into `out`, reading the previous row from `out` itself.
// Uint8 assignment wraps modulo 256, which is the arithmetic the PNG spec requires.
function unfilterRow(params: {
  filterType: number;
  filtered: Buffer;
  out: Buffer;
  rowStart: number;
  rowBytes: number;
  rowIndex: number;
}): void {
  const { filterType, filtered, out, rowStart, rowBytes, rowIndex } = params;
  const hasPrior = rowIndex > 0;
  const priorStart = rowStart - rowBytes;

  switch (filterType) {
    case 0:
      filtered.copy(out, rowStart, 0, rowBytes);
      return;
    case 1:
      for (let i = 0; i < rowBytes; i += 1) {
        const left = i >= BYTES_PER_PIXEL ? out[rowStart + i - BYTES_PER_PIXEL]! : 0;
        out[rowStart + i] = filtered[i]! + left;
      }
      return;
    case 2:
      for (let i = 0; i < rowBytes; i += 1) {
        const up = hasPrior ? out[priorStart + i]! : 0;
        out[rowStart + i] = filtered[i]! + up;
      }
      return;
    case 3:
      for (let i = 0; i < rowBytes; i += 1) {
        const left = i >= BYTES_PER_PIXEL ? out[rowStart + i - BYTES_PER_PIXEL]! : 0;
        const up = hasPrior ? out[priorStart + i]! : 0;
        out[rowStart + i] = filtered[i]! + ((left + up) >> 1);
      }
      return;
    case 4:
      for (let i = 0; i < rowBytes; i += 1) {
        const hasLeft = i >= BYTES_PER_PIXEL;
        const left = hasLeft ? out[rowStart + i - BYTES_PER_PIXEL]! : 0;
        const up = hasPrior ? out[priorStart + i]! : 0;
        const upLeft = hasLeft && hasPrior ? out[priorStart + i - BYTES_PER_PIXEL]! : 0;
        out[rowStart + i] = filtered[i]! + paethPredictor(left, up, upLeft);
      }
      return;
    default:
      throw new Error(`Invalid PNG filter type ${filterType} at row ${rowIndex}.`);
  }
}

// Where unfilterRow writes row `rowIndex`: the previous row must sit right before `rowStart`.
type RowTarget = {
  rowSlot(rowIndex: number): { buffer: Buffer; rowStart: number };
  rowDone(rowIndex: number): void;
};

class PngRowWriter {
  private readonly rowBytes: number;
  private readonly pendingRow: Buffer;
  private pendingLength = 0;
  rowsWritten = 0;

  constructor(
    width: number,
    private readonly height: number,
    private readonly target: RowTarget,
  ) {
    this.rowBytes = width * BYTES_PER_PIXEL;
    this.pendingRow = Buffer.allocUnsafe(this.rowBytes + 1);
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.rowsWritten >= this.height) {
        throw new Error("PNG image data is longer than its declared size.");
      }

      const take = Math.min(this.pendingRow.length - this.pendingLength, chunk.length - offset);
      chunk.copy(this.pendingRow, this.pendingLength, offset, offset + take);
      this.pendingLength += take;
      offset += take;

      if (this.pendingLength === this.pendingRow.length) {
        const slot = this.target.rowSlot(this.rowsWritten);
        unfilterRow({
          filterType: this.pendingRow[0]!,
          filtered: this.pendingRow.subarray(1),
          out: slot.buffer,
          rowStart: slot.rowStart,
          rowBytes: this.rowBytes,
          rowIndex: this.rowsWritten,
        });
        this.target.rowDone(this.rowsWritten);
        this.rowsWritten += 1;
        this.pendingLength = 0;
      }
    }
  }
}

// Ghostscript pngalpha fills untouched page areas with this pixel.
const TRANSPARENT_WHITE_PIXEL = [0xff, 0xff, 0xff, 0x00] as const;

// Keeps the pixels of `rect` and only counts the rest. Rows are unfiltered into a two-row ring,
// since PNG filters read the previous row.
class RegionRowTarget implements RowTarget {
  readonly raster: RasterImage;
  visiblePixelsOutside = 0;
  transparentRgbPixelsOutside = 0;
  private readonly rowBytes: number;
  private readonly ring: Buffer;
  private readonly transparentWhiteRow: Buffer;
  private readonly transparentBlackRow: Buffer;

  constructor(
    width: number,
    private readonly rect: PixelRect,
  ) {
    this.rowBytes = width * BYTES_PER_PIXEL;
    this.ring = Buffer.alloc(this.rowBytes * 2);
    this.transparentWhiteRow = Buffer.alloc(this.rowBytes);
    for (let index = 0; index < this.rowBytes; index += 1) {
      this.transparentWhiteRow[index] = TRANSPARENT_WHITE_PIXEL[index % BYTES_PER_PIXEL]!;
    }
    this.transparentBlackRow = Buffer.alloc(this.rowBytes);
    // allocUnsafe is safe here: every row of `rect` is copied in, and a short stream throws.
    this.raster = {
      width: rect.width,
      height: rect.height,
      data: Buffer.allocUnsafe(rect.width * rect.height * BYTES_PER_PIXEL),
    };
  }

  rowSlot(): { buffer: Buffer; rowStart: number } {
    return { buffer: this.ring, rowStart: this.rowBytes };
  }

  rowDone(rowIndex: number): void {
    const row = this.ring.subarray(this.rowBytes);
    const { rect } = this;
    if (rowIndex >= rect.y && rowIndex < rect.y + rect.height) {
      const left = rect.x * BYTES_PER_PIXEL;
      const right = (rect.x + rect.width) * BYTES_PER_PIXEL;
      row.copy(this.raster.data, (rowIndex - rect.y) * rect.width * BYTES_PER_PIXEL, left, right);
      this.countOutside(row.subarray(0, left));
      this.countOutside(row.subarray(right));
    } else {
      this.countOutside(row);
    }
    this.ring.copy(this.ring, 0, this.rowBytes);
  }

  private countOutside(pixels: Buffer): void {
    const pixelCount = pixels.length / BYTES_PER_PIXEL;
    // Fast paths for the two transparent fills; byte comparison runs natively.
    if (pixels.equals(this.transparentWhiteRow.subarray(0, pixels.length))) {
      this.transparentRgbPixelsOutside += pixelCount;
      return;
    }
    if (pixels.equals(this.transparentBlackRow.subarray(0, pixels.length))) return;

    for (let index = 0; index < pixels.length; index += BYTES_PER_PIXEL) {
      if (pixels[index + 3] !== 0) {
        this.visiblePixelsOutside += 1;
      } else if (pixels[index] !== 0 || pixels[index + 1] !== 0 || pixels[index + 2] !== 0) {
        this.transparentRgbPixelsOutside += 1;
      }
    }
  }
}

export type PngRegionDecodeResult = {
  // Pixels of `rect` only.
  raster: RasterImage;
  rect: PixelRect;
  pageWidth: number;
  pageHeight: number;
  // Pixels outside `rect` with alpha > 0.
  visiblePixelsOutside: number;
  // Pixels outside `rect` with alpha 0 and RGB not 0,0,0.
  transparentRgbPixelsOutside: number;
};

async function readPageFile<T>(filePath: string, decode: (file: Buffer) => Promise<T>): Promise<T> {
  try {
    return await decode(await fsp.readFile(filePath));
  } catch (error) {
    // Name the page file: zlib errors alone ("unexpected end of file") do not say which page failed.
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot decode rasterized page ${path.basename(filePath)}: ${reason}`, {
      cause: error,
    });
  }
}

export function decodeRgbaPngFile(filePath: string): Promise<RasterImage> {
  return readPageFile(filePath, decodeRgbaPngBytes);
}

// Decodes only the pixels of the rectangle that `rectFor` picks for the page size; the rest of the
// page is unfiltered row by row and counted, never stored. Resolves null when `rectFor` returns null.
export function decodeRgbaPngFileRegion(
  filePath: string,
  rectFor: (width: number, height: number) => PixelRect | null,
): Promise<PngRegionDecodeResult | null> {
  return readPageFile(filePath, async (file) => {
    const layout = readPngLayout(file);
    const rect = rectFor(layout.width, layout.height);
    if (!rect) return null;
    const isWholePixels = [rect.x, rect.y, rect.width, rect.height].every(Number.isInteger);
    if (
      !isWholePixels ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      rect.x < 0 ||
      rect.y < 0 ||
      rect.x + rect.width > layout.width ||
      rect.y + rect.height > layout.height
    ) {
      throw new Error(
        `Region ${JSON.stringify(rect)} is outside the ${layout.width}x${layout.height} page raster.`,
      );
    }

    const target = new RegionRowTarget(layout.width, rect);
    await inflateRows(layout, target);
    return {
      raster: target.raster,
      rect,
      pageWidth: layout.width,
      pageHeight: layout.height,
      visiblePixelsOutside: target.visiblePixelsOutside,
      transparentRgbPixelsOutside: target.transparentRgbPixelsOutside,
    };
  });
}

async function decodeRgbaPngBytes(file: Buffer): Promise<RasterImage> {
  const layout = readPngLayout(file);
  const rowBytes = layout.width * BYTES_PER_PIXEL;
  // allocUnsafe is safe here: every byte is written by unfilterRow, and a short stream throws below.
  const raster: RasterImage = {
    width: layout.width,
    height: layout.height,
    data: Buffer.allocUnsafe(rowBytes * layout.height),
  };
  await inflateRows(layout, {
    rowSlot: (rowIndex) => ({ buffer: raster.data, rowStart: rowIndex * rowBytes }),
    rowDone: () => {},
  });
  return raster;
}

async function inflateRows(layout: PngLayout, target: RowTarget): Promise<void> {
  const writer = new PngRowWriter(layout.width, layout.height, target);

  // A Writable sink, not an async-function stage: on Node 20 a throw inside an async stage
  // reaches the caller as a generic AbortError instead of the real decode error.
  const rowSink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      try {
        writer.push(chunk);
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });
  await pipeline(
    Readable.from(layout.idatChunks),
    createInflate({ chunkSize: INFLATE_CHUNK_BYTES }),
    rowSink,
  );

  if (writer.rowsWritten !== layout.height) {
    throw new Error(`PNG image data is truncated: ${writer.rowsWritten} of ${layout.height} rows.`);
  }
}
