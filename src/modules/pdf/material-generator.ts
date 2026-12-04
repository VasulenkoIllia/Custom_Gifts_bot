import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import type { Font, Glyph, GlyphPosition, GlyphRun } from "@pdf-lib/fontkit";
import QRCode from "qrcode";
import type { PagePlacement, RasterImage, RectPt } from "./pdf.types";
import { decodeRgbaPngFile } from "./raster-png-decoder";
import {
  drawImageXObject,
  embedImageXObject,
  embedRgbaRaster,
  embedRgbaRasterAsPage,
  type FillRows,
} from "./raster-pdf-image";
import { decodePageRaster, type PageRaster } from "./raster-region";

// ---------------------------------------------------------------------------
// Internal fontkit extension – `commands` and `name` are not in the public types
// ---------------------------------------------------------------------------

type PathCommand = { command: string; args?: number[] };
type FontkitPathInternal = { commands?: PathCommand[] };
// `name` (e.g. ".notdef") exists at runtime but is absent from the public Glyph interface
type GlyphInternal = Glyph & { name?: string | null };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const A3_WIDTH_MM = 297;
const A3_HEIGHT_MM = 420;
const DEFAULT_STICKER_SIZE_MM = 100;
const DEFAULT_FONT_SIZE = 28;
const DEFAULT_STICKER_FONT_SIZE_PT = 36;
const MIN_FONT_SIZE = 4;
const DEFAULT_TEXT_BOX_INITIAL_SCALE = 0.65;
const STICKER_TEXT_BOX_INITIAL_SCALE = 0.34;
const MAX_PADDING_MM = 5;
const MIN_PADDING_MM = 1.5;
const DEFAULT_SOURCE_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_SOURCE_REQUEST_RETRIES = 2;
const DEFAULT_SOURCE_REQUEST_RETRY_BASE_MS = 800;
const DEFAULT_EMOJI_REQUEST_TIMEOUT_MS = 10_000;
const EMOJI_SLOT_WIDTH_SCALE = 1.08;
const EMOJI_DRAW_SIZE_SCALE = 0.82;

const ENGRAVING_ZONE_BY_FORMAT: Record<string, { widthMm: number; heightMm: number }> = {
  A5: { widthMm: 148, heightMm: 22 },
  A4: { widthMm: 210, heightMm: 22 },
};

const mmToPt = (mm: number): number => (mm * 72) / 25.4;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type SourceRequestOptions = {
  timeoutMs?: number;
  retries?: number;
  retryBaseMs?: number;
};

type NormalizedSourceRequestOptions = {
  timeoutMs: number;
  retries: number;
  retryBaseMs: number;
};

type RgbColor = { r: number; g: number; b: number; hex: string };

// Builders write into `mask` (zeroed, width * height) so one buffer serves every pass.
type WhiteMaskOptions = {
  png: RasterImage;
  mask: Float32Array;
  threshold: number;
  maxSaturation: number;
  minAlpha: number;
  premultiplied: boolean;
};

type PhotoshopLikeMaskOptions = WhiteMaskOptions & {
  labDeltaEMax: number;
  labSoftness: number;
  minLightness: number;
};

type ResidualCleanupMaskOptions = {
  png: RasterImage;
  mask: Float32Array;
  minAlpha: number;
  premultiplied: boolean;
  strictMinChannel?: number;
  strictMaxSaturation?: number;
};

type HardCleanupMaskOptions = {
  png: RasterImage;
  mask: Float32Array;
  minAlpha: number;
  premultiplied: boolean;
  hardMinChannel?: number;
  hardMinLightness?: number;
  hardDeltaEMax?: number;
  hardMaxSaturation?: number;
};

type FillPinholeOptions = {
  png: RasterImage;
  mask: Float32Array;
  minNeighborMask?: number;
  maxAlpha?: number;
  minNeighbors?: number;
};

type ApplyMaskOptions = {
  png: RasterImage;
  mask: Float32Array;
  targetRgb: RgbColor;
  premultiplied: boolean;
  forceOpaqueOnStrongMask?: boolean;
};

type MaskScratch = { mask: Float32Array | null };

type RecolorWhiteOptions = {
  raster: RasterImage;
  maskScratch: MaskScratch;
  targetRgb: RgbColor;
  threshold: number;
  maxSaturation: number;
  mode: string;
  labDeltaEMax: number;
  labSoftness: number;
  minLightness: number;
  featherPx: number;
  minAlpha: number;
  cleanupPasses?: number;
  cleanupMinChannel?: number;
  cleanupMaxSaturation?: number;
  hardCleanupPasses?: number;
  hardCleanupMinChannel?: number;
  hardCleanupMinLightness?: number;
  hardCleanupDeltaEMax?: number;
  hardCleanupMaxSaturation?: number;
  sanitizeTransparentRgb?: boolean;
  // Set when `raster` is a cut of the page raster: alpha detection then samples the page grid.
  pagePlacement?: PagePlacement | null;
};

type RecolorWhiteStats = {
  replacedPixels: number;
  filledHolePixels: number;
  forcedOpaquePixels: number;
  cleanupPassesUsed: number;
  cleanupCandidatePixels: number;
  cleanupReplacedPixels: number;
  hardCleanupPassesUsed: number;
  hardCleanupCandidatePixels: number;
  hardCleanupReplacedPixels: number;
  zeroedTransparentPixels: number;
  residualStrictWhitePixels: number;
  residualAggressiveWhitePixels: number;
  residualStrictLowAlphaWhitePixels: number;
  residualAggressiveLowAlphaWhitePixels: number;
  mode: string;
  premultiplied_input: boolean;
};

type SecondPassOptions = {
  threshold?: number;
  maxSaturation?: number;
  mode?: string;
  labDeltaEMax?: number;
  labSoftness?: number;
  minLightness?: number;
  featherPx?: number;
  minAlpha?: number;
  cleanupPasses?: number;
  cleanupMinChannel?: number;
  cleanupMaxSaturation?: number;
  hardCleanupPasses?: number;
  hardCleanupMinChannel?: number;
  hardCleanupMinLightness?: number;
  hardCleanupDeltaEMax?: number;
  hardCleanupMaxSaturation?: number;
  sanitizeTransparentRgb?: boolean;
};

type ReplaceWhiteOptions = {
  filePath: string;
  offWhiteHex?: string;
  threshold?: number;
  maxSaturation?: number;
  dpi?: number;
  stripSoftMask?: boolean;
  mode?: string;
  labDeltaEMax?: number;
  labSoftness?: number;
  minLightness?: number;
  featherPx?: number;
  minAlpha?: number;
  cleanupPasses?: number;
  cleanupMinChannel?: number;
  cleanupMaxSaturation?: number;
  hardCleanupPasses?: number;
  hardCleanupMinChannel?: number;
  hardCleanupMinLightness?: number;
  hardCleanupDeltaEMax?: number;
  hardCleanupMaxSaturation?: number;
  sanitizeTransparentRgb?: boolean;
  allowSoftMaskFallback?: boolean;
  // When set, runs a second recolor pass on the same rasterized PNGs before rebuilding the PDF.
  // Eliminates one full GhostScript rasterize+rebuild cycle per material.
  secondPass?: SecondPassOptions | null;
  // Everything the pages draw lies inside this rectangle: only it (plus a filter margin) is
  // decoded and recolored. Output and stats stay those of the whole page.
  contentRectPt?: RectPt | null;
};

type MeasureResidualNearWhiteInPdfInput = {
  filePath: string;
  rasterizeDpi?: number;
  minAlpha?: number;
  lowAlphaThreshold?: number;
  strictThreshold?: number;
  strictMaxSaturation?: number;
  aggressiveThreshold?: number;
  aggressiveMaxSaturation?: number;
};

type FontSet = {
  primary: Font;
  fallbacks: Font[];
};

type EmojiRuntime = {
  mode: "font" | "apple_image";
  baseUrl: string;
  assetsDir: string;
  bytesCache: Map<string, Buffer | null>;
  missingWarned: Set<string>;
};

type LineSegmentRun = {
  kind: "run";
  font: Font;
  glyphs: Glyph[];
  positions: GlyphPosition[];
  xPt: number;
  scale: number;
};

type LineSegmentEmoji = {
  kind: "emoji";
  cluster: string;
  xPt: number;
  widthPt: number;
  heightPt: number;
};

type LineSegment = LineSegmentRun | LineSegmentEmoji;

type LineLayout = {
  segments: LineSegment[];
  minX: number;
  width: number;
};

type LineMetrics = {
  scale: number;
  descent: number;
  textHeight: number;
  lineHeight: number;
};

type BboxType = { x: number; y: number; width: number; height: number };

type LayoutMaterial = {
  type: "poster" | "engraving" | "sticker";
  code: string;
  productId: number | null;
  sourceUrl: string | null;
  text: string | null;
  format: "A5" | "A4" | null;
  standType: "W" | "WW" | "MWW" | "C" | "K" | null;
  index: number;
  total: number;
  filename: string;
};

type LayoutPlanInput = {
  orderNumber: string;
  urgent: boolean;
  flags: string[];
  notes: string[];
  previewImages: string[];
  qr: {
    requested: boolean;
    originalUrl: string | null;
    shortUrl: string | null;
    url: string | null;
    valid: boolean;
    shouldGenerate: boolean;
  };
  materials: LayoutMaterial[];
};

type QrPlacement = {
  anchor: "left-bottom" | "right-bottom";
  xMm?: number;
  yMm?: number;
  rightMm?: number;
  bottomMm?: number;
  sizeMm: number;
};

export type PdfGeneratedFile = {
  type: "poster" | "engraving" | "sticker";
  filename: string;
  path: string;
  details: Record<string, unknown>;
};

export type PdfFailedFile = {
  type: "poster" | "engraving" | "sticker";
  filename: string;
  path: string;
  message: string;
};

export type PdfPipelineResult = {
  output_dir: string;
  color_space: "RGB" | "CMYK";
  warnings: string[];
  generated: PdfGeneratedFile[];
  failed: PdfFailedFile[];
};

export type RasterizeSemaphore = {
  acquire(): Promise<void>;
  release(): void;
};

export function createRasterizeSemaphore(limit: number): RasterizeSemaphore {
  let available = Math.max(1, limit);
  const queue: Array<() => void> = [];
  return {
    acquire() {
      if (available > 0) {
        available--;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => queue.push(resolve));
    },
    release() {
      const next = queue.shift();
      if (next) {
        next();
      } else {
        available++;
      }
    },
  };
}

export type GenerateMaterialFilesInput = {
  layoutPlan: LayoutPlanInput;
  outputRoot: string;
  orderId: string;
  fontPath: string;
  emojiFontPath?: string;
  emojiRenderMode?: string;
  appleEmojiBaseUrl?: string;
  appleEmojiAssetsDir?: string;
  stickerSizeMm?: number;
  colorSpace?: string;
  qrPlacementByFormat?: Record<string, { rightMm?: number; bottomMm?: number; sizeMm?: number; xMm?: number; yMm?: number }>;
  sourceRequestOptions?: SourceRequestOptions;
  posterSourcePathByUrl?: Record<string, string>;
  deferPosterCmykConversion?: boolean;
  replaceWhiteWithOffWhite?: boolean;
  offWhiteHex?: string;
  whiteThreshold?: number;
  whiteMaxSaturation?: number;
  rasterizeDpi?: number;
  whiteReplaceMode?: string;
  whiteLabDeltaEMax?: number;
  whiteLabSoftness?: number;
  whiteMinLightness?: number;
  whiteFeatherPx?: number;
  whiteMinAlpha?: number;
  whiteCleanupPasses?: number;
  whiteCleanupMinChannel?: number;
  whiteCleanupMaxSaturation?: number;
  whiteHardCleanupPasses?: number;
  whiteHardCleanupMinChannel?: number;
  whiteHardCleanupMinLightness?: number;
  whiteHardCleanupDeltaEMax?: number;
  whiteHardCleanupMaxSaturation?: number;
  whiteSanitizeTransparentRgb?: boolean;
  whiteAllowSoftMaskFallback?: boolean;
  whiteReplaceIterations?: number;
  whiteFinalEnforce?: boolean;
  whiteFinalIterations?: number;
  whiteFinalThreshold?: number;
  whiteFinalMaxSaturation?: number;
  whiteFinalDpi?: number;
  cmykLossless?: boolean;
  rasterizeSemaphore?: RasterizeSemaphore;
};

export type EnforceOffWhiteInput = {
  filePath: string;
  offWhiteHex?: string;
  rasterizeDpi?: number;
  profile?: "strict" | "aggressive";
};

// ---------------------------------------------------------------------------
// Ghostscript cache
// ---------------------------------------------------------------------------

let ghostscriptVersionPromise: Promise<string> | null = null;

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function normalizeSourceRequestOptions(
  sourceRequestOptions: SourceRequestOptions = {},
): NormalizedSourceRequestOptions {
  const timeoutMs = Number.parseInt(
    String(sourceRequestOptions.timeoutMs ?? DEFAULT_SOURCE_REQUEST_TIMEOUT_MS),
    10,
  );
  const retries = Number.parseInt(
    String(sourceRequestOptions.retries ?? DEFAULT_SOURCE_REQUEST_RETRIES),
    10,
  );
  const retryBaseMs = Number.parseInt(
    String(sourceRequestOptions.retryBaseMs ?? DEFAULT_SOURCE_REQUEST_RETRY_BASE_MS),
    10,
  );

  return {
    timeoutMs: Number.isFinite(timeoutMs)
      ? Math.max(1_000, Math.min(120_000, timeoutMs))
      : DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
    retries: Number.isFinite(retries)
      ? Math.max(0, Math.min(6, retries))
      : DEFAULT_SOURCE_REQUEST_RETRIES,
    retryBaseMs: Number.isFinite(retryBaseMs)
      ? Math.max(100, Math.min(20_000, retryBaseMs))
      : DEFAULT_SOURCE_REQUEST_RETRY_BASE_MS,
  };
}

function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs = 20_000,
): number {
  const safeAttempt = Math.max(1, Number.parseInt(String(attempt), 10) || 1);
  const cappedExp = Math.min(8, safeAttempt - 1);
  const exponential = baseDelayMs * 2 ** cappedExp;
  const jitter = Math.floor(Math.random() * Math.min(1_000, baseDelayMs));
  return Math.min(maxDelayMs, exponential + jitter);
}

function isRetryableStatusCode(statusCode: number): boolean {
  return (
    statusCode === 408 ||
    statusCode === 409 ||
    statusCode === 425 ||
    statusCode === 429 ||
    statusCode >= 500
  );
}

function parseRetryAfterMs(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const seconds = Number.parseInt(String(value).trim(), 10);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const asDate = Date.parse(String(value));
  if (Number.isFinite(asDate)) {
    const delta = asDate - Date.now();
    return delta > 0 ? delta : 0;
  }

  return null;
}

function isRetryableFetchError(error: unknown): boolean {
  if (!error) {
    return false;
  }

  if ((error as { name?: unknown }).name === "AbortError") {
    return true;
  }

  const message = String((error as { message?: unknown }).message ?? "").toLowerCase();
  return /fetch failed|network|timeout|socket|econnreset|etimedout|econnrefused|enotfound|eai_again/i.test(
    message,
  );
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

function normalizeColorSpace(colorSpace: unknown): "CMYK" | "RGB" {
  return String(colorSpace ?? "RGB").trim().toUpperCase() === "CMYK" ? "CMYK" : "RGB";
}

// ---------------------------------------------------------------------------
// Shell / Ghostscript
// ---------------------------------------------------------------------------

function runCommand(
  command: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error: Error) => {
      reject(new Error(`${command} failed to start: ${error.message}`));
    });
    child.on("close", (code: number | null) => {
      if (code === 0) {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
        return;
      }
      const output = `${stdout}\n${stderr}`.trim();
      reject(
        new Error(
          `${command} exited with code ${code}${output ? `: ${output.slice(0, 500)}` : ""}`,
        ),
      );
    });
  });
}

async function ensureGhostscriptAvailable(): Promise<string> {
  if (!ghostscriptVersionPromise) {
    ghostscriptVersionPromise = runCommand("gs", ["--version"])
      .then((result) => result.stdout || "unknown")
      .catch((error: Error) => {
        throw new Error(
          `Ghostscript (gs) is required for CMYK conversion. Install it and retry. Root error: ${error.message}`,
        );
      });
  }

  return ghostscriptVersionPromise;
}

async function convertPdfToCmykInPlace(filePath: string, lossless = false): Promise<void> {
  const tempFilePath = `${filePath}.cmyk.tmp.pdf`;

  try {
    const losslessArgs = lossless
      ? [
          "-dAutoFilterColorImages=false",
          "-dAutoFilterGrayImages=false",
          "-dColorImageFilter=/FlateEncode",
          "-dGrayImageFilter=/FlateEncode",
          "-dDownsampleColorImages=false",
          "-dDownsampleGrayImages=false",
        ]
      : [];
    await runCommand("gs", [
      "-q",
      "-dSAFER",
      "-dBATCH",
      "-dNOPAUSE",
      "-sDEVICE=pdfwrite",
      "-dCompatibilityLevel=1.4",
      "-dProcessColorModel=/DeviceCMYK",
      "-dColorConversionStrategy=/CMYK",
      "-dColorConversionStrategyForImages=/CMYK",
      "-dAutoRotatePages=/None",
      ...losslessArgs,
      `-sOutputFile=${tempFilePath}`,
      filePath,
    ]);

    await fsp.rename(tempFilePath, filePath);
  } catch (error) {
    await fsp.rm(tempFilePath, { force: true }).catch(() => {});
    throw error;
  }
}

async function rasterizePdfToPngs(options: {
  filePath: string;
  outputPattern: string;
  dpi: number;
}): Promise<void> {
  await runCommand("gs", [
    "-q",
    "-dSAFER",
    "-dBATCH",
    "-dNOPAUSE",
    "-sDEVICE=pngalpha",
    "-dTextAlphaBits=4",
    "-dGraphicsAlphaBits=4",
    `-r${options.dpi}`,
    `-sOutputFile=${options.outputPattern}`,
    options.filePath,
  ]);
}

// ---------------------------------------------------------------------------
// Color math
// ---------------------------------------------------------------------------

function parseHexColor(hex: unknown): RgbColor {
  const normalized = String(hex ?? "")
    .trim()
    .replace(/^#/, "")
    .toLowerCase();

  if (!/^[0-9a-f]{6}$/.test(normalized)) {
    throw new Error(`Invalid hex color: ${hex as string}`);
  }

  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16),
    hex: normalized.toUpperCase(),
  };
}

// Scalar arguments on purpose: this runs per pixel, and an options object per call dominated CPU.
function isNearWhitePixel(
  red: number,
  green: number,
  blue: number,
  threshold: number,
  maxSaturation: number,
): boolean {
  const maxChannel = Math.max(red, green, blue);
  const minChannel = Math.min(red, green, blue);
  if (minChannel < threshold) return false;
  if (maxChannel === 0) return false;
  const saturation = (maxChannel - minChannel) / maxChannel;
  return saturation <= maxSaturation;
}

function restoreUnpremultipliedChannel(value: number, alpha: number): number {
  if (alpha <= 0 || alpha >= 255) return value;
  return Math.min(255, Math.round((value * 255) / alpha));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  if (edge0 === edge1) {
    return value < edge0 ? 0 : 1;
  }
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function srgbToLinear(channel: number): number {
  const value = clamp(channel / 255, 0, 1);
  if (value <= 0.04045) return value / 12.92;
  return ((value + 0.055) / 1.055) ** 2.4;
}

function rgbToLab(red: number, green: number, blue: number): { l: number; a: number; b: number } {
  const r = srgbToLinear(red);
  const g = srgbToLinear(green);
  const b = srgbToLinear(blue);

  const x = r * 0.4124564 + g * 0.3575761 + b * 0.1804375;
  const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
  const z = r * 0.0193339 + g * 0.119192 + b * 0.9503041;

  const xN = 0.95047;
  const yN = 1.0;
  const zN = 1.08883;
  const epsilon = 216 / 24389;
  const kappa = 24389 / 27;

  const fx = x / xN > epsilon ? (x / xN) ** (1 / 3) : (kappa * (x / xN) + 16) / 116;
  const fy = y / yN > epsilon ? (y / yN) ** (1 / 3) : (kappa * (y / yN) + 16) / 116;
  const fz = z / zN > epsilon ? (z / zN) ** (1 / 3) : (kappa * (z / zN) + 16) / 116;

  return { l: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

function deltaEToPaperWhite(lab: { l: number; a: number; b: number }): number {
  const dL = 100 - lab.l;
  return Math.sqrt(dL * dL + lab.a * lab.a + lab.b * lab.b);
}

// ---------------------------------------------------------------------------
// PNG pixel helpers
// ---------------------------------------------------------------------------

// With `placement` the samples follow the grid of the whole page, so a cut of the page gives the
// same answer as the page; samples outside the cut are transparent there and skipped.
function detectPremultipliedAlpha(png: RasterImage, placement?: PagePlacement | null): boolean {
  const pageWidth = placement?.pageWidth ?? png.width;
  const pixelsCount = pageWidth * (placement?.pageHeight ?? png.height);
  if (pixelsCount <= 0) return false;

  const maxSamples = 25_000;
  const step = Math.max(1, Math.floor(pixelsCount / maxSamples));
  let semiTransparent = 0;
  let likelyPremultiplied = 0;

  for (let pixelIndex = 0; pixelIndex < pixelsCount; pixelIndex += step) {
    const x = (pixelIndex % pageWidth) - (placement?.x ?? 0);
    const y = Math.floor(pixelIndex / pageWidth) - (placement?.y ?? 0);
    if (x < 0 || y < 0 || x >= png.width || y >= png.height) continue;
    const dataIndex = (y * png.width + x) * 4;
    const alpha = png.data[dataIndex + 3]!;
    if (alpha <= 0 || alpha >= 255) continue;

    const maxChannel = Math.max(
      png.data[dataIndex]!,
      png.data[dataIndex + 1]!,
      png.data[dataIndex + 2]!,
    );
    if (maxChannel <= alpha + 2) {
      likelyPremultiplied += 1;
    }
    semiTransparent += 1;
  }

  if (semiTransparent < 50) return false;
  return likelyPremultiplied / semiTransparent >= 0.9;
}

function readWorkingRgb(
  data: Buffer,
  dataIndex: number,
  alpha: number,
  premultiplied: boolean,
): { red: number; green: number; blue: number } {
  if (alpha <= 0) return { red: 0, green: 0, blue: 0 };

  if (!premultiplied || alpha >= 255) {
    return { red: data[dataIndex]!, green: data[dataIndex + 1]!, blue: data[dataIndex + 2]! };
  }

  return {
    red: restoreUnpremultipliedChannel(data[dataIndex]!, alpha),
    green: restoreUnpremultipliedChannel(data[dataIndex + 1]!, alpha),
    blue: restoreUnpremultipliedChannel(data[dataIndex + 2]!, alpha),
  };
}

function writeWorkingRgb(
  data: Buffer,
  dataIndex: number,
  alpha: number,
  premultiplied: boolean,
  red: number,
  green: number,
  blue: number,
): void {
  const clampedRed = clamp(Math.round(red), 0, 255);
  const clampedGreen = clamp(Math.round(green), 0, 255);
  const clampedBlue = clamp(Math.round(blue), 0, 255);

  if (!premultiplied || alpha >= 255) {
    data[dataIndex] = clampedRed;
    data[dataIndex + 1] = clampedGreen;
    data[dataIndex + 2] = clampedBlue;
    return;
  }

  data[dataIndex] = Math.round((clampedRed * alpha) / 255);
  data[dataIndex + 1] = Math.round((clampedGreen * alpha) / 255);
  data[dataIndex + 2] = Math.round((clampedBlue * alpha) / 255);
}

function sanitizeTransparentRgbInPlace(png: RasterImage): number {
  const pixelsCount = png.width * png.height;
  let zeroedPixels = 0;

  for (let pixelIndex = 0; pixelIndex < pixelsCount; pixelIndex += 1) {
    const dataIndex = pixelIndex * 4;
    if (png.data[dataIndex + 3] !== 0) continue;

    if (
      png.data[dataIndex] === 0 &&
      png.data[dataIndex + 1] === 0 &&
      png.data[dataIndex + 2] === 0
    ) {
      continue;
    }

    png.data[dataIndex] = 0;
    png.data[dataIndex + 1] = 0;
    png.data[dataIndex + 2] = 0;
    zeroedPixels += 1;
  }

  return zeroedPixels;
}

// ---------------------------------------------------------------------------
// White mask builders
// ---------------------------------------------------------------------------

function buildThresholdWhiteMask(options: WhiteMaskOptions): Float32Array {
  const { png, mask, threshold, maxSaturation, minAlpha, premultiplied } = options;
  const pixelsCount = png.width * png.height;

  for (let pixelIndex = 0; pixelIndex < pixelsCount; pixelIndex += 1) {
    const dataIndex = pixelIndex * 4;
    const alpha = png.data[dataIndex + 3]!;
    if (alpha <= minAlpha) continue;

    const rgbPixel = readWorkingRgb(png.data, dataIndex, alpha, premultiplied);
    if (isNearWhitePixel(rgbPixel.red, rgbPixel.green, rgbPixel.blue, threshold, maxSaturation)) {
      mask[pixelIndex] = 1;
    }
  }

  return mask;
}

function buildPhotoshopLikeWhiteMask(options: PhotoshopLikeMaskOptions): Float32Array {
  const {
    png,
    mask,
    threshold,
    maxSaturation,
    minAlpha,
    labDeltaEMax,
    labSoftness,
    minLightness,
    premultiplied,
  } = options;
  const pixelsCount = png.width * png.height;
  const brightnessGate = Math.max(0, threshold);
  const deltaInner = Math.max(0, labDeltaEMax - labSoftness * 0.5);
  const deltaOuter = labDeltaEMax + labSoftness;
  const lightInner = Math.max(0, minLightness - labSoftness * 0.35);
  const lightOuter = Math.min(100, minLightness + labSoftness * 0.2);
  const saturationSoftness = Math.max(0.01, maxSaturation * 0.3);

  for (let pixelIndex = 0; pixelIndex < pixelsCount; pixelIndex += 1) {
    const dataIndex = pixelIndex * 4;
    const alpha = png.data[dataIndex + 3]!;
    if (alpha <= minAlpha) continue;

    const rgbPixel = readWorkingRgb(png.data, dataIndex, alpha, premultiplied);
    const { red, green, blue } = rgbPixel;
    const maxChannel = Math.max(red, green, blue);
    if (maxChannel < brightnessGate) continue;

    const minChannel = Math.min(red, green, blue);
    const saturation = maxChannel === 0 ? 0 : (maxChannel - minChannel) / maxChannel;
    if (saturation > maxSaturation + saturationSoftness) continue;

    const lab = rgbToLab(red, green, blue);
    const deltaE = deltaEToPaperWhite(lab);
    const deltaWeight = 1 - smoothstep(deltaInner, deltaOuter, deltaE);
    const lightWeight = smoothstep(lightInner, lightOuter, lab.l);
    const saturationWeight =
      1 - smoothstep(maxSaturation, maxSaturation + saturationSoftness, saturation);
    const maskWeight = deltaWeight * lightWeight * saturationWeight;

    if (maskWeight <= 0) continue;
    mask[pixelIndex] = clamp(maskWeight, 0, 1);
  }

  return mask;
}

function buildResidualWhiteCleanupMask(options: ResidualCleanupMaskOptions): {
  mask: Float32Array;
  candidatePixels: number;
} {
  const {
    png,
    mask,
    minAlpha,
    premultiplied,
    strictMinChannel = 248,
    strictMaxSaturation = 0.35,
  } = options;
  const pixelsCount = png.width * png.height;
  let candidatePixels = 0;

  for (let pixelIndex = 0; pixelIndex < pixelsCount; pixelIndex += 1) {
    const dataIndex = pixelIndex * 4;
    const alpha = png.data[dataIndex + 3]!;
    if (alpha <= minAlpha) continue;

    const rgbPixel = readWorkingRgb(png.data, dataIndex, alpha, premultiplied);
    const maxChannel = Math.max(rgbPixel.red, rgbPixel.green, rgbPixel.blue);
    const minChannel = Math.min(rgbPixel.red, rgbPixel.green, rgbPixel.blue);
    const saturation = maxChannel === 0 ? 0 : (maxChannel - minChannel) / maxChannel;

    if (minChannel >= strictMinChannel && saturation <= strictMaxSaturation) {
      mask[pixelIndex] = 1;
      candidatePixels += 1;
      continue;
    }

    if (minChannel >= strictMinChannel - 6 && saturation <= 0.12) {
      const lab = rgbToLab(rgbPixel.red, rgbPixel.green, rgbPixel.blue);
      const deltaE = deltaEToPaperWhite(lab);
      if (lab.l >= 96.8 && deltaE <= 12) {
        mask[pixelIndex] = 1;
        candidatePixels += 1;
      }
    }
  }

  return { mask, candidatePixels };
}

function buildHardWhiteCleanupMask(options: HardCleanupMaskOptions): {
  mask: Float32Array;
  candidatePixels: number;
} {
  const {
    png,
    mask,
    minAlpha,
    premultiplied,
    hardMinChannel = 246,
    hardMinLightness = 98.5,
    hardDeltaEMax = 14,
    hardMaxSaturation = 0.6,
  } = options;
  const pixelsCount = png.width * png.height;
  let candidatePixels = 0;

  for (let pixelIndex = 0; pixelIndex < pixelsCount; pixelIndex += 1) {
    const dataIndex = pixelIndex * 4;
    const alpha = png.data[dataIndex + 3]!;
    if (alpha <= minAlpha) continue;

    const rgbPixel = readWorkingRgb(png.data, dataIndex, alpha, premultiplied);
    const maxChannel = Math.max(rgbPixel.red, rgbPixel.green, rgbPixel.blue);
    const minChannel = Math.min(rgbPixel.red, rgbPixel.green, rgbPixel.blue);
    const saturation = maxChannel === 0 ? 0 : (maxChannel - minChannel) / maxChannel;

    if (minChannel >= hardMinChannel) {
      mask[pixelIndex] = 1;
      candidatePixels += 1;
      continue;
    }

    if (maxChannel < hardMinChannel + 4 || saturation > hardMaxSaturation) continue;

    const lab = rgbToLab(rgbPixel.red, rgbPixel.green, rgbPixel.blue);
    const deltaE = deltaEToPaperWhite(lab);
    if (lab.l >= hardMinLightness && deltaE <= hardDeltaEMax) {
      mask[pixelIndex] = 1;
      candidatePixels += 1;
    }
  }

  return { mask, candidatePixels };
}

function fillMaskPinholes(options: FillPinholeOptions): number {
  const { png, mask, minNeighborMask = 0.86, maxAlpha = 40, minNeighbors = 6 } = options;
  const width = png.width;
  const height = png.height;
  // Marks of row y are applied only after row y + 1 is scanned, so every decision still reads
  // the unmodified mask (rows y - 1..y + 1), without a full-size marks buffer.
  let previousRowMarks = new Uint8Array(width);
  let rowMarks = new Uint8Array(width);
  let filled = 0;

  for (let y = 1; y < height - 1; y += 1) {
    rowMarks.fill(0);
    for (let x = 1; x < width - 1; x += 1) {
      const pixelIndex = y * width + x;
      if (mask[pixelIndex]! >= minNeighborMask) continue;

      const alpha = png.data[pixelIndex * 4 + 3]!;
      if (alpha > maxAlpha) continue;

      let neighbors = 0;
      for (let ny = -1; ny <= 1; ny += 1) {
        for (let nx = -1; nx <= 1; nx += 1) {
          if (nx === 0 && ny === 0) continue;
          const neighborIndex = (y + ny) * width + (x + nx);
          if (mask[neighborIndex]! >= minNeighborMask) {
            neighbors += 1;
          }
        }
      }

      if (neighbors >= minNeighbors) {
        rowMarks[x] = 1;
      }
    }

    if (y > 1) {
      filled += applyRowMarks(mask, previousRowMarks, (y - 1) * width);
    }
    [previousRowMarks, rowMarks] = [rowMarks, previousRowMarks];
  }

  if (height > 2) {
    filled += applyRowMarks(mask, previousRowMarks, (height - 2) * width);
  }

  return filled;
}

function applyRowMarks(mask: Float32Array, rowMarks: Uint8Array, rowOffset: number): number {
  let applied = 0;
  for (let x = 0; x < rowMarks.length; x += 1) {
    if (!rowMarks[x]) continue;
    mask[rowOffset + x] = 1;
    applied += 1;
  }
  return applied;
}

// Returns the same buffer on every call: a mask taken earlier is wiped, so finish with it first.
function takeZeroedMask(scratch: MaskScratch, pixelsCount: number): Float32Array {
  if (scratch.mask && scratch.mask.length === pixelsCount) {
    scratch.mask.fill(0);
  } else {
    scratch.mask = new Float32Array(pixelsCount);
  }
  return scratch.mask;
}

function applyWhiteMaskToPng(options: ApplyMaskOptions): {
  recoloredPixels: number;
  forcedOpaquePixels: number;
} {
  const { png, mask, targetRgb, premultiplied, forceOpaqueOnStrongMask = false } = options;
  const pixelsCount = png.width * png.height;
  let recoloredPixels = 0;
  let forcedOpaquePixels = 0;

  for (let pixelIndex = 0; pixelIndex < pixelsCount; pixelIndex += 1) {
    const weight = mask[pixelIndex]!;
    if (weight <= 0) continue;

    const dataIndex = pixelIndex * 4;
    const alpha = png.data[dataIndex + 3]!;
    if (alpha === 0) continue;

    const rgbPixel = readWorkingRgb(png.data, dataIndex, alpha, premultiplied);
    const nextRed = rgbPixel.red + (targetRgb.r - rgbPixel.red) * weight;
    const nextGreen = rgbPixel.green + (targetRgb.g - rgbPixel.green) * weight;
    const nextBlue = rgbPixel.blue + (targetRgb.b - rgbPixel.blue) * weight;

    writeWorkingRgb(png.data, dataIndex, alpha, premultiplied, nextRed, nextGreen, nextBlue);

    if (forceOpaqueOnStrongMask && weight >= 0.92 && alpha <= 40) {
      png.data[dataIndex + 3] = 255;
      writeWorkingRgb(png.data, dataIndex, 255, premultiplied, targetRgb.r, targetRgb.g, targetRgb.b);
      forcedOpaquePixels += 1;
    }

    recoloredPixels += 1;
  }

  return { recoloredPixels, forcedOpaquePixels };
}

function measureResidualNearWhitePixels(options: {
  png: RasterImage;
  premultiplied: boolean;
  minAlpha?: number;
  lowAlphaThreshold?: number;
  strictThreshold?: number;
  strictMaxSaturation?: number;
  aggressiveThreshold?: number;
  aggressiveMaxSaturation?: number;
}): {
  strictWhitePixels: number;
  aggressiveWhitePixels: number;
  strictLowAlphaWhitePixels: number;
  aggressiveLowAlphaWhitePixels: number;
} {
  const {
    png,
    premultiplied,
    minAlpha = 0,
    lowAlphaThreshold = 40,
    strictThreshold = 254,
    strictMaxSaturation = 0.25,
    aggressiveThreshold = 252,
    aggressiveMaxSaturation = 0.03,
  } = options;
  const pixelsCount = png.width * png.height;

  let strictWhitePixels = 0;
  let aggressiveWhitePixels = 0;
  let strictLowAlphaWhitePixels = 0;
  let aggressiveLowAlphaWhitePixels = 0;

  for (let pixelIndex = 0; pixelIndex < pixelsCount; pixelIndex += 1) {
    const dataIndex = pixelIndex * 4;
    const alpha = png.data[dataIndex + 3]!;
    if (alpha <= minAlpha) continue;

    const rgbPixel = readWorkingRgb(png.data, dataIndex, alpha, premultiplied);
    const { red, green, blue } = rgbPixel;
    const isStrict = isNearWhitePixel(red, green, blue, strictThreshold, strictMaxSaturation);
    const isAggressive = isNearWhitePixel(
      red,
      green,
      blue,
      aggressiveThreshold,
      aggressiveMaxSaturation,
    );

    if (isStrict) {
      strictWhitePixels += 1;
      if (alpha <= lowAlphaThreshold) {
        strictLowAlphaWhitePixels += 1;
      }
    }

    if (isAggressive) {
      aggressiveWhitePixels += 1;
      if (alpha <= lowAlphaThreshold) {
        aggressiveLowAlphaWhitePixels += 1;
      }
    }
  }

  return {
    strictWhitePixels,
    aggressiveWhitePixels,
    strictLowAlphaWhitePixels,
    aggressiveLowAlphaWhitePixels,
  };
}

// ---------------------------------------------------------------------------
// Raster recolor (in-place, synchronous)
// ---------------------------------------------------------------------------

// Feathering of the photoshop_like mask (dilate, then box blur); null when the mode does not feather.
function resolveFeatherRadii(
  mode: unknown,
  featherPx: unknown,
): { dilateRadius: number; blurRadius: number } | null {
  const safeFeatherPx = Number.isFinite(Number(featherPx)) ? Math.max(0, Number(featherPx)) : 0;
  const isPhotoshopLike = String(mode ?? "").trim().toLowerCase() === "photoshop_like";
  if (!isPhotoshopLike || safeFeatherPx <= 0.34) return null;
  return {
    blurRadius: Math.max(1, Math.round(safeFeatherPx)),
    dilateRadius: Math.max(1, Math.round(safeFeatherPx * 0.5)),
  };
}

// Two pinhole passes read 1 px each; the rest is slack.
const RECOLOR_REACH_BASE_PX = 6;

// Recoloring only a cut of the page around `rectPt` (the engraving zone) instead of whole pages.
type ContentCut = {
  rectPt: RectPt;
  marginPx: number;
  pages: number;
  fallbackPages: number;
  outsidePixels: number;
};

// How far from a visible pixel the recolor passes read or write the mask. A raster cut that keeps
// this margin around every visible pixel recolors exactly like the whole page. Equality needs only
// a margin wider than the largest dilate radius (the engraving zone tests pin that); dilate + blur
// keeps every read of the passes inside the cut.
function recolorReachPx(passes: Array<{ mode: unknown; featherPx: unknown }>): number {
  let featherReach = 0;
  for (const pass of passes) {
    const feather = resolveFeatherRadii(pass.mode, pass.featherPx);
    if (feather) featherReach = Math.max(featherReach, feather.dilateRadius + feather.blurRadius);
  }
  return RECOLOR_REACH_BASE_PX + featherReach;
}

// A cut is written back as a page image with zeros around it, which equals the sanitized page
// only without stripSoftMask and with sanitizing on; otherwise whole pages are recolored (null).
function planContentCut(options: {
  contentRectPt: RectPt | null | undefined;
  stripSoftMask: boolean;
  sanitizeTransparentRgb: boolean;
  passes: Array<{ mode: unknown; featherPx: unknown }>;
}): ContentCut | null {
  const { contentRectPt, stripSoftMask, sanitizeTransparentRgb, passes } = options;
  if (!contentRectPt || stripSoftMask || !sanitizeTransparentRgb) return null;
  return { rectPt: contentRectPt, marginPx: recolorReachPx(passes), pages: 0, fallbackPages: 0, outsidePixels: 0 };
}

function countContentCutPage(cut: ContentCut | null, page: PageRaster): void {
  if (!cut) return;
  if (page.placement) cut.pages += 1;
  if (page.contentRectFallback) cut.fallbackPages += 1;
  cut.outsidePixels += page.visiblePixelsOutsideContent;
}

// Present only when the cut was used. A fallback page drew outside the rectangle and was
// recolored whole, with the memory and CPU of a full page.
function contentCutStats(cut: ContentCut | null): Record<string, number> {
  if (!cut) return {};
  return {
    content_rect_pages: cut.pages,
    content_rect_fallback_pages: cut.fallbackPages,
    content_rect_outside_pixels: cut.outsidePixels,
  };
}

function recolorWhiteRasterInPlace(options: RecolorWhiteOptions): RecolorWhiteStats {
  const {
    raster: png,
    maskScratch,
    targetRgb,
    threshold,
    maxSaturation,
    mode,
    labDeltaEMax,
    labSoftness,
    minLightness,
    featherPx,
    minAlpha,
    cleanupPasses = 1,
    cleanupMinChannel = 248,
    cleanupMaxSaturation = 0.35,
    hardCleanupPasses = 0,
    hardCleanupMinChannel = 246,
    hardCleanupMinLightness = 98.5,
    hardCleanupDeltaEMax = 14,
    hardCleanupMaxSaturation = 0.6,
    sanitizeTransparentRgb = true,
  } = options;

  const pixelsCount = png.width * png.height;
  const premultiplied = detectPremultipliedAlpha(png, options.pagePlacement);
  const safeMode = String(mode ?? "threshold").trim().toLowerCase();
  const safeMinAlpha = Number.isFinite(Number(minAlpha))
    ? Math.max(0, Math.min(255, Number(minAlpha)))
    : 1;
  const safeCleanupPasses = Number.isFinite(Number(cleanupPasses))
    ? Math.max(0, Math.min(3, Math.floor(Number(cleanupPasses))))
    : 1;
  const safeCleanupMinChannel = Number.isFinite(Number(cleanupMinChannel))
    ? Math.max(0, Math.min(255, Math.round(Number(cleanupMinChannel))))
    : 252;
  const safeCleanupMaxSaturation = Number.isFinite(Number(cleanupMaxSaturation))
    ? Math.max(0, Math.min(1, Number(cleanupMaxSaturation)))
    : 0.25;
  const safeHardCleanupPasses = Number.isFinite(Number(hardCleanupPasses))
    ? Math.max(0, Math.min(5, Math.floor(Number(hardCleanupPasses))))
    : 0;
  const safeHardCleanupMinChannel = Number.isFinite(Number(hardCleanupMinChannel))
    ? Math.max(0, Math.min(255, Math.round(Number(hardCleanupMinChannel))))
    : 246;
  const safeHardCleanupMinLightness = Number.isFinite(Number(hardCleanupMinLightness))
    ? Math.max(0, Math.min(100, Number(hardCleanupMinLightness)))
    : 98.5;
  const safeHardCleanupDeltaEMax = Number.isFinite(Number(hardCleanupDeltaEMax))
    ? Math.max(0.1, Number(hardCleanupDeltaEMax))
    : 14;
  const safeHardCleanupMaxSaturation = Number.isFinite(Number(hardCleanupMaxSaturation))
    ? Math.max(0, Math.min(1, Number(hardCleanupMaxSaturation)))
    : 0.6;
  const safeSanitizeTransparentRgb = Boolean(sanitizeTransparentRgb);

  let selectedMask: Float32Array;
  if (safeMode === "photoshop_like") {
    selectedMask = buildPhotoshopLikeWhiteMask({
      png,
      mask: takeZeroedMask(maskScratch, pixelsCount),
      threshold,
      maxSaturation,
      minAlpha: safeMinAlpha,
      labDeltaEMax,
      labSoftness,
      minLightness,
      premultiplied,
    });
  } else {
    selectedMask = buildThresholdWhiteMask({
      png,
      mask: takeZeroedMask(maskScratch, pixelsCount),
      threshold,
      maxSaturation,
      minAlpha: safeMinAlpha,
      premultiplied,
    });
  }

  let filledHolePixels = fillMaskPinholes({ png, mask: selectedMask });

  const feather = resolveFeatherRadii(safeMode, featherPx);
  if (feather) {
    const { blurRadius, dilateRadius } = feather;
    // Dilate first: expands detected white regions outward to cover anti-aliased
    // edge pixels before blurring for smooth feathering.
    dilateMaskInPlace(selectedMask, png.width, png.height, dilateRadius);
    blurMaskInPlace(selectedMask, png.width, png.height, blurRadius);
    filledHolePixels += fillMaskPinholes({
      png,
      mask: selectedMask,
      minNeighborMask: 0.92,
      maxAlpha: 18,
      minNeighbors: 7,
    });
  }

  const recolorStats = applyWhiteMaskToPng({
    png,
    mask: selectedMask,
    targetRgb,
    premultiplied,
    forceOpaqueOnStrongMask: true,
  });

  let cleanupReplacedPixels = 0;
  let cleanupCandidatePixels = 0;
  let cleanupPassesUsed = 0;

  for (let passIndex = 0; passIndex < safeCleanupPasses; passIndex += 1) {
    const cleanup = buildResidualWhiteCleanupMask({
      png,
      mask: takeZeroedMask(maskScratch, pixelsCount),
      minAlpha: safeMinAlpha,
      premultiplied,
      strictMinChannel: safeCleanupMinChannel,
      strictMaxSaturation: safeCleanupMaxSaturation,
    });
    if (cleanup.candidatePixels <= 0) break;

    const cleanupStats = applyWhiteMaskToPng({
      png,
      mask: cleanup.mask,
      targetRgb,
      premultiplied,
      forceOpaqueOnStrongMask: true,
    });

    cleanupCandidatePixels += cleanup.candidatePixels;
    cleanupReplacedPixels += cleanupStats.recoloredPixels;
    cleanupPassesUsed += 1;

    if (cleanupStats.recoloredPixels <= 0) break;
  }

  let hardCleanupReplacedPixels = 0;
  let hardCleanupCandidatePixels = 0;
  let hardCleanupPassesUsed = 0;

  for (let passIndex = 0; passIndex < safeHardCleanupPasses; passIndex += 1) {
    const hardCleanup = buildHardWhiteCleanupMask({
      png,
      mask: takeZeroedMask(maskScratch, pixelsCount),
      minAlpha: safeMinAlpha,
      premultiplied,
      hardMinChannel: safeHardCleanupMinChannel,
      hardMinLightness: safeHardCleanupMinLightness,
      hardDeltaEMax: safeHardCleanupDeltaEMax,
      hardMaxSaturation: safeHardCleanupMaxSaturation,
    });
    if (hardCleanup.candidatePixels <= 0) break;

    const hardCleanupStats = applyWhiteMaskToPng({
      png,
      mask: hardCleanup.mask,
      targetRgb,
      premultiplied,
      forceOpaqueOnStrongMask: true,
    });

    hardCleanupCandidatePixels += hardCleanup.candidatePixels;
    hardCleanupReplacedPixels += hardCleanupStats.recoloredPixels;
    hardCleanupPassesUsed += 1;

    if (hardCleanupStats.recoloredPixels <= 0) break;
  }

  const zeroedTransparentPixels = safeSanitizeTransparentRgb
    ? sanitizeTransparentRgbInPlace(png)
    : 0;
  const residualWhite = measureResidualNearWhitePixels({
    png,
    premultiplied,
    minAlpha: 0,
  });

  return {
    replacedPixels: recolorStats.recoloredPixels,
    filledHolePixels,
    forcedOpaquePixels: recolorStats.forcedOpaquePixels,
    cleanupPassesUsed,
    cleanupCandidatePixels,
    cleanupReplacedPixels,
    hardCleanupPassesUsed,
    hardCleanupCandidatePixels,
    hardCleanupReplacedPixels,
    zeroedTransparentPixels,
    residualStrictWhitePixels: residualWhite.strictWhitePixels,
    residualAggressiveWhitePixels: residualWhite.aggressiveWhitePixels,
    residualStrictLowAlphaWhitePixels: residualWhite.strictLowAlphaWhitePixels,
    residualAggressiveLowAlphaWhitePixels: residualWhite.aggressiveLowAlphaWhitePixels,
    mode: safeMode,
    premultiplied_input: premultiplied,
  };
}

// ---------------------------------------------------------------------------
// Separable mask filters (feathering blur and dilation)
// ---------------------------------------------------------------------------

type LineFilter = (source: Float32Array, target: Float32Array, length: number, radius: number) => void;

const MASK_COLUMN_BLOCK = 16;

// Runs `filterLine` over every row, then every column, of `mask` in place. Each line is copied
// out before filtering, so results equal a pass through a full-size temp buffer.
function applySeparableFilterInPlace(
  mask: Float32Array,
  width: number,
  height: number,
  radius: number,
  filterLine: LineFilter,
): void {
  const rowSource = new Float32Array(width);
  const rowTarget = new Float32Array(width);
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    rowSource.set(mask.subarray(rowOffset, rowOffset + width));
    filterLine(rowSource, rowTarget, width, radius);
    mask.set(rowTarget, rowOffset);
  }

  // Columns go in blocks: copying a block row by row reads whole cache lines of the mask.
  const blockSource = new Float32Array(MASK_COLUMN_BLOCK * height);
  const blockTarget = new Float32Array(MASK_COLUMN_BLOCK * height);
  for (let blockX = 0; blockX < width; blockX += MASK_COLUMN_BLOCK) {
    const blockWidth = Math.min(MASK_COLUMN_BLOCK, width - blockX);
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * width + blockX;
      for (let column = 0; column < blockWidth; column += 1) {
        blockSource[column * height + y] = mask[rowOffset + column]!;
      }
    }
    for (let column = 0; column < blockWidth; column += 1) {
      const lineStart = column * height;
      filterLine(
        blockSource.subarray(lineStart, lineStart + height),
        blockTarget.subarray(lineStart, lineStart + height),
        height,
        radius,
      );
    }
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * width + blockX;
      for (let column = 0; column < blockWidth; column += 1) {
        mask[rowOffset + column] = blockTarget[column * height + y]!;
      }
    }
  }
}

function boxBlurLine(source: Float32Array, target: Float32Array, length: number, radius: number): void {
  const kernelSize = radius * 2 + 1;
  let sum = 0;

  for (let index = -radius; index <= radius; index += 1) {
    sum += source[clamp(index, 0, length - 1)]!;
  }

  for (let index = 0; index < length; index += 1) {
    target[index] = sum / kernelSize;
    const removeIndex = clamp(index - radius, 0, length - 1);
    const addIndex = clamp(index + radius + 1, 0, length - 1);
    sum += source[addIndex]! - source[removeIndex]!;
  }
}

// Max-filter: expands the mask outward to catch anti-aliased edge pixels next to white regions.
function dilateMaxLine(source: Float32Array, target: Float32Array, length: number, radius: number): void {
  for (let index = 0; index < length; index += 1) {
    let maxVal = 0;
    for (let offset = -radius; offset <= radius; offset += 1) {
      const val = source[clamp(index + offset, 0, length - 1)]!;
      if (val > maxVal) maxVal = val;
    }
    target[index] = maxVal;
  }
}

function blurMaskInPlace(
  mask: Float32Array,
  width: number,
  height: number,
  radius: number,
): void {
  if (radius <= 0) return;
  applySeparableFilterInPlace(mask, width, height, radius, boxBlurLine);
}

function dilateMaskInPlace(
  mask: Float32Array,
  width: number,
  height: number,
  radius: number,
): void {
  if (radius <= 0) return;
  applySeparableFilterInPlace(mask, width, height, radius, dilateMaxLine);
}

// ---------------------------------------------------------------------------
// PDF rebuild helpers
// ---------------------------------------------------------------------------

type PageSizePt = { widthPt: number; heightPt: number };

type RecoloredPageKind = "full_page" | "opaque_crop" | "soft_mask_fallback" | "empty";

async function readPdfPageSizes(pdfPath: string): Promise<PageSizePt[]> {
  const sourceDoc = await PDFDocument.load(await fsp.readFile(pdfPath));
  return sourceDoc.getPages().map((page) => ({ widthPt: page.getWidth(), heightPt: page.getHeight() }));
}

function findNonTransparentBoundingBox(png: RasterImage): BboxType | null {
  const width = png.width;
  const height = png.height;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = png.data[(y * width + x) * 4 + 3]!;
      if (alpha === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

// RGB rows of the bbox flattened to opaque: working (un-premultiplied) colour where alpha > 0,
// black where the pixel is fully transparent.
function opaqueCropRgbRows(options: {
  raster: RasterImage;
  bbox: BboxType;
  premultiplied: boolean;
}): FillRows {
  const { raster, bbox, premultiplied } = options;

  return (firstRow, rowCount, out) => {
    let outIndex = 0;
    for (let y = firstRow; y < firstRow + rowCount; y += 1) {
      for (let x = 0; x < bbox.width; x += 1) {
        const sourceIndex = ((bbox.y + y) * raster.width + (bbox.x + x)) * 4;
        const alpha = raster.data[sourceIndex + 3]!;

        if (alpha > 0) {
          const rgbPixel = readWorkingRgb(raster.data, sourceIndex, alpha, premultiplied);
          out[outIndex] = rgbPixel.red;
          out[outIndex + 1] = rgbPixel.green;
          out[outIndex + 2] = rgbPixel.blue;
        } else {
          out[outIndex] = 0;
          out[outIndex + 1] = 0;
          out[outIndex + 2] = 0;
        }

        outIndex += 3;
      }
    }
  };
}

function hasSignificantInternalTransparency(options: { png: RasterImage; bbox: BboxType }): boolean {
  const { png, bbox } = options;
  const totalPixels = bbox.width * bbox.height;
  if (totalPixels <= 0) return false;

  let transparentPixels = 0;

  for (let y = bbox.y; y < bbox.y + bbox.height; y += 1) {
    for (let x = bbox.x; x < bbox.x + bbox.width; x += 1) {
      const alpha = png.data[(y * png.width + x) * 4 + 3]!;
      if (alpha === 0) transparentPixels += 1;
    }
  }

  const ratio = transparentPixels / totalPixels;
  return transparentPixels > 1200 && ratio > 0.01;
}

// Adds the output page for one recolored raster. With stripSoftMask the visible bbox becomes an
// opaque crop, unless allowSoftMaskFallback keeps the alpha for pages with internal holes.
// A raster cut (`placement`) is written as the whole page image; it is only used without stripSoftMask.
async function appendRecoloredPage(options: {
  outDoc: PDFDocument;
  raster: RasterImage;
  placement: PagePlacement | null;
  pageSize: PageSizePt;
  stripSoftMask: boolean;
  allowSoftMaskFallback: boolean;
}): Promise<RecoloredPageKind> {
  const { outDoc, raster, placement, stripSoftMask, allowSoftMaskFallback } = options;
  const { widthPt, heightPt } = options.pageSize;
  const outPage = outDoc.addPage([widthPt, heightPt]);
  const fullPage = { x: 0, y: 0, width: widthPt, height: heightPt };

  if (placement) {
    if (stripSoftMask) throw new Error("A raster cut cannot be written with stripSoftMask.");
    drawImageXObject(outPage, await embedRgbaRasterAsPage(outDoc, raster, placement), fullPage);
    return "full_page";
  }

  if (!stripSoftMask) {
    drawImageXObject(outPage, await embedRgbaRaster(outDoc, raster), fullPage);
    return "full_page";
  }

  const premultiplied = detectPremultipliedAlpha(raster);
  const bbox = findNonTransparentBoundingBox(raster);
  if (!bbox) return "empty";

  if (allowSoftMaskFallback && hasSignificantInternalTransparency({ png: raster, bbox })) {
    drawImageXObject(outPage, await embedRgbaRaster(outDoc, raster), fullPage);
    return "soft_mask_fallback";
  }

  const cropRef = await embedImageXObject(outDoc, {
    width: bbox.width,
    height: bbox.height,
    fillRgbRows: opaqueCropRgbRows({ raster, bbox, premultiplied }),
  });
  drawImageXObject(outPage, cropRef, {
    x: (bbox.x / raster.width) * widthPt,
    y: ((raster.height - (bbox.y + bbox.height)) / raster.height) * heightPt,
    width: (bbox.width / raster.width) * widthPt,
    height: (bbox.height / raster.height) * heightPt,
  });
  return "opaque_crop";
}

// ---------------------------------------------------------------------------
// Main white replacement pipeline
// ---------------------------------------------------------------------------

async function replaceWhiteInPdfWithOffWhiteInPlace(
  options: ReplaceWhiteOptions,
): Promise<Record<string, unknown>> {
  const {
    filePath,
    offWhiteHex = "F7F6F2",
    threshold = 245,
    maxSaturation = 0.12,
    dpi = 300,
    stripSoftMask = false,
    mode = "threshold",
    labDeltaEMax = 20,
    labSoftness = 8,
    minLightness = 87,
    featherPx = 0.8,
    minAlpha = 0,
    cleanupPasses = 1,
    cleanupMinChannel = 248,
    cleanupMaxSaturation = 0.35,
    hardCleanupPasses = 0,
    hardCleanupMinChannel = 246,
    hardCleanupMinLightness = 98.5,
    hardCleanupDeltaEMax = 14,
    hardCleanupMaxSaturation = 0.6,
    sanitizeTransparentRgb = true,
    allowSoftMaskFallback = false,
  } = options;

  await ensureGhostscriptAvailable();

  const targetRgb = parseHexColor(offWhiteHex);
  const safeThreshold = Number.isFinite(Number(threshold))
    ? Math.max(0, Math.min(255, Number(threshold)))
    : 245;
  const safeMaxSaturation = Number.isFinite(Number(maxSaturation))
    ? Math.max(0, Math.min(1, Number(maxSaturation)))
    : 0.12;
  const safeDpi = Number.isFinite(Number(dpi)) ? Math.max(72, Number(dpi)) : 300;
  const safeMode = String(mode ?? "threshold").trim().toLowerCase();
  const safeLabDeltaEMax = Number.isFinite(Number(labDeltaEMax))
    ? Math.max(0.1, Number(labDeltaEMax))
    : 20;
  const safeLabSoftness = Number.isFinite(Number(labSoftness))
    ? Math.max(0.01, Number(labSoftness))
    : 8;
  const safeMinLightness = Number.isFinite(Number(minLightness))
    ? Math.max(0, Math.min(100, Number(minLightness)))
    : 87;
  const safeFeatherPx = Number.isFinite(Number(featherPx))
    ? Math.max(0, Number(featherPx))
    : 0.8;
  const safeMinAlpha = Number.isFinite(Number(minAlpha))
    ? Math.max(0, Math.min(255, Number(minAlpha)))
    : 1;
  const safeCleanupPasses = Number.isFinite(Number(cleanupPasses))
    ? Math.max(0, Math.min(3, Math.floor(Number(cleanupPasses))))
    : 1;
  const safeCleanupMinChannel = Number.isFinite(Number(cleanupMinChannel))
    ? Math.max(0, Math.min(255, Math.round(Number(cleanupMinChannel))))
    : 248;
  const safeCleanupMaxSaturation = Number.isFinite(Number(cleanupMaxSaturation))
    ? Math.max(0, Math.min(1, Number(cleanupMaxSaturation)))
    : 0.35;
  const safeHardCleanupPasses = Number.isFinite(Number(hardCleanupPasses))
    ? Math.max(0, Math.min(5, Math.floor(Number(hardCleanupPasses))))
    : 0;
  const safeHardCleanupMinChannel = Number.isFinite(Number(hardCleanupMinChannel))
    ? Math.max(0, Math.min(255, Math.round(Number(hardCleanupMinChannel))))
    : 246;
  const safeHardCleanupMinLightness = Number.isFinite(Number(hardCleanupMinLightness))
    ? Math.max(0, Math.min(100, Number(hardCleanupMinLightness)))
    : 98.5;
  const safeHardCleanupDeltaEMax = Number.isFinite(Number(hardCleanupDeltaEMax))
    ? Math.max(0.1, Number(hardCleanupDeltaEMax))
    : 14;
  const safeHardCleanupMaxSaturation = Number.isFinite(Number(hardCleanupMaxSaturation))
    ? Math.max(0, Math.min(1, Number(hardCleanupMaxSaturation)))
    : 0.6;
  const safeSanitizeTransparentRgb = Boolean(sanitizeTransparentRgb);
  const safeAllowSoftMaskFallback = Boolean(allowSoftMaskFallback);

  const tempDir = path.join(
    path.dirname(filePath),
    `.tmp-white-recolor-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const pngPattern = path.join(tempDir, "page-%04d.png");
  const outputPdfPath = `${filePath}.recolor.tmp.pdf`;

  await fsp.mkdir(tempDir, { recursive: true });

  try {
    await rasterizePdfToPngs({ filePath, outputPattern: pngPattern, dpi: safeDpi });

    const pngFiles = (await fsp.readdir(tempDir))
      .filter((fileName) => fileName.toLowerCase().endsWith(".png"))
      .sort((left, right) => left.localeCompare(right))
      .map((fileName) => path.join(tempDir, fileName));

    if (pngFiles.length === 0) {
      throw new Error("Rasterization produced no pages.");
    }

    const pageSizes = await readPdfPageSizes(filePath);
    if (pageSizes.length !== pngFiles.length) {
      throw new Error(
        `Rasterization page count mismatch: source=${pageSizes.length}, png=${pngFiles.length}`,
      );
    }

    let replacedPixels = 0;
    let filledHolePixels = 0;
    let forcedOpaquePixels = 0;
    let premultipliedPages = 0;
    let cleanupPassesUsed = 0;
    let cleanupCandidatePixels = 0;
    let cleanupReplacedPixels = 0;
    let hardCleanupPassesUsed = 0;
    let hardCleanupCandidatePixels = 0;
    let hardCleanupReplacedPixels = 0;
    let zeroedTransparentPixels = 0;
    let residualStrictWhitePixels = 0;
    let residualAggressiveWhitePixels = 0;
    let residualStrictLowAlphaWhitePixels = 0;
    let residualAggressiveLowAlphaWhitePixels = 0;

    // Second pass: an extra recolor on the same raster before its page is assembled.
    // This avoids a separate GhostScript rasterize+rebuild cycle for the final strict cleanup.
    let sp2ReplacedPixels = 0;
    let sp2ResidualStrict = 0;
    let sp2ResidualAggressive = 0;
    let sp2ResidualStrictLowAlpha = 0;
    let sp2ResidualAggressiveLowAlpha = 0;
    const sp = options.secondPass ?? null;
    let softMaskFallbackPages = 0;
    let opaqueCropPages = 0;
    const outDoc = await PDFDocument.create();

    const cut = planContentCut({
      contentRectPt: options.contentRectPt,
      stripSoftMask: Boolean(stripSoftMask),
      sanitizeTransparentRgb: safeSanitizeTransparentRgb,
      passes: [
        { mode: safeMode, featherPx: safeFeatherPx },
        ...(sp ? [{ mode: sp.mode ?? safeMode, featherPx: sp.featherPx ?? 0 }] : []),
      ],
    });

    // One page at a time: the raster stays in memory from decode through recolor to the PDF
    // image, and one mask buffer serves every pass of the page.
    for (const [pageIndex, pngPath] of pngFiles.entries()) {
      const pageSize = pageSizes[pageIndex]!;
      const pageRaster = await decodePageRaster({
        pngPath,
        contentRectPt: cut?.rectPt ?? null,
        pageHeightPt: pageSize.heightPt,
        dpi: safeDpi,
        marginPx: cut?.marginPx ?? 0,
      });
      countContentCutPage(cut, pageRaster);
      const { raster, placement } = pageRaster;
      const maskScratch: MaskScratch = { mask: null };
      const stats = recolorWhiteRasterInPlace({
        raster,
        pagePlacement: placement,
        maskScratch,
        targetRgb,
        threshold: safeThreshold,
        maxSaturation: safeMaxSaturation,
        mode: safeMode,
        labDeltaEMax: safeLabDeltaEMax,
        labSoftness: safeLabSoftness,
        minLightness: safeMinLightness,
        featherPx: safeFeatherPx,
        minAlpha: safeMinAlpha,
        cleanupPasses: safeCleanupPasses,
        cleanupMinChannel: safeCleanupMinChannel,
        cleanupMaxSaturation: safeCleanupMaxSaturation,
        hardCleanupPasses: safeHardCleanupPasses,
        hardCleanupMinChannel: safeHardCleanupMinChannel,
        hardCleanupMinLightness: safeHardCleanupMinLightness,
        hardCleanupDeltaEMax: safeHardCleanupDeltaEMax,
        hardCleanupMaxSaturation: safeHardCleanupMaxSaturation,
        sanitizeTransparentRgb: safeSanitizeTransparentRgb,
      });
      replacedPixels += stats.replacedPixels;
      filledHolePixels += stats.filledHolePixels;
      forcedOpaquePixels += stats.forcedOpaquePixels;
      cleanupPassesUsed += stats.cleanupPassesUsed;
      cleanupCandidatePixels += stats.cleanupCandidatePixels;
      cleanupReplacedPixels += stats.cleanupReplacedPixels;
      hardCleanupPassesUsed += stats.hardCleanupPassesUsed;
      hardCleanupCandidatePixels += stats.hardCleanupCandidatePixels;
      hardCleanupReplacedPixels += stats.hardCleanupReplacedPixels;
      // Pixels outside a cut are sanitized by never being stored; count them like the page pass would.
      zeroedTransparentPixels += stats.zeroedTransparentPixels + pageRaster.transparentRgbPixelsOutside;
      residualStrictWhitePixels += stats.residualStrictWhitePixels;
      residualAggressiveWhitePixels += stats.residualAggressiveWhitePixels;
      residualStrictLowAlphaWhitePixels += stats.residualStrictLowAlphaWhitePixels;
      residualAggressiveLowAlphaWhitePixels += stats.residualAggressiveLowAlphaWhitePixels;
      if (stats.premultiplied_input) premultipliedPages += 1;

      if (sp) {
        const sp2Stats = recolorWhiteRasterInPlace({
          raster,
          pagePlacement: placement,
          maskScratch,
          targetRgb,
          threshold: sp.threshold ?? safeThreshold,
          maxSaturation: sp.maxSaturation ?? safeMaxSaturation,
          mode: sp.mode ?? safeMode,
          labDeltaEMax: sp.labDeltaEMax ?? safeLabDeltaEMax,
          labSoftness: sp.labSoftness ?? safeLabSoftness,
          minLightness: sp.minLightness ?? safeMinLightness,
          featherPx: sp.featherPx ?? 0,
          minAlpha: sp.minAlpha ?? 0,
          cleanupPasses: sp.cleanupPasses ?? 0,
          cleanupMinChannel: sp.cleanupMinChannel ?? safeCleanupMinChannel,
          cleanupMaxSaturation: sp.cleanupMaxSaturation ?? safeCleanupMaxSaturation,
          hardCleanupPasses: sp.hardCleanupPasses ?? 0,
          hardCleanupMinChannel: sp.hardCleanupMinChannel ?? safeHardCleanupMinChannel,
          hardCleanupMinLightness: sp.hardCleanupMinLightness ?? safeHardCleanupMinLightness,
          hardCleanupDeltaEMax: sp.hardCleanupDeltaEMax ?? safeHardCleanupDeltaEMax,
          hardCleanupMaxSaturation: sp.hardCleanupMaxSaturation ?? safeHardCleanupMaxSaturation,
          sanitizeTransparentRgb: sp.sanitizeTransparentRgb ?? safeSanitizeTransparentRgb,
        });
        sp2ReplacedPixels += sp2Stats.replacedPixels;
        sp2ResidualStrict += sp2Stats.residualStrictWhitePixels;
        sp2ResidualAggressive += sp2Stats.residualAggressiveWhitePixels;
        sp2ResidualStrictLowAlpha += sp2Stats.residualStrictLowAlphaWhitePixels;
        sp2ResidualAggressiveLowAlpha += sp2Stats.residualAggressiveLowAlphaWhitePixels;
      }
      // Drop the mask before the page is deflated, so it is not held alongside the encoder output.
      maskScratch.mask = null;

      const pageKind = await appendRecoloredPage({
        outDoc,
        raster,
        placement,
        pageSize,
        stripSoftMask: Boolean(stripSoftMask),
        allowSoftMaskFallback: safeAllowSoftMaskFallback,
      });
      if (pageKind === "opaque_crop") opaqueCropPages += 1;
      if (pageKind === "soft_mask_fallback") softMaskFallbackPages += 1;
    }

    if (sp) {
      // Override outer residual counters so the return reflects the FINAL state (after both passes).
      residualStrictWhitePixels = sp2ResidualStrict;
      residualAggressiveWhitePixels = sp2ResidualAggressive;
      residualStrictLowAlphaWhitePixels = sp2ResidualStrictLowAlpha;
      residualAggressiveLowAlphaWhitePixels = sp2ResidualAggressiveLowAlpha;
    }

    await fsp.writeFile(outputPdfPath, await outDoc.save());
    const stripSoftMaskApplied = opaqueCropPages > 0 && softMaskFallbackPages === 0;

    await fsp.rename(outputPdfPath, filePath);

    return {
      applied: true,
      target_hex: targetRgb.hex,
      threshold: safeThreshold,
      max_saturation: safeMaxSaturation,
      dpi: safeDpi,
      mode: safeMode,
      lab_delta_e_max: safeLabDeltaEMax,
      lab_softness: safeLabSoftness,
      min_lightness: safeMinLightness,
      feather_px: safeFeatherPx,
      min_alpha: safeMinAlpha,
      cleanup_passes: safeCleanupPasses,
      cleanup_min_channel: safeCleanupMinChannel,
      cleanup_max_saturation: safeCleanupMaxSaturation,
      hard_cleanup_passes: safeHardCleanupPasses,
      hard_cleanup_min_channel: safeHardCleanupMinChannel,
      hard_cleanup_min_lightness: safeHardCleanupMinLightness,
      hard_cleanup_delta_e_max: safeHardCleanupDeltaEMax,
      hard_cleanup_max_saturation: safeHardCleanupMaxSaturation,
      sanitize_transparent_rgb: safeSanitizeTransparentRgb,
      allow_soft_mask_fallback: safeAllowSoftMaskFallback,
      pages: pngFiles.length,
      replaced_pixels: replacedPixels,
      filled_hole_pixels: filledHolePixels,
      forced_opaque_pixels: forcedOpaquePixels,
      cleanup_passes_used: cleanupPassesUsed,
      cleanup_candidate_pixels: cleanupCandidatePixels,
      cleanup_replaced_pixels: cleanupReplacedPixels,
      hard_cleanup_passes_used: hardCleanupPassesUsed,
      hard_cleanup_candidate_pixels: hardCleanupCandidatePixels,
      hard_cleanup_replaced_pixels: hardCleanupReplacedPixels,
      zeroed_transparent_pixels: zeroedTransparentPixels,
      residual_strict_white_pixels: residualStrictWhitePixels,
      residual_aggressive_white_pixels: residualAggressiveWhitePixels,
      residual_strict_low_alpha_white_pixels: residualStrictLowAlphaWhitePixels,
      residual_aggressive_low_alpha_white_pixels: residualAggressiveLowAlphaWhitePixels,
      premultiplied_pages: premultipliedPages,
      strip_soft_mask_requested: Boolean(stripSoftMask),
      strip_soft_mask_applied: stripSoftMaskApplied,
      strip_soft_mask_opaque_pages: opaqueCropPages,
      strip_soft_mask_fallback_pages: softMaskFallbackPages,
      second_pass_applied: Boolean(sp),
      second_pass_replaced_pixels: sp2ReplacedPixels,
      second_pass_residual_strict_white_pixels: sp2ResidualStrict,
      second_pass_residual_aggressive_white_pixels: sp2ResidualAggressive,
      second_pass_residual_strict_low_alpha_white_pixels: sp2ResidualStrictLowAlpha,
      second_pass_residual_aggressive_low_alpha_white_pixels: sp2ResidualAggressiveLowAlpha,
      ...contentCutStats(cut),
    };
  } catch (error) {
    await fsp.rm(outputPdfPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Font loading
// ---------------------------------------------------------------------------

async function loadFont(fontPath: string): Promise<Font> {
  if (!fs.existsSync(fontPath)) {
    throw new Error(`Font file not found: ${fontPath}`);
  }
  const fontBytes = await fsp.readFile(fontPath);
  return fontkit.create(fontBytes);
}

async function loadOptionalFont(fontPath: unknown): Promise<Font | null> {
  const normalizedPath = String(fontPath ?? "").trim();
  if (!normalizedPath) return null;
  if (!fs.existsSync(normalizedPath)) return null;

  const fontBytes = await fsp.readFile(normalizedPath);
  return fontkit.create(fontBytes);
}

function createFontSet(primary: Font, fallbacks: Font[] = []): FontSet {
  const normalizedFallbacks = Array.isArray(fallbacks) ? fallbacks : [fallbacks];
  return { primary, fallbacks: normalizedFallbacks.filter(Boolean) };
}

// ---------------------------------------------------------------------------
// Text / grapheme utilities
// ---------------------------------------------------------------------------

function splitGraphemes(text: unknown): string[] {
  const value = String(text ?? "");
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter("uk", { granularity: "grapheme" });
    return Array.from(segmenter.segment(value), (item) => item.segment);
  }
  return Array.from(value);
}

function isMissingGlyph(glyph: Glyph | null | undefined): boolean {
  return !glyph || glyph.id === 0 || (glyph as GlyphInternal).name === ".notdef";
}

function hasDrawableGlyphOutline(glyph: Glyph | null | undefined): boolean {
  if (isMissingGlyph(glyph) || !glyph) return false;
  const pathInternal = glyph.path as unknown as FontkitPathInternal | undefined;
  return Boolean(pathInternal?.commands && pathInternal.commands.length > 0);
}

function tryResolveRunWithFonts(
  fontSet: FontSet,
  text: string,
): { font: Font; run: GlyphRun; hasDrawableGlyph: boolean } {
  const fonts = [fontSet.primary, ...fontSet.fallbacks];
  for (const font of fonts) {
    const run = font.layout(text);
    if (run.glyphs.some((glyph) => hasDrawableGlyphOutline(glyph))) {
      return { font, run, hasDrawableGlyph: true };
    }
  }

  return {
    font: fontSet.primary,
    run: fontSet.primary.layout(text),
    hasDrawableGlyph: false,
  };
}

function normalizeEmojiCodepointHex(value: unknown): string {
  return Number(value).toString(16).toLowerCase();
}

function emojiClusterToCodepointKeys(cluster: unknown): string[] {
  const codepoints = Array.from(String(cluster ?? "")).map((char) =>
    normalizeEmojiCodepointHex(char.codePointAt(0)),
  );
  const withVs16 = codepoints.join("-");
  const withoutVs16 = codepoints.filter((codepoint) => codepoint !== "fe0f").join("-");

  if (withoutVs16 && withoutVs16 !== withVs16) {
    return [withVs16, withoutVs16];
  }

  return withVs16 ? [withVs16] : [];
}

async function resolveAppleEmojiPngBuffer(
  cluster: unknown,
  emojiRuntime: EmojiRuntime | null,
  warnings: string[],
): Promise<Buffer | null> {
  if (!emojiRuntime || emojiRuntime.mode !== "apple_image") return null;

  const cacheKey = String(cluster ?? "");
  if (!cacheKey) return null;

  if (emojiRuntime.bytesCache.has(cacheKey)) {
    return emojiRuntime.bytesCache.get(cacheKey) ?? null;
  }

  const codepointKeys = emojiClusterToCodepointKeys(cacheKey);

  for (const codepointKey of codepointKeys) {
    if (emojiRuntime.assetsDir) {
      const localPath = path.join(emojiRuntime.assetsDir, `${codepointKey}.png`);
      try {
        const bytes = await fsp.readFile(localPath);
        emojiRuntime.bytesCache.set(cacheKey, bytes);
        return bytes;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }

    if (emojiRuntime.baseUrl) {
      const url = `${emojiRuntime.baseUrl}/${codepointKey}.png`;
      try {
        const response = await fetchWithTimeout(
          url,
          { method: "GET" },
          DEFAULT_EMOJI_REQUEST_TIMEOUT_MS,
        );
        if (response.ok) {
          const bytes = Buffer.from(await response.arrayBuffer());
          emojiRuntime.bytesCache.set(cacheKey, bytes);
          return bytes;
        }
      } catch {
        // Network/source failures are handled by fallback + warning below.
      }
    }
  }

  emojiRuntime.bytesCache.set(cacheKey, null);
  if (!emojiRuntime.missingWarned.has(cacheKey)) {
    warnings.push(`Не вдалося завантажити Apple emoji для "${cacheKey}".`);
    emojiRuntime.missingWarned.add(cacheKey);
  }
  return null;
}

function containsEmoji(text: unknown): boolean {
  return /\p{Extended_Pictographic}/u.test(String(text ?? ""));
}

function resolveClusterRuns(
  fontSet: FontSet,
  cluster: unknown,
  emojiRuntime: EmojiRuntime | null,
): Array<
  | { kind: "run"; font: Font; run: GlyphRun; hasDrawableGlyph: boolean }
  | { kind: "emoji"; cluster: string }
> {
  const text = String(cluster ?? "");
  if (!text) return [];

  const candidateTexts = [text];
  if (text.includes("\uFE0F")) {
    const withoutVs16 = text.replace(/\uFE0F/g, "");
    if (withoutVs16 && withoutVs16 !== text) {
      candidateTexts.push(withoutVs16);
    }
  }

  for (const candidateText of candidateTexts) {
    const resolved = tryResolveRunWithFonts(fontSet, candidateText);
    if (resolved.hasDrawableGlyph || /^\s+$/u.test(candidateText)) {
      return [{ kind: "run", ...resolved }];
    }
  }

  if (emojiRuntime?.mode === "apple_image" && containsEmoji(text)) {
    return [{ kind: "emoji", cluster: text }];
  }

  const decomposed = Array.from(text).filter((char) => char !== "\uFE0F" && char !== "\u200D");
  if (decomposed.length > 1) {
    return decomposed.flatMap((part) => resolveClusterRuns(fontSet, part, emojiRuntime));
  }

  const fallback = tryResolveRunWithFonts(fontSet, "?");
  return [{ kind: "run", ...fallback }];
}

// ---------------------------------------------------------------------------
// Text layout
// ---------------------------------------------------------------------------

function getLineLayout(
  fontSet: FontSet,
  text: string,
  fontSize: number,
  emojiRuntime: EmojiRuntime | null = null,
): LineLayout {
  const clusters = splitGraphemes(text);
  const segments: LineSegment[] = [];

  let penXPt = 0;
  let minXPt = Number.POSITIVE_INFINITY;
  let maxXPt = Number.NEGATIVE_INFINITY;

  for (const cluster of clusters) {
    const resolvedRuns = resolveClusterRuns(fontSet, cluster, emojiRuntime);
    for (const resolved of resolvedRuns) {
      if (resolved.kind === "emoji") {
        const emojiWidthPt = fontSize * EMOJI_SLOT_WIDTH_SCALE;
        const emojiStartXPt = penXPt;
        minXPt = Math.min(minXPt, emojiStartXPt);
        maxXPt = Math.max(maxXPt, emojiStartXPt + emojiWidthPt);
        segments.push({
          kind: "emoji",
          cluster: resolved.cluster,
          xPt: emojiStartXPt,
          widthPt: emojiWidthPt,
          heightPt: fontSize,
        });
        penXPt += emojiWidthPt;
        continue;
      }

      const runScale = fontSize / resolved.font.unitsPerEm;
      const runStartXPt = penXPt;
      let runPenUnits = 0;

      for (let index = 0; index < resolved.run.glyphs.length; index += 1) {
        const glyph = resolved.run.glyphs[index]!;
        const position = resolved.run.positions[index]!;
        if (hasDrawableGlyphOutline(glyph)) {
          const glyphMinXPt =
            runStartXPt + (runPenUnits + position.xOffset + glyph.bbox.minX) * runScale;
          const glyphMaxXPt =
            runStartXPt + (runPenUnits + position.xOffset + glyph.bbox.maxX) * runScale;
          minXPt = Math.min(minXPt, glyphMinXPt);
          maxXPt = Math.max(maxXPt, glyphMaxXPt);
        }
        runPenUnits += position.xAdvance;
      }

      segments.push({
        kind: "run",
        font: resolved.font,
        glyphs: resolved.run.glyphs,
        positions: resolved.run.positions,
        xPt: runStartXPt,
        scale: runScale,
      });

      penXPt += runPenUnits * runScale;
    }
  }

  if (!Number.isFinite(minXPt) || !Number.isFinite(maxXPt)) {
    minXPt = 0;
    maxXPt = penXPt;
  }

  return { segments, minX: minXPt, width: Math.max(0, maxXPt - minXPt) };
}

function getTextWidth(
  fontSet: FontSet,
  text: string,
  fontSize: number,
  emojiRuntime: EmojiRuntime | null = null,
): number {
  return getLineLayout(fontSet, text, fontSize, emojiRuntime).width;
}

function glyphPathToSvg(glyph: Glyph): string {
  const pathInternal = glyph.path as unknown as FontkitPathInternal | undefined;
  const commands: PathCommand[] = pathInternal?.commands ?? [];
  const parts: string[] = [];

  for (const command of commands) {
    const args = command.args ?? [];
    switch (command.command) {
      case "moveTo":
        parts.push(`M ${args[0]!} ${-args[1]!}`);
        break;
      case "lineTo":
        parts.push(`L ${args[0]!} ${-args[1]!}`);
        break;
      case "quadraticCurveTo":
        parts.push(`Q ${args[0]!} ${-args[1]!} ${args[2]!} ${-args[3]!}`);
        break;
      case "bezierCurveTo":
        parts.push(
          `C ${args[0]!} ${-args[1]!} ${args[2]!} ${-args[3]!} ${args[4]!} ${-args[5]!}`,
        );
        break;
      case "closePath":
        parts.push("Z");
        break;
      default:
        throw new Error(`Unsupported glyph path command: ${command.command}`);
    }
  }

  return parts.join(" ");
}

function wrapParagraph(
  fontSet: FontSet,
  text: string,
  fontSize: number,
  maxWidth: number,
  emojiRuntime: EmojiRuntime | null = null,
): string[] {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  const widthOf = (value: string): number =>
    getTextWidth(fontSet, value, fontSize, emojiRuntime);

  const pushCurrent = (): void => {
    if (current.trim().length) {
      lines.push(current.trim());
    }
    current = "";
  };

  const breakLongWord = (word: string): string[] => {
    const parts: string[] = [];
    let chunk = "";

    for (const char of Array.from(word)) {
      const nextChunk = chunk + char;
      if (widthOf(nextChunk) <= maxWidth) {
        chunk = nextChunk;
        continue;
      }
      if (chunk.length) parts.push(chunk);
      chunk = char;
    }

    if (chunk.length) parts.push(chunk);
    return parts;
  };

  for (const word of words) {
    const parts = widthOf(word) <= maxWidth ? [word] : breakLongWord(word);

    for (const part of parts) {
      const candidate = current ? `${current} ${part}` : part;
      if (widthOf(candidate) <= maxWidth) {
        current = candidate;
      } else {
        pushCurrent();
        current = part;
      }
    }
  }

  pushCurrent();
  return lines.length ? lines : [""];
}

function wrapText(
  fontSet: FontSet,
  text: string,
  fontSize: number,
  maxWidth: number,
  emojiRuntime: EmojiRuntime | null = null,
): string[] {
  return String(text)
    .split(/\r?\n/)
    .flatMap((paragraph) =>
      wrapParagraph(fontSet, paragraph, fontSize, maxWidth, emojiRuntime),
    );
}

function getLineMetrics(primaryFont: Font, fontSize: number): LineMetrics {
  const scale = fontSize / primaryFont.unitsPerEm;
  const descent = primaryFont.descent * scale;
  const textHeight = (primaryFont.ascent - primaryFont.descent) * scale;
  const gap = Math.max(primaryFont.lineGap * scale, fontSize * 0.2);

  return { scale, descent, textHeight, lineHeight: textHeight + gap };
}

function calculateBlockHeight(primaryFont: Font, lines: string[], fontSize: number): number {
  if (!lines.length) return 0;
  const metrics = getLineMetrics(primaryFont, fontSize);
  return metrics.textHeight + (lines.length - 1) * metrics.lineHeight;
}

// ---------------------------------------------------------------------------
// PDF drawing helpers
// ---------------------------------------------------------------------------

import type { PDFPage, PDFDocument as PDFDocumentType } from "pdf-lib";

function drawFallbackQuestionGlyph(
  page: PDFPage,
  primaryFont: Font,
  fontSize: number,
  xPt: number,
  baselineY: number,
): void {
  const run = primaryFont.layout("?");
  const scale = fontSize / primaryFont.unitsPerEm;
  let penUnits = 0;

  for (let index = 0; index < run.glyphs.length; index += 1) {
    const glyph = run.glyphs[index]!;
    const position = run.positions[index]!;
    if (hasDrawableGlyphOutline(glyph)) {
      page.drawSvgPath(glyphPathToSvg(glyph), {
        x: xPt + (penUnits + position.xOffset) * scale,
        y: baselineY + position.yOffset * scale,
        scale,
        color: rgb(0, 0, 0),
      });
    }
    penUnits += position.xAdvance;
  }
}

async function drawLine(options: {
  page: PDFPage;
  pdfDoc: PDFDocumentType;
  fontSet: FontSet;
  line: string;
  fontSize: number;
  originX: number;
  baselineY: number;
  lineMetrics: LineMetrics;
  emojiRuntime: EmojiRuntime | null;
  warnings: string[];
  embeddedEmojiCache: Map<string, ReturnType<PDFDocumentType["embedPng"]> extends Promise<infer T> ? T : never>;
}): Promise<void> {
  const {
    page,
    pdfDoc,
    fontSet,
    line,
    fontSize,
    originX,
    baselineY,
    lineMetrics,
    emojiRuntime,
    warnings,
    embeddedEmojiCache,
  } = options;

  const layout = getLineLayout(fontSet, line, fontSize, emojiRuntime);

  for (const segment of layout.segments) {
    if (segment.kind === "emoji") {
      const bytes = await resolveAppleEmojiPngBuffer(segment.cluster, emojiRuntime, warnings);
      if (!bytes) {
        drawFallbackQuestionGlyph(page, fontSet.primary, fontSize, originX + segment.xPt, baselineY);
        continue;
      }

      let image = embeddedEmojiCache.get(segment.cluster);
      if (!image) {
        image = await pdfDoc.embedPng(bytes);
        embeddedEmojiCache.set(segment.cluster, image);
      }

      const imageWidthPx = Number(image.width) || 1;
      const imageHeightPx = Number(image.height) || 1;
      const imageAspect = imageWidthPx / imageHeightPx;
      const slotWidthPt = segment.widthPt;
      const slotHeightPt = segment.heightPt;
      const maxDrawSizePt = Math.min(slotWidthPt, slotHeightPt, fontSize * EMOJI_DRAW_SIZE_SCALE);
      let drawWidthPt = maxDrawSizePt;
      let drawHeightPt = drawWidthPt / imageAspect;

      if (drawHeightPt > maxDrawSizePt) {
        drawHeightPt = maxDrawSizePt;
        drawWidthPt = drawHeightPt * imageAspect;
      }

      const offsetXPt = (slotWidthPt - drawWidthPt) / 2;
      const offsetYPt = (slotHeightPt - drawHeightPt) / 2;

      page.drawImage(image, {
        x: originX + segment.xPt + offsetXPt,
        y:
          baselineY +
          lineMetrics.descent +
          (lineMetrics.textHeight - slotHeightPt) / 2 +
          offsetYPt,
        width: drawWidthPt,
        height: drawHeightPt,
      });
      continue;
    }

    // kind === "run"
    let penUnits = 0;
    for (let index = 0; index < segment.glyphs.length; index += 1) {
      const glyph = segment.glyphs[index]!;
      const position = segment.positions[index]!;
      if (hasDrawableGlyphOutline(glyph)) {
        page.drawSvgPath(glyphPathToSvg(glyph), {
          x: originX + segment.xPt + (penUnits + position.xOffset) * segment.scale,
          y: baselineY + position.yOffset * segment.scale,
          scale: segment.scale,
          color: rgb(0, 0, 0),
        });
      }
      penUnits += position.xAdvance;
    }
  }
}

function fitTextToBox(
  fontSet: FontSet,
  text: string,
  widthPt: number,
  heightPt: number,
  emojiRuntime: EmojiRuntime | null = null,
  options: { initialScale?: number; minFontSize?: number; maxFontSize?: number } = {},
): { fontSize: number; lines: string[] } {
  const initialScale = Math.min(
    1,
    Math.max(0.2, Number(options.initialScale ?? DEFAULT_TEXT_BOX_INITIAL_SCALE)),
  );
  const minFontSize = Number.isFinite(Number(options.minFontSize))
    ? Math.max(MIN_FONT_SIZE, Math.floor(Number(options.minFontSize)))
    : DEFAULT_FONT_SIZE;
  const maxFontSize = Number.isFinite(Number(options.maxFontSize))
    ? Math.max(minFontSize, Math.floor(Number(options.maxFontSize)))
    : Number.POSITIVE_INFINITY;
  let fontSize = Math.max(minFontSize, Math.floor(Math.min(widthPt, heightPt) * initialScale));
  fontSize = Math.min(fontSize, maxFontSize);
  let lines: string[] = [];

  while (fontSize >= MIN_FONT_SIZE) {
    lines = wrapText(fontSet, text, fontSize, widthPt, emojiRuntime);

    const blockHeight = calculateBlockHeight(fontSet.primary, lines, fontSize);
    const maxLineWidth = Math.max(
      ...lines.map((line) => getTextWidth(fontSet, line, fontSize, emojiRuntime)),
      0,
    );

    if (maxLineWidth <= widthPt && blockHeight <= heightPt) {
      break;
    }

    fontSize -= 1;
  }

  if (fontSize < MIN_FONT_SIZE) {
    fontSize = MIN_FONT_SIZE;
    lines = wrapText(fontSet, text, fontSize, widthPt, emojiRuntime);
  }

  return { fontSize, lines };
}

async function drawTextInBox(
  page: PDFPage,
  pdfDoc: PDFDocumentType,
  fontSet: FontSet,
  text: string,
  box: { x: number; y: number; width: number; height: number },
  emojiRuntime: EmojiRuntime | null,
  warnings: string[],
  fitOptions: { initialScale?: number; minFontSize?: number; maxFontSize?: number } = {},
): Promise<void> {
  const fit = fitTextToBox(fontSet, text, box.width, box.height, emojiRuntime, fitOptions);
  const lineMetrics = getLineMetrics(fontSet.primary, fit.fontSize);
  const blockHeight = calculateBlockHeight(fontSet.primary, fit.lines, fit.fontSize);
  const contentBottom = box.y + (box.height - blockHeight) / 2;
  const baselineBottom = contentBottom - lineMetrics.descent;

  // Use a simpler type for the emoji image cache
  const embeddedEmojiCache = new Map<string, Awaited<ReturnType<PDFDocumentType["embedPng"]>>>();

  for (let index = 0; index < fit.lines.length; index += 1) {
    const line = fit.lines[index]!;
    const layout = getLineLayout(fontSet, line, fit.fontSize, emojiRuntime);
    const lineWidth = layout.width;
    const x = box.x + (box.width - lineWidth) / 2 - layout.minX;
    const y = baselineBottom + (fit.lines.length - 1 - index) * lineMetrics.lineHeight;
    await drawLine({
      page,
      pdfDoc,
      fontSet,
      line,
      fontSize: fit.fontSize,
      originX: x,
      baselineY: y,
      lineMetrics,
      emojiRuntime,
      warnings,
      embeddedEmojiCache,
    });
  }
}

function getAdaptivePaddingMm(widthMm: number, heightMm: number): number {
  return Math.min(MAX_PADDING_MM, Math.max(MIN_PADDING_MM, Math.min(widthMm, heightMm) * 0.08));
}

function resolveEngravingZone(format: unknown): { widthMm: number; heightMm: number } {
  const normalizedFormat = String(format ?? "").toUpperCase();
  if (normalizedFormat === "A4") return ENGRAVING_ZONE_BY_FORMAT.A4!;
  return ENGRAVING_ZONE_BY_FORMAT.A5!;
}

// The engraving zone on the A3 sheet: bottom-right corner, in PDF points.
function resolveEngravingZoneRectPt(format: unknown): RectPt {
  const zone = resolveEngravingZone(format);
  const widthPt = mmToPt(zone.widthMm);
  return { xPt: mmToPt(A3_WIDTH_MM) - widthPt, yPt: 0, widthPt, heightPt: mmToPt(zone.heightMm) };
}

// ---------------------------------------------------------------------------
// Material PDF generators
// ---------------------------------------------------------------------------

async function createEngravingPdf(options: {
  text: string;
  format: unknown;
  outPath: string;
  fontSet: FontSet;
  emojiRuntime: EmojiRuntime | null;
  warnings: string[];
}): Promise<Record<string, unknown>> {
  const { text, format, outPath, fontSet, emojiRuntime, warnings } = options;
  const zone = resolveEngravingZone(format);
  const zoneRect = resolveEngravingZoneRectPt(format);
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([mmToPt(A3_WIDTH_MM), mmToPt(A3_HEIGHT_MM)]);
  const paddingMm = getAdaptivePaddingMm(zone.widthMm, zone.heightMm);
  const paddingPt = mmToPt(paddingMm);

  // Draws only inside the zone: the white recolor relies on it (contentRectPt).
  await drawTextInBox(
    page,
    pdfDoc,
    fontSet,
    text || "",
    {
      x: zoneRect.xPt + paddingPt,
      y: zoneRect.yPt + paddingPt,
      width: zoneRect.widthPt - paddingPt * 2,
      height: zoneRect.heightPt - paddingPt * 2,
    },
    emojiRuntime,
    warnings,
  );

  const pdfBytes = await pdfDoc.save();
  await fsp.writeFile(outPath, pdfBytes);

  return {
    zone_width_mm: zone.widthMm,
    zone_height_mm: zone.heightMm,
    page: "A3",
    corner: "bottom-right",
  };
}

async function createStickerPdf(options: {
  text: string;
  outPath: string;
  fontSet: FontSet;
  stickerSizeMm: number;
  emojiRuntime: EmojiRuntime | null;
  warnings: string[];
}): Promise<Record<string, unknown>> {
  const { text, outPath, fontSet, stickerSizeMm, emojiRuntime, warnings } = options;
  const sizeMm = Number.isFinite(Number(stickerSizeMm))
    ? Number(stickerSizeMm)
    : DEFAULT_STICKER_SIZE_MM;
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([mmToPt(sizeMm), mmToPt(sizeMm)]);
  const paddingMm = Math.max(4, Math.min(8, sizeMm * 0.08));
  const paddingPt = mmToPt(paddingMm);

  await drawTextInBox(
    page,
    pdfDoc,
    fontSet,
    text || "",
    {
      x: paddingPt,
      y: paddingPt,
      width: mmToPt(sizeMm) - paddingPt * 2,
      height: mmToPt(sizeMm) - paddingPt * 2,
    },
    emojiRuntime,
    warnings,
    {
      initialScale: STICKER_TEXT_BOX_INITIAL_SCALE,
      maxFontSize: DEFAULT_STICKER_FONT_SIZE_PT,
    },
  );

  const pdfBytes = await pdfDoc.save();
  await fsp.writeFile(outPath, pdfBytes);

  return { size_mm: sizeMm };
}

// ---------------------------------------------------------------------------
// QR embedding
// ---------------------------------------------------------------------------

function resolveQrPlacement(
  format: unknown,
  qrPlacementByFormat: Record<string, { rightMm?: number; bottomMm?: number; sizeMm?: number; xMm?: number; yMm?: number }>,
): QrPlacement | null {
  const normalizedFormat = String(format ?? "").toUpperCase();
  const placement = qrPlacementByFormat?.[normalizedFormat] ?? null;
  if (!placement) return null;

  const sizeMm = Number(placement.sizeMm);
  const hasAbsoluteCoords =
    placement.xMm !== null && placement.xMm !== undefined &&
    placement.yMm !== null && placement.yMm !== undefined;
  const hasRightBottomOffsets =
    placement.rightMm !== null && placement.rightMm !== undefined &&
    placement.bottomMm !== null && placement.bottomMm !== undefined;

  const xMm = hasAbsoluteCoords ? Number(placement.xMm) : Number.NaN;
  const yMm = hasAbsoluteCoords ? Number(placement.yMm) : Number.NaN;
  const rightMm = hasRightBottomOffsets ? Number(placement.rightMm) : Number.NaN;
  const bottomMm = hasRightBottomOffsets ? Number(placement.bottomMm) : Number.NaN;

  if (!Number.isFinite(sizeMm) || sizeMm <= 0) return null;

  if (Number.isFinite(xMm) && Number.isFinite(yMm)) {
    return { anchor: "left-bottom", xMm, yMm, sizeMm };
  }

  if (Number.isFinite(rightMm) && Number.isFinite(bottomMm)) {
    return { anchor: "right-bottom", rightMm, bottomMm, sizeMm };
  }

  return null;
}

function toPdfRgbFromHex(colorHex: string): ReturnType<typeof rgb> {
  const parsed = parseHexColor(colorHex);
  return rgb(parsed.r / 255, parsed.g / 255, parsed.b / 255);
}

async function embedQrIntoPosterPdf(options: {
  posterPath: string;
  qrUrl: string;
  placement: QrPlacement;
  qrHex?: string;
}): Promise<Record<string, unknown>> {
  const { posterPath, qrUrl, placement, qrHex = "FFFEFA" } = options;
  const pdfBytes = await fsp.readFile(posterPath);
  const pdfDoc = await PDFDocument.load(pdfBytes);
  const page = pdfDoc.getPage(0);
  const sizePt = mmToPt(placement.sizeMm);
  const pageWidthPt = page.getWidth();
  const pageHeightPt = page.getHeight();
  const xPt =
    placement.anchor === "right-bottom"
      ? pageWidthPt - mmToPt(placement.rightMm!) - sizePt
      : mmToPt(placement.xMm!);
  const yPt =
    placement.anchor === "right-bottom"
      ? mmToPt(placement.bottomMm!)
      : mmToPt(placement.yMm!);

  if (
    !Number.isFinite(xPt) ||
    !Number.isFinite(yPt) ||
    xPt < 0 ||
    yPt < 0 ||
    xPt + sizePt > pageWidthPt ||
    yPt + sizePt > pageHeightPt
  ) {
    throw new Error("Computed QR placement is out of page bounds.");
  }

  const qrModel = QRCode.create(String(qrUrl), { errorCorrectionLevel: "M" });
  const moduleCount = qrModel?.modules?.size;
  if (!Number.isFinite(moduleCount) || moduleCount <= 0) {
    throw new Error("Failed to build QR matrix.");
  }

  const quietZoneModules = 1;
  const moduleSizePt = sizePt / (moduleCount + quietZoneModules * 2);
  const modulesOriginX = xPt + quietZoneModules * moduleSizePt;
  const modulesOriginY = yPt + quietZoneModules * moduleSizePt;
  const qrColor = toPdfRgbFromHex(qrHex);
  const moduleOverlapPt = Math.min(0.2, moduleSizePt * 0.08);

  for (let row = 0; row < moduleCount; row += 1) {
    for (let col = 0; col < moduleCount; col += 1) {
      if (!qrModel.modules.get(col, row)) continue;

      page.drawRectangle({
        x: modulesOriginX + col * moduleSizePt - moduleOverlapPt / 2,
        y: modulesOriginY + (moduleCount - 1 - row) * moduleSizePt - moduleOverlapPt / 2,
        width: moduleSizePt + moduleOverlapPt,
        height: moduleSizePt + moduleOverlapPt,
        color: qrColor,
      });
    }
  }

  const outBytes = await pdfDoc.save();
  await fsp.writeFile(posterPath, outBytes);

  return {
    embedded: true,
    url: qrUrl,
    color_hex: parseHexColor(qrHex).hex,
    placement_mm: placement,
  };
}

// ---------------------------------------------------------------------------
// File download
// ---------------------------------------------------------------------------

async function downloadFile(options: {
  url: unknown;
  outPath: string;
  sourceRequestOptions?: SourceRequestOptions;
}): Promise<Record<string, unknown>> {
  const { url, outPath, sourceRequestOptions = {} } = options;

  if (!url) {
    throw new Error("Poster source URL is missing.");
  }

  if (typeof fetch !== "function") {
    throw new Error("Global fetch is unavailable. Use Node.js 18+.");
  }

  const requestOptions = normalizeSourceRequestOptions(sourceRequestOptions);
  const maxAttempts = requestOptions.retries + 1;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchWithTimeout(
        String(url),
        { method: "GET", redirect: "follow" },
        requestOptions.timeoutMs,
      );

      if (!response.ok) {
        const retryable = isRetryableStatusCode(response.status);
        if (retryable && attempt < maxAttempts) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
          const delayMs = retryAfterMs ?? computeBackoffDelayMs(attempt, requestOptions.retryBaseMs);
          await sleep(delayMs);
          continue;
        }

        throw new Error(`Failed to download poster PDF (${response.status}).`);
      }

      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      await fsp.writeFile(outPath, buffer);

      return { bytes: buffer.length };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts && isRetryableFetchError(error)) {
        const delayMs = computeBackoffDelayMs(attempt, requestOptions.retryBaseMs);
        await sleep(delayMs);
        continue;
      }

      throw error;
    }
  }

  throw lastError ?? new Error("Failed to download poster PDF.");
}

async function tryCopyPosterSourceFromCache(options: {
  sourceUrl: string;
  outPath: string;
  posterSourcePathByUrl?: Record<string, string>;
}): Promise<Record<string, unknown> | null> {
  const { sourceUrl, outPath, posterSourcePathByUrl } = options;
  const normalizedSourceUrl = String(sourceUrl ?? "").trim();
  if (!normalizedSourceUrl || !posterSourcePathByUrl) {
    return null;
  }

  const cachedPath = String(posterSourcePathByUrl[normalizedSourceUrl] ?? "").trim();
  if (!cachedPath) {
    return null;
  }

  try {
    await fsp.copyFile(cachedPath, outPath);
    const stats = await fsp.stat(cachedPath);
    return {
      bytes: Number.isFinite(Number(stats.size)) ? Number(stats.size) : 0,
      source_cache_hit: true,
    };
  } catch (_error) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function generateMaterialFiles(
  input: GenerateMaterialFilesInput,
): Promise<PdfPipelineResult> {
  const {
    layoutPlan,
    outputRoot,
    orderId,
    fontPath,
    emojiFontPath = "",
    emojiRenderMode = "font",
    appleEmojiBaseUrl = "https://em-content.zobj.net/source/apple/391",
    appleEmojiAssetsDir = "",
    stickerSizeMm = DEFAULT_STICKER_SIZE_MM,
    colorSpace = "RGB",
    qrPlacementByFormat = {},
    sourceRequestOptions = {},
    posterSourcePathByUrl = {},
    deferPosterCmykConversion = false,
    replaceWhiteWithOffWhite = true,
    offWhiteHex = "F7F6F2",
    whiteThreshold = 252,
    whiteMaxSaturation = 0.03,
    rasterizeDpi = 300,
    whiteReplaceMode = "photoshop_like",
    whiteLabDeltaEMax = 5,
    whiteLabSoftness = 2.5,
    whiteMinLightness = 98.0,
    whiteFeatherPx = 2.0,
    whiteMinAlpha = 0,
    whiteCleanupPasses = 3,
    whiteCleanupMinChannel = 244,
    whiteCleanupMaxSaturation = 0.35,
    whiteHardCleanupPasses = 2,
    whiteHardCleanupMinChannel = 242,
    whiteHardCleanupMinLightness = 98.5,
    whiteHardCleanupDeltaEMax = 14,
    whiteHardCleanupMaxSaturation = 0.6,
    whiteSanitizeTransparentRgb = true,
    whiteAllowSoftMaskFallback = false,
    whiteReplaceIterations = 3,
    whiteFinalEnforce = false,
    whiteFinalIterations = 3,
    whiteFinalThreshold = 254,
    whiteFinalMaxSaturation = 0.25,
    whiteFinalDpi = 300,
    cmykLossless = false,
    rasterizeSemaphore,
  } = input;

  const resolvedOutputRoot = path.resolve(outputRoot);
  const orderOutputDir = path.join(resolvedOutputRoot, String(orderId));
  await fsp.mkdir(orderOutputDir, { recursive: true });
  const normalizedColorSpace = normalizeColorSpace(colorSpace);
  const warnings: string[] = [];
  const safeSourceRequestOptions = normalizeSourceRequestOptions(sourceRequestOptions);

  const safeWhiteReplaceIterations = Number.isFinite(Number(whiteReplaceIterations))
    ? Math.max(1, Math.min(3, Math.floor(Number(whiteReplaceIterations))))
    : 2;
  const safeWhiteFinalIterations = Number.isFinite(Number(whiteFinalIterations))
    ? Math.max(1, Math.min(3, Math.floor(Number(whiteFinalIterations))))
    : 2;
  const safeWhiteFinalThreshold = Number.isFinite(Number(whiteFinalThreshold))
    ? Math.max(0, Math.min(255, Math.round(Number(whiteFinalThreshold))))
    : 254;
  const safeWhiteFinalMaxSaturation = Number.isFinite(Number(whiteFinalMaxSaturation))
    ? Math.max(0, Math.min(1, Number(whiteFinalMaxSaturation)))
    : 0.25;
  const safeWhiteFinalDpi = Number.isFinite(Number(whiteFinalDpi))
    ? Math.max(72, Number(whiteFinalDpi))
    : 300;
  const safeWhiteHardCleanupPasses = Number.isFinite(Number(whiteHardCleanupPasses))
    ? Math.max(0, Math.min(5, Math.floor(Number(whiteHardCleanupPasses))))
    : 2;
  const safeWhiteHardCleanupMinChannel = Number.isFinite(Number(whiteHardCleanupMinChannel))
    ? Math.max(0, Math.min(255, Math.round(Number(whiteHardCleanupMinChannel))))
    : 246;
  const safeWhiteHardCleanupMinLightness = Number.isFinite(Number(whiteHardCleanupMinLightness))
    ? Math.max(0, Math.min(100, Number(whiteHardCleanupMinLightness)))
    : 98.5;
  const safeWhiteHardCleanupDeltaEMax = Number.isFinite(Number(whiteHardCleanupDeltaEMax))
    ? Math.max(0.1, Number(whiteHardCleanupDeltaEMax))
    : 14;
  const safeWhiteHardCleanupMaxSaturation = Number.isFinite(
    Number(whiteHardCleanupMaxSaturation),
  )
    ? Math.max(0, Math.min(1, Number(whiteHardCleanupMaxSaturation)))
    : 0.6;
  const safeWhiteSanitizeTransparentRgb = Boolean(whiteSanitizeTransparentRgb);
  const safeEmojiRenderMode =
    String(emojiRenderMode ?? "font").trim().toLowerCase() === "apple_image"
      ? ("apple_image" as const)
      : ("font" as const);
  const safeAppleEmojiBaseUrl = String(appleEmojiBaseUrl ?? "")
    .trim()
    .replace(/\/+$/, "");
  const safeAppleEmojiAssetsDir = String(appleEmojiAssetsDir ?? "").trim();
  const resolvedAppleEmojiAssetsDir = safeAppleEmojiAssetsDir
    ? path.resolve(safeAppleEmojiAssetsDir)
    : "";

  const emojiRuntime: EmojiRuntime = {
    mode: safeEmojiRenderMode,
    baseUrl: safeAppleEmojiBaseUrl,
    assetsDir: resolvedAppleEmojiAssetsDir,
    bytesCache: new Map(),
    missingWarned: new Set(),
  };

  // Cleanup old standalone QR artifact from previous logic versions.
  try {
    await fsp.unlink(path.join(orderOutputDir, "QR.pdf"));
  } catch (error) {
    if (error && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      warnings.push(
        `Не вдалося видалити застарілий QR.pdf: ${(error as Error).message}`,
      );
    }
  }

  const textBasedMaterials = (layoutPlan?.materials ?? []).filter(
    (material) => material.type === "engraving" || material.type === "sticker",
  );
  let fontSet: FontSet | null = null;
  if (textBasedMaterials.length) {
    const primaryFont = await loadFont(path.resolve(fontPath));
    const resolvedEmojiFontPath = String(emojiFontPath ?? "").trim();
    let emojiFont: Font | null = null;

    if (resolvedEmojiFontPath) {
      emojiFont = await loadOptionalFont(path.resolve(resolvedEmojiFontPath));
      if (!emojiFont) {
        warnings.push(
          `Emoji font не знайдено: ${resolvedEmojiFontPath}. Смайлики можуть не відображатися.`,
        );
      }
    }

    fontSet = createFontSet(primaryFont, emojiFont ? [emojiFont] : []);

    const hasEmojiInText = textBasedMaterials.some((material) =>
      containsEmoji(material.text),
    );
    if (hasEmojiInText) {
      if (emojiRuntime.mode === "apple_image") {
        if (emojiRuntime.assetsDir && !fs.existsSync(emojiRuntime.assetsDir)) {
          warnings.push(`Директорія Apple emoji не знайдена: ${emojiRuntime.assetsDir}`);
        } else if (!emojiRuntime.assetsDir && !emojiRuntime.baseUrl) {
          warnings.push(
            "У тексті є emoji, але для apple_image mode не задано джерело emoji PNG.",
          );
        }
      } else if (fontSet.fallbacks.length === 0) {
        warnings.push(
          "У тексті є emoji, але emoji fallback font не заданий. Додайте EMOJI_FONT_PATH.",
        );
      }
    }
  }

  if (normalizedColorSpace === "CMYK") {
    await ensureGhostscriptAvailable();
  }

  const generated: PdfGeneratedFile[] = [];
  const failed: PdfFailedFile[] = [];

  // Runs the main white recolor. A legacy in-raster strict cleanup can still be
  // enabled explicitly, but the default path leaves retry decisions to final
  // preflight after CMYK conversion.
  const applyWhiteRecolor = async (opts: {
    filePath: string;
    stripSoftMask: boolean;
    contentRectPt?: RectPt | null;
  }): Promise<{ mainStats: Record<string, unknown>; finalStats: Record<string, unknown> | null }> => {
    const secondPassOpts: SecondPassOptions | null = whiteFinalEnforce
      ? {
          threshold: safeWhiteFinalThreshold,
          maxSaturation: safeWhiteFinalMaxSaturation,
          mode: "threshold",
          minAlpha: 0,
          cleanupPasses: 0,
          cleanupMinChannel: safeWhiteFinalThreshold,
          cleanupMaxSaturation: safeWhiteFinalMaxSaturation,
          hardCleanupPasses: safeWhiteHardCleanupPasses,
          hardCleanupMinChannel: safeWhiteHardCleanupMinChannel,
          hardCleanupMinLightness: safeWhiteHardCleanupMinLightness,
          hardCleanupDeltaEMax: safeWhiteHardCleanupDeltaEMax,
          hardCleanupMaxSaturation: safeWhiteHardCleanupMaxSaturation,
          sanitizeTransparentRgb: safeWhiteSanitizeTransparentRgb,
        }
      : null;

    const combined = await replaceWhiteInPdfWithOffWhiteInPlace({
      filePath: opts.filePath,
      offWhiteHex,
      threshold: whiteThreshold,
      maxSaturation: whiteMaxSaturation,
      dpi: rasterizeDpi,
      stripSoftMask: opts.stripSoftMask,
      mode: whiteReplaceMode,
      labDeltaEMax: whiteLabDeltaEMax,
      labSoftness: whiteLabSoftness,
      minLightness: whiteMinLightness,
      featherPx: whiteFeatherPx,
      minAlpha: whiteMinAlpha,
      cleanupPasses: whiteCleanupPasses,
      cleanupMinChannel: whiteCleanupMinChannel,
      cleanupMaxSaturation: whiteCleanupMaxSaturation,
      hardCleanupPasses: safeWhiteHardCleanupPasses,
      hardCleanupMinChannel: safeWhiteHardCleanupMinChannel,
      hardCleanupMinLightness: safeWhiteHardCleanupMinLightness,
      hardCleanupDeltaEMax: safeWhiteHardCleanupDeltaEMax,
      hardCleanupMaxSaturation: safeWhiteHardCleanupMaxSaturation,
      sanitizeTransparentRgb: safeWhiteSanitizeTransparentRgb,
      allowSoftMaskFallback: opts.stripSoftMask ? true : whiteAllowSoftMaskFallback,
      secondPass: secondPassOpts,
      contentRectPt: opts.contentRectPt ?? null,
    });

    const mainStats: Record<string, unknown> = {
      ...combined,
      iterations_requested: safeWhiteReplaceIterations,
      iterations_cap: 1,
      iterations_used: 1,
      smart_retry_enabled: false,
      smart_retry_triggered: false,
      preflight_failed_after_retry:
        Number(combined.residual_strict_white_pixels ?? 0) > 0 ||
        Number(combined.residual_aggressive_white_pixels ?? 0) > 0,
      preflight_residual_strict_white_pixels: combined.residual_strict_white_pixels ?? 0,
      preflight_residual_aggressive_white_pixels: combined.residual_aggressive_white_pixels ?? 0,
      preflight_residual_strict_low_alpha_white_pixels:
        combined.residual_strict_low_alpha_white_pixels ?? 0,
      preflight_residual_aggressive_low_alpha_white_pixels:
        combined.residual_aggressive_low_alpha_white_pixels ?? 0,
    };

    const sp2ResidualStrict = Number(combined.second_pass_residual_strict_white_pixels ?? 0);
    const sp2ResidualAggressive = Number(combined.second_pass_residual_aggressive_white_pixels ?? 0);
    const sp2ResidualStrictLowAlpha = Number(
      combined.second_pass_residual_strict_low_alpha_white_pixels ?? 0,
    );
    const sp2ResidualAggressiveLowAlpha = Number(
      combined.second_pass_residual_aggressive_low_alpha_white_pixels ?? 0,
    );

    const finalStats: Record<string, unknown> | null = whiteFinalEnforce
      ? {
          applied: true,
          mode: "strict_final_near_white",
          target_hex: combined.target_hex,
          threshold: safeWhiteFinalThreshold,
          max_saturation: safeWhiteFinalMaxSaturation,
          dpi: combined.dpi,
          pages: combined.pages,
          replaced_pixels: combined.second_pass_replaced_pixels ?? 0,
          residual_strict_white_pixels: sp2ResidualStrict,
          residual_aggressive_white_pixels: sp2ResidualAggressive,
          residual_strict_low_alpha_white_pixels: sp2ResidualStrictLowAlpha,
          residual_aggressive_low_alpha_white_pixels: sp2ResidualAggressiveLowAlpha,
          iterations_requested: safeWhiteFinalIterations,
          iterations_cap: 1,
          iterations_used: 1,
          smart_retry_enabled: false,
          smart_retry_triggered: false,
          preflight_failed_after_retry: sp2ResidualStrict > 0 || sp2ResidualAggressive > 0,
          preflight_residual_strict_white_pixels: sp2ResidualStrict,
          preflight_residual_aggressive_white_pixels: sp2ResidualAggressive,
          preflight_residual_strict_low_alpha_white_pixels: sp2ResidualStrictLowAlpha,
          preflight_residual_aggressive_low_alpha_white_pixels: sp2ResidualAggressiveLowAlpha,
        }
      : null;

    return { mainStats, finalStats };
  };

  type MaterialResult =
    | { originalIndex: number; kind: "generated"; entry: PdfGeneratedFile }
    | { originalIndex: number; kind: "failed"; entry: PdfFailedFile };

  const materialResults: MaterialResult[] = [];

  await Promise.all(
    (layoutPlan?.materials ?? []).map(async (material, originalIndex) => {
      const fileName = `${material.filename}.pdf`;
      const filePath = path.join(orderOutputDir, fileName);

      await rasterizeSemaphore?.acquire();
      try {
        let details: Record<string, unknown> = {};

        if (material.type === "poster") {
          const sourceUrl = String(material.sourceUrl ?? "").trim();
          const cachedSourceDetails = await tryCopyPosterSourceFromCache({
            sourceUrl,
            outPath: filePath,
            posterSourcePathByUrl,
          });

          details =
            cachedSourceDetails ??
            (await downloadFile({
              url: material.sourceUrl,
              outPath: filePath,
              sourceRequestOptions: safeSourceRequestOptions,
            }));

          if (replaceWhiteWithOffWhite) {
            const combined = await applyWhiteRecolor({
              filePath,
              stripSoftMask: true,
            });
            details.white_recolor = combined.mainStats;
            if (combined.finalStats) {
              details.white_recolor_final = combined.finalStats;
            }
          }

          if (layoutPlan?.qr?.shouldGenerate && layoutPlan?.qr?.url) {
            const qrPlacement = resolveQrPlacement(material.format, qrPlacementByFormat);
            if (!qrPlacement) {
              warnings.push(
                `QR для формату ${material.format || "N/A"} не вбудовано: не задані параметри розміщення.`,
              );
              details.qr = { embedded: false, reason: "placement_not_configured" };
            } else {
              details.qr = await embedQrIntoPosterPdf({
                posterPath: filePath,
                qrUrl: layoutPlan.qr.url,
                placement: qrPlacement,
                qrHex: offWhiteHex,
              });
            }
          }
        } else if (material.type === "engraving") {
          details = await createEngravingPdf({
            text: material.text || "",
            format: material.format,
            outPath: filePath,
            fontSet: fontSet!,
            emojiRuntime,
            warnings,
          });
        } else if (material.type === "sticker") {
          details = await createStickerPdf({
            text: material.text || "",
            outPath: filePath,
            fontSet: fontSet!,
            stickerSizeMm,
            emojiRuntime,
            warnings,
          });
        } else {
          throw new Error(`Unsupported material type: ${(material as { type: string }).type}`);
        }

        if (replaceWhiteWithOffWhite && material.type !== "poster") {
          const combined = await applyWhiteRecolor({
            filePath,
            stripSoftMask: false,
            contentRectPt:
              material.type === "engraving" ? resolveEngravingZoneRectPt(material.format) : null,
          });
          details.white_recolor = combined.mainStats;
          if (combined.finalStats) {
            details.white_recolor_final = combined.finalStats;
          }
        }

        const shouldConvertCmykNow =
          normalizedColorSpace === "CMYK" &&
          !(material.type === "poster" && Boolean(deferPosterCmykConversion));

        if (shouldConvertCmykNow) {
          await convertPdfToCmykInPlace(filePath, Boolean(cmykLossless));
        }

        details.color_space = shouldConvertCmykNow ? normalizedColorSpace : "RGB";
        if (normalizedColorSpace === "CMYK" && material.type === "poster" && !shouldConvertCmykNow) {
          details.cmyk_deferred = true;
        }

        materialResults.push({
          originalIndex,
          kind: "generated",
          entry: { type: material.type, filename: fileName, path: filePath, details },
        });
      } catch (error) {
        materialResults.push({
          originalIndex,
          kind: "failed",
          entry: {
            type: material.type,
            filename: fileName,
            path: filePath,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      } finally {
        rasterizeSemaphore?.release();
      }
    }),
  );

  materialResults.sort((a, b) => a.originalIndex - b.originalIndex);
  for (const r of materialResults) {
    if (r.kind === "generated") {
      generated.push(r.entry);
    } else {
      failed.push(r.entry);
    }
  }

  return {
    output_dir: orderOutputDir,
    color_space: normalizedColorSpace,
    warnings,
    generated,
    failed,
  };
}

export async function enforceOffWhiteInPdf(input: EnforceOffWhiteInput): Promise<Record<string, unknown>> {
  const profile = input.profile === "aggressive" ? "aggressive" : "strict";

  if (profile === "aggressive") {
    return replaceWhiteInPdfWithOffWhiteInPlace({
      filePath: input.filePath,
      offWhiteHex: input.offWhiteHex ?? "F7F6F2",
      threshold: 252,
      maxSaturation: 0.03,
      dpi: input.rasterizeDpi ?? 300,
      stripSoftMask: true,
      mode: "threshold",
      minAlpha: 0,
      cleanupPasses: 1,
      cleanupMinChannel: 252,
      cleanupMaxSaturation: 0.08,
      hardCleanupPasses: 2,
      hardCleanupMinChannel: 244,
      hardCleanupMinLightness: 97.5,
      hardCleanupDeltaEMax: 16,
      hardCleanupMaxSaturation: 0.4,
      sanitizeTransparentRgb: true,
      allowSoftMaskFallback: true,
    });
  }

  return replaceWhiteInPdfWithOffWhiteInPlace({
    filePath: input.filePath,
    offWhiteHex: input.offWhiteHex ?? "F7F6F2",
    threshold: 254,
    maxSaturation: 0.25,
    dpi: input.rasterizeDpi ?? 300,
    stripSoftMask: true,
    mode: "threshold",
    minAlpha: 0,
    cleanupPasses: 0,
    cleanupMinChannel: 254,
    cleanupMaxSaturation: 0.25,
    hardCleanupPasses: 2,
    hardCleanupMinChannel: 246,
    hardCleanupMinLightness: 98.5,
    hardCleanupDeltaEMax: 14,
    hardCleanupMaxSaturation: 0.6,
    sanitizeTransparentRgb: true,
    allowSoftMaskFallback: true,
  });
}

export async function measureResidualNearWhiteInPdf(
  input: MeasureResidualNearWhiteInPdfInput,
): Promise<Record<string, unknown>> {
  const {
    filePath,
    rasterizeDpi = 300,
    minAlpha = 0,
    lowAlphaThreshold = 40,
    strictThreshold = 254,
    strictMaxSaturation = 0.25,
    aggressiveThreshold = 252,
    aggressiveMaxSaturation = 0.03,
  } = input;

  await ensureGhostscriptAvailable();

  const safeDpi = Number.isFinite(Number(rasterizeDpi)) ? Math.max(72, Number(rasterizeDpi)) : 300;
  const safeMinAlpha = Number.isFinite(Number(minAlpha))
    ? Math.max(0, Math.min(255, Math.floor(Number(minAlpha))))
    : 0;
  const safeLowAlphaThreshold = Number.isFinite(Number(lowAlphaThreshold))
    ? Math.max(0, Math.min(255, Math.floor(Number(lowAlphaThreshold))))
    : 40;
  const safeStrictThreshold = Number.isFinite(Number(strictThreshold))
    ? Math.max(0, Math.min(255, Math.floor(Number(strictThreshold))))
    : 254;
  const safeStrictMaxSaturation = Number.isFinite(Number(strictMaxSaturation))
    ? Math.max(0, Math.min(1, Number(strictMaxSaturation)))
    : 0.25;
  const safeAggressiveThreshold = Number.isFinite(Number(aggressiveThreshold))
    ? Math.max(0, Math.min(255, Math.floor(Number(aggressiveThreshold))))
    : 252;
  const safeAggressiveMaxSaturation = Number.isFinite(Number(aggressiveMaxSaturation))
    ? Math.max(0, Math.min(1, Number(aggressiveMaxSaturation)))
    : 0.03;

  const tempDir = path.join(
    path.dirname(filePath),
    `.tmp-white-residual-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const pngPattern = path.join(tempDir, "page-%04d.png");

  await fsp.mkdir(tempDir, { recursive: true });

  try {
    await rasterizePdfToPngs({ filePath, outputPattern: pngPattern, dpi: safeDpi });

    const pngFiles = (await fsp.readdir(tempDir))
      .filter((fileName) => fileName.toLowerCase().endsWith(".png"))
      .sort((left, right) => left.localeCompare(right))
      .map((fileName) => path.join(tempDir, fileName));

    if (pngFiles.length === 0) {
      throw new Error("Rasterization produced no pages.");
    }

    let strictWhitePixels = 0;
    let aggressiveWhitePixels = 0;
    let strictLowAlphaWhitePixels = 0;
    let aggressiveLowAlphaWhitePixels = 0;

    for (const pngPath of pngFiles) {
      const pagePng = await decodeRgbaPngFile(pngPath);
      const premultiplied = detectPremultipliedAlpha(pagePng);
      const pageResidual = measureResidualNearWhitePixels({
        png: pagePng,
        premultiplied,
        minAlpha: safeMinAlpha,
        lowAlphaThreshold: safeLowAlphaThreshold,
        strictThreshold: safeStrictThreshold,
        strictMaxSaturation: safeStrictMaxSaturation,
        aggressiveThreshold: safeAggressiveThreshold,
        aggressiveMaxSaturation: safeAggressiveMaxSaturation,
      });

      strictWhitePixels += pageResidual.strictWhitePixels;
      aggressiveWhitePixels += pageResidual.aggressiveWhitePixels;
      strictLowAlphaWhitePixels += pageResidual.strictLowAlphaWhitePixels;
      aggressiveLowAlphaWhitePixels += pageResidual.aggressiveLowAlphaWhitePixels;
    }

    return {
      applied: true,
      pages: pngFiles.length,
      dpi: safeDpi,
      min_alpha: safeMinAlpha,
      low_alpha_threshold: safeLowAlphaThreshold,
      strict_threshold: safeStrictThreshold,
      strict_max_saturation: safeStrictMaxSaturation,
      aggressive_threshold: safeAggressiveThreshold,
      aggressive_max_saturation: safeAggressiveMaxSaturation,
      residual_strict_white_pixels: strictWhitePixels,
      residual_aggressive_white_pixels: aggressiveWhitePixels,
      residual_strict_low_alpha_white_pixels: strictLowAlphaWhitePixels,
      residual_aggressive_low_alpha_white_pixels: aggressiveLowAlphaWhitePixels,
    };
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export const __materialGeneratorTestUtils = {
  createFontSet,
  loadFont,
  resolveClusterRuns,
  getLineLayout,
  fitTextToBox,
  blurMaskInPlace,
  dilateMaskInPlace,
  fillMaskPinholes,
  detectPremultipliedAlpha,
  replaceWhiteInPdfWithOffWhiteInPlace,
  resolveEngravingZoneRectPt,
};
