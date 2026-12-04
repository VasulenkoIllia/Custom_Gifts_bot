import type { PagePlacement, PixelRect, RasterImage, RectPt } from "./pdf.types";
import { decodeRgbaPngFile, decodeRgbaPngFileRegion } from "./raster-png-decoder";

export type PageRaster = {
  raster: RasterImage;
  // null: `raster` is the whole page.
  placement: PagePlacement | null;
  // Pixels outside the cut with alpha 0 and non-zero RGB: what sanitizing the page would zero.
  transparentRgbPixelsOutside: number;
  // A content rectangle was requested, but the page draws outside it (or it maps to no pixels),
  // so the whole page was decoded.
  contentRectFallback: boolean;
  // On fallback: visible pixels found outside the content rectangle (0 when it maps to no pixels).
  visiblePixelsOutsideContent: number;
};

const POINTS_PER_INCH = 72;
const RGBA_BYTES_PER_PIXEL = 4;
const ALPHA_OFFSET = 3;

// Pixels of a Ghostscript page raster that a PDF rectangle can touch, rounded outward, grown by
// `marginPx` on every side and clipped to the raster. Ghostscript maps x to x * dpi / 72 and y to
// (pageHeight - y) * dpi / 72 but rounds the raster height to whole pixels, so rows can be off by
// up to half a pixel; callers must not rely on the rectangle being tight (decodePageRaster checks
// the pixels themselves). Returns null for an empty result or non-finite input.
export function pixelRectCoveringPt(options: {
  rectPt: RectPt;
  pageHeightPt: number;
  dpi: number;
  rasterWidth: number;
  rasterHeight: number;
  marginPx?: number;
}): PixelRect | null {
  const { rectPt, pageHeightPt, dpi, rasterWidth, rasterHeight, marginPx = 0 } = options;
  const scale = dpi / POINTS_PER_INCH;
  const left = Math.max(0, Math.floor(rectPt.xPt * scale) - marginPx);
  const top = Math.max(0, Math.floor((pageHeightPt - (rectPt.yPt + rectPt.heightPt)) * scale) - marginPx);
  const right = Math.min(rasterWidth, Math.ceil((rectPt.xPt + rectPt.widthPt) * scale) + marginPx);
  const bottom = Math.min(rasterHeight, Math.ceil((pageHeightPt - rectPt.yPt) * scale) + marginPx);

  if (![left, top, right, bottom].every(Number.isFinite)) return null;
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

// Pixels with alpha > 0 outside `inner` (raster coordinates).
export function countVisiblePixelsOutside(raster: RasterImage, inner: PixelRect): number {
  let visible = 0;
  for (let y = 0; y < raster.height; y += 1) {
    const isInnerRow = y >= inner.y && y < inner.y + inner.height;
    for (let x = 0; x < raster.width; x += 1) {
      if (isInnerRow && x >= inner.x && x < inner.x + inner.width) continue;
      if (raster.data[(y * raster.width + x) * RGBA_BYTES_PER_PIXEL + ALPHA_OFFSET] !== 0) visible += 1;
    }
  }
  return visible;
}

// Decodes one rasterized page. With `contentRectPt` (everything the page draws lies inside it) only
// that rectangle plus `marginPx` is kept in memory; the margin must cover every neighbourhood read
// of the recolor (mask pinholes, dilate, blur), so that the cut gives the same pixels as the page.
// If anything is drawn outside the rectangle, the whole page is decoded instead.
export async function decodePageRaster(options: {
  pngPath: string;
  contentRectPt: RectPt | null;
  pageHeightPt: number;
  dpi: number;
  marginPx: number;
}): Promise<PageRaster> {
  const { pngPath, contentRectPt } = options;
  const cut = contentRectPt ? await decodeContentCut({ ...options, contentRectPt }) : null;
  if (cut && !("visiblePixelsOutsideContent" in cut)) {
    return { ...cut, contentRectFallback: false, visiblePixelsOutsideContent: 0 };
  }
  // The cut, if any, is out of scope here, so it is not held alongside the whole page.
  return {
    raster: await decodeRgbaPngFile(pngPath),
    placement: null,
    transparentRgbPixelsOutside: 0,
    contentRectFallback: cut !== null,
    visiblePixelsOutsideContent: cut?.visiblePixelsOutsideContent ?? 0,
  };
}

// The cut of the page around `contentRectPt`, or the reason to decode the whole page instead.
async function decodeContentCut(options: {
  pngPath: string;
  contentRectPt: RectPt;
  pageHeightPt: number;
  dpi: number;
  marginPx: number;
}): Promise<
  | Pick<PageRaster, "raster" | "placement" | "transparentRgbPixelsOutside">
  | { visiblePixelsOutsideContent: number }
> {
  const { pngPath, contentRectPt, pageHeightPt, dpi, marginPx } = options;
  const coverFor = (rasterWidth: number, rasterHeight: number, margin: number): PixelRect | null =>
    pixelRectCoveringPt({ rectPt: contentRectPt, pageHeightPt, dpi, rasterWidth, rasterHeight, marginPx: margin });
  const region = await decodeRgbaPngFileRegion(pngPath, (width, height) => coverFor(width, height, marginPx));
  const contentRect = region ? coverFor(region.pageWidth, region.pageHeight, 0) : null;
  if (!region || !contentRect) return { visiblePixelsOutsideContent: 0 };

  const innerRect = {
    x: contentRect.x - region.rect.x,
    y: contentRect.y - region.rect.y,
    width: contentRect.width,
    height: contentRect.height,
  };
  const visibleOutside = region.visiblePixelsOutside + countVisiblePixelsOutside(region.raster, innerRect);
  if (visibleOutside > 0) return { visiblePixelsOutsideContent: visibleOutside };

  return {
    raster: region.raster,
    placement: {
      pageWidth: region.pageWidth,
      pageHeight: region.pageHeight,
      x: region.rect.x,
      y: region.rect.y,
    },
    transparentRgbPixelsOutside: region.transparentRgbPixelsOutside,
  };
}
