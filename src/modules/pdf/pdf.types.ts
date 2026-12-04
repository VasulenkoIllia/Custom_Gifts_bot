import type { LayoutPlan } from "../layout/layout.types";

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
  rasterize_dpi?: number;
};

// 8-bit RGBA pixels, row-major, 4 bytes per pixel.
export type RasterImage = {
  width: number;
  height: number;
  data: Buffer;
};

// Rectangle in PDF user space: points, origin at the bottom-left corner of the page.
export type RectPt = { xPt: number; yPt: number; widthPt: number; heightPt: number };

// Rectangle of raster pixels: origin at the top-left corner, as Ghostscript writes rows.
export type PixelRect = { x: number; y: number; width: number; height: number };

// Where a raster cut from a page raster sits inside it (pixels).
export type PagePlacement = { pageWidth: number; pageHeight: number; x: number; y: number };

export type GeneratePdfMaterialsInput = {
  orderId: string;
  layoutPlan: LayoutPlan;
};
