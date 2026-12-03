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

export type GeneratePdfMaterialsInput = {
  orderId: string;
  layoutPlan: LayoutPlan;
};
