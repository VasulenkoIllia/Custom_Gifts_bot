import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";
import type { RasterImage } from "./pdf.types";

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

class PngRowWriter {
  private readonly rowBytes: number;
  private readonly pendingRow: Buffer;
  private pendingLength = 0;
  rowsWritten = 0;

  constructor(private readonly raster: RasterImage) {
    this.rowBytes = raster.width * BYTES_PER_PIXEL;
    this.pendingRow = Buffer.allocUnsafe(this.rowBytes + 1);
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.rowsWritten >= this.raster.height) {
        throw new Error("PNG image data is longer than its declared size.");
      }

      const take = Math.min(this.pendingRow.length - this.pendingLength, chunk.length - offset);
      chunk.copy(this.pendingRow, this.pendingLength, offset, offset + take);
      this.pendingLength += take;
      offset += take;

      if (this.pendingLength === this.pendingRow.length) {
        unfilterRow({
          filterType: this.pendingRow[0]!,
          filtered: this.pendingRow.subarray(1),
          out: this.raster.data,
          rowStart: this.rowsWritten * this.rowBytes,
          rowBytes: this.rowBytes,
          rowIndex: this.rowsWritten,
        });
        this.rowsWritten += 1;
        this.pendingLength = 0;
      }
    }
  }
}

export async function decodeRgbaPngFile(filePath: string): Promise<RasterImage> {
  try {
    return await decodeRgbaPngBytes(await fsp.readFile(filePath));
  } catch (error) {
    // Name the page file: zlib errors alone ("unexpected end of file") do not say which page failed.
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot decode rasterized page ${path.basename(filePath)}: ${reason}`, {
      cause: error,
    });
  }
}

async function decodeRgbaPngBytes(file: Buffer): Promise<RasterImage> {
  const layout = readPngLayout(file);
  // allocUnsafe is safe here: every byte is written by unfilterRow, and a short stream throws below.
  const raster: RasterImage = {
    width: layout.width,
    height: layout.height,
    data: Buffer.allocUnsafe(layout.width * layout.height * BYTES_PER_PIXEL),
  };
  const writer = new PngRowWriter(raster);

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

  if (writer.rowsWritten !== raster.height) {
    throw new Error(`PNG image data is truncated: ${writer.rowsWritten} of ${raster.height} rows.`);
  }

  return raster;
}
