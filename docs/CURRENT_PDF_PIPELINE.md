# Current PDF Pipeline

Last updated: 2026-12-04.

This is the current source of truth for how photo/poster PDFs are processed.

## Production Env

Recommended production values:

- `PDF_COLOR_SPACE=CMYK`
- `OFFWHITE_HEX=F7F6F2`
- `RASTERIZE_DPI=800`
- `RASTERIZE_DPI_HIGH_DETAIL=1200`
- `PDF_HIGH_DETAIL_SKUS_PATH=config/business-rules/high-detail-skus.json`
- `ORDER_QUEUE_CONCURRENCY=2`
- `RASTERIZE_CONCURRENCY=2`
- `PDF_FINAL_PREFLIGHT_MEASURE_DPI=200`
- `PDF_CMYK_LOSSLESS=false`

`ORDER_QUEUE_CONCURRENCY=3` is not the default. Local live tests showed worse latency and more Ghostscript contention.

## DPI Routing

Routing is deterministic and SKU-based:

- If any poster material SKU is listed in `PDF_HIGH_DETAIL_SKUS_PATH`, the whole order uses `RASTERIZE_DPI_HIGH_DETAIL` (`1200`).
- All other orders use `RASTERIZE_DPI` (`800`).
- One order uses one effective DPI for all generated materials.
- The high-detail SKU file is fail-fast. Missing, unreadable, malformed, or empty JSON stops startup instead of silently routing high-detail SKUs to `800 DPI`.

Current high-detail families:

- `StarTransp*`
- `StarFP*`
- `MapSquareT*`
- `MapTrHeart*`

## White Replacement Flow

Default path:

1. Validate that poster print source exists. Preview is never used as print source.
2. Rasterize at effective order DPI (`800` or `1200`).
3. Run one main white replacement pass with `OFFWHITE_HEX=F7F6F2`.
4. Do not run regular `white_recolor_final` in the default path.
5. Convert poster to CMYK after poster generation/QR/Spotify embedding.
6. Run final residual near-white postcheck at `min(effectiveDpi, PDF_FINAL_PREFLIGHT_MEASURE_DPI)`.
7. If residual exceeds thresholds, run one aggressive retry palette sequence and reconvert to CMYK.

Final retry thresholds:

- strict residual: `>64 px`
- aggressive residual: `>256 px`

Retry palette for current default:

- `EFEEEA`
- `EBEAE6`

## Raster Memory and CPU

Since 2026-12-03 every white replacement pass (main recolor and the finalPreflight `enforceOffWhiteInPdf` retry) handles one page at a time without PNG round trips:

1. Ghostscript `pngalpha` writes the page PNG (rendering unchanged).
2. `src/modules/pdf/raster-png-decoder.ts` streams it into a single RGBA buffer (no extra inflated or unfiltered copies). Only 8-bit RGBA non-interlaced input is accepted; anything else fails loudly with the page file name.
3. Recolor works in place on that buffer. All mask passes of the page share one zeroed `Float32Array`; blur and dilate use row buffers and 16-column blocks; pinhole fill keeps two rows of marks.
4. The mask is released, then `src/modules/pdf/raster-pdf-image.ts` writes the page as raw FlateDecode image XObjects with native zlib (level 1 since 2026-12-04, see below): the same objects pdf-lib `embedPng` built (DeviceRGB 8 bpc, DeviceGray SMask with `Decode [0 1]` only when some alpha is below 255; opaque crop for stripped soft masks).

Pixels and recolor/preflight statistics are identical to the previous implementation: decoded image streams and Ghostscript rasterization at the order DPI matched on 17 live orders and on the `enforce` retry path. Compressed bytes differ (native zlib instead of pako), so the intermediate RGB PDF size changes; CMYK output is re-encoded by Ghostscript anyway.

Memory model: the peak per page is about 8 bytes per pixel (RGBA 4 + Float32 mask 4) on top of the worker baseline. The engraving page is a full A3 sheet (297x420 mm), but since 2026-12-04 only its text zone is held in memory (see Engraving Zone Cut below); a whole A3 page is held only on fallback:

| Page | 800 DPI | 1200 DPI |
| --- | ---: | ---: |
| Engraving zone A4 (210x22 mm), cut | ~4.6 Mpx, ~40 MB | ~10.3 Mpx, ~85 MB |
| Engraving (A3), fallback | ~124 Mpx, ~1.0 GB | ~278 Mpx, ~2.2 GB |
| Poster A4 | ~62 Mpx, ~0.5 GB | ~139 Mpx, ~1.1 GB |
| Poster A5 | ~31 Mpx, ~0.25 GB | ~69 Mpx, ~0.55 GB |

Measured on 2026-12-03 (local Docker, Node 20.20.2, Ghostscript 10.00.0, `--max-old-space-size=768`, `RASTERIZE_CONCURRENCY=1`, CMYK, 17 live orders, whole `generateForOrder` per order):

| Orders | Peak memory before -> after | CPU node+gs before -> after |
| --- | --- | --- |
| 1200 DPI, poster + engraving (3) | 4.3 GB -> 2.2 GB | -40..43% |
| 1200 DPI, poster only (1) | 1.7 GB -> 0.62 GB | -49% |
| 800 DPI, poster + engraving (4) | 2.0-2.1 GB -> 1.05 GB | -47..66% |
| 800 DPI, poster only (9) | 0.65-1.24 GB -> 0.32-0.60 GB | -73..82% |

Total CPU over the 17 orders: node 1466 s -> 300 s, node+gs 1927 s -> 746 s (-61%). Most of the old CPU went into residual near-white counting (an options object spread per pixel), not into PNG coding. A 1200 DPI order with engraving was OOM-killed under a 3000 MB limit without swap before the change and completes with a 2.26 GB peak after it.

Re-measured on the production host on 2026-12-03 (x86, shared 8 vCPU; one container per run with the `order-worker` limits `--cpus=1 --memory=3000m --memory-swap=3000m`, `--network none`, sources stubbed to local files; old image = code before the change, new image = `2225ed0`). Peak = container `memory.peak`, CPU = container node+gs:

| Order | Materials | DPI | Peak old -> new | CPU old -> new | Wall old -> new |
| --- | --- | ---: | --- | --- | --- |
| 40596 | poster A4 + engraving | 1200 | OOM-killed -> 2227 MB | killed after 140 s -> 226 s | -> 226 s |
| 40792 | poster A5 | 1200 | 1710 -> 619 MB | 85 -> 45 s | 85 -> 45 s |
| 40789 | poster A4 + engraving | 800 | 2097 -> 1070 MB | 365 -> 125 s | 366 -> 125 s |
| 40786 | poster A4 + engraving + sticker | 800 | 2073 -> 1034 MB | 438 -> 133 s | 439 -> 133 s |
| 40790 | poster A4 | 800 | 1245 -> 570 MB | 298 -> 45 s | 299 -> 45 s |
| 40787 | poster A5 | 800 | 675 -> 315 MB | 169 -> 28 s | 170 -> 28 s |

Peaks match the local measurement within a few percent. CPU on the production host is about 2x the local ARM numbers for both versions; the reduction there is -72% on the five orders that finish on both versions. With `--cpus=1` wall time equals CPU time.

### Engraving Zone Cut

Since 2026-12-04 the engraving page is recolored through its text zone (`resolveEngravingZoneRectPt` in `material-generator.ts`: bottom-right corner of the A3 sheet, A4 210x22 mm, A5 148x22 mm). Pixels, image streams and stats stay those of the whole-page recolor:

1. Ghostscript still renders the whole A3 page. A zone-only render or a zone-only image in the PDF shifts anti-aliased edges by up to 1 px (Ghostscript keeps the page matrix in float32 and resamples a smaller image differently), so both were rejected (experiments in `artifacts/diagnostics/engraving-zone-2026-12-03/README.md`).
2. `src/modules/pdf/raster-region.ts` decodes only the zone plus a margin and counts the pixels outside it while streaming the PNG. The margin is `recolorReachPx`: 6 px plus dilate and blur radius of the widest recolor pass (9 px at the default feather 2). Equality needs only a margin wider than the dilate radius; `tests/engraving-zone-recolor.test.ts` pins that.
3. If any pixel outside the zone is visible (alpha > 0), for example text that does not fit, the whole page is decoded and recolored as before.
4. Recolor runs on the cut. Premultiplied-alpha detection samples the grid of the whole page; `zeroed_transparent_pixels` adds the transparent pixels outside the cut that sanitizing would have zeroed.
5. The page image keeps the full A3 size: rows and columns outside the cut are written as RGBA 0 (`embedRgbaRasterAsPage` in `raster-pdf-image.ts`), so the decoded image XObject and its SMask equal the whole-page path.

The cut applies only without `stripSoftMask` and with transparent RGB sanitizing on (the engraving defaults); otherwise whole pages are used. `white_recolor` stats of engraving files gain `content_rect_pages`, `content_rect_fallback_pages` and `content_rect_outside_pixels`. A fallback logs warn `pdf_content_rect_fallback` (`orderId`, `filename`, `fallbackPages`, `outsidePixels`): the PDF is still correct, only memory and CPU are those of a whole A3 page. Unchanged: Ghostscript rasterization and pdfwrite CMYK conversion of the A3 page, poster and sticker pages, and the finalPreflight `enforceOffWhiteInPdf` retry (it recolors whole pages).

Measured on 2026-12-04 with the same local harness as the 2026-12-03 table (before = `18aa471`, after = this change). All 29 output files match: 17 orders at their DPI plus 40596 and 40722 forced to 800 DPI, compared by Ghostscript render at the order DPI, decoded image streams and recolor/preflight stats. All 9 engraving files used the cut, none fell back.

| Orders | Peak memory before -> after | CPU node+gs before -> after |
| --- | --- | --- |
| 1200 DPI, poster + engraving A4 (40596, 40743) | 2.2 GB -> 1.14 GB | 120-128 s -> 97-98 s (-19..23%) |
| 1200 DPI, poster + engraving A5 (40722) | 2.2 GB -> 0.62 GB | 99 -> 74 s (-25%) |
| 800 DPI, poster + engraving A4 (40786, 40789) | 1.01-1.05 GB -> 0.58 GB | 66-68 s -> 59 s (-11..13%) |
| 800 DPI, poster + engraving A5 (40780, 40799) | 1.05 GB -> 0.32-0.34 GB | 48-50 s -> 38-40 s (-19..20%) |
| Poster only (10 orders) | unchanged | unchanged (within +-6% run noise) |

Total CPU over the 17 orders: node 300 s -> 188 s, node+gs 744 s -> 635 s (-15%). Under `--memory=3000m` without swap, 40596 peaks at 1149 MB (2234 MB before). The peak of an order with engraving is now set by its poster page (A4 at 1200 DPI ~1.1 GB); most of the remaining engraving CPU is Ghostscript (rasterizing and pdfwrite of the A3 page).

Re-measured on the production host on 2026-12-04 with the harness of the 2026-12-03 host table (one container per run, `--cpus=1 --memory=3000m --memory-swap=3000m`, `--network none`, sources stubbed; old image = `2225ed0`, new image = `468750a`, the zone cut and zlib level 1 together). Outputs of both images were compared on the host: all 14 files identical (Ghostscript render at the order DPI, decoded image streams, recolor/preflight stats, file sizes), all 5 engraving files used the cut (`content_rect_pages` 1, no fallback). With `--cpus=1` wall time equals CPU time:

| Order | Materials | DPI | Peak old -> new | CPU old -> new |
| --- | --- | ---: | --- | --- |
| 40596 | poster A4 + engraving | 1200 | 2217 -> 1130 MB | 225 -> 175 s (-22%) |
| 40722 | poster A5 + engraving | 1200 | 2221 -> 609 MB | 187 -> 132 s (-29%) |
| 40789 | poster A4 + engraving | 800 | 1075 -> 563 MB | 123 -> 103 s (-16%) |
| 40786 | poster A4 + engraving + sticker | 800 | 1035 -> 565 MB | 133 -> 114 s (-14%) |
| 40799 | poster A5 + engraving | 800 | 1049 -> 323 MB | 93 -> 73 s (-22%) |
| 40792 | poster A5 | 1200 | 606 -> 614 MB | 42 -> 43 s |
| 40790 | poster A4 | 800 | 577 -> 560 MB | 44 -> 42 s |
| 40787 | poster A5 | 800 | 316 -> 311 MB | 28 -> 28 s |

Peaks match the local measurement within ~2%. The old image reproduces its 2026-12-03 host run (40596 2227 MB / 226 s then, 2217 MB / 225 s now). Poster-only orders stay within run noise. The first live orders with engraving after the deploy (2026-12-04 15:04 UTC, 800 DPI: 40864 A4 + engraving + sticker in 91 s, 40868 A5 + engraving in 65 s) reached Telegram without `pdf_content_rect_fallback`.

zlib level 1 for the intermediate RGB images (`DEFLATE_LEVEL` in `raster-pdf-image.ts`), measured separately on top of the zone cut with the same 17 orders: all 25 final files identical (render, decoded image streams, stats, even file size, because Ghostscript re-encodes the CMYK output), CPU node 188 s -> 171 s, node+gs 635 s -> 599 s (-6%), lower on 16 of 17 orders. Only the intermediate RGB PDF grows (on a 400 DPI test render 1.5-4x, from 0.1-0.6 MB to 0.4-0.9 MB). With `PDF_COLOR_SPACE=RGB` that intermediate is the output file, so RGB outputs are larger.

## Telegram Metrics

The production PDF caption shows only `Час опрацювання: <...>`, the end-to-end order processing time inside the order worker.

DPI and white metrics are not shown in the caption. Use the `pdf_pipeline_finished` log instead:

- `rasterizeDpi` is the DPI the order was processed with.
- `finalPreflightCorrectedPixels` is the number of pixels corrected by finalPreflight retry. For the validated `F7F6F2` broad run this was `0` on all matched successful orders.
- Residual near-white counts (`residual_strict_white_pixels`, `residual_aggressive_white_pixels`) are kept only in the generated file details and are not logged.

## Ghostscript Concurrency

`RASTERIZE_CONCURRENCY` is the cap for rasterize/Ghostscript-heavy operations inside one `PdfPipelineService` instance:

- material generation rasterize/rebuild/CMYK work;
- post-embed QR/Spotify CMYK conversion;
- finalPreflight residual measurement;
- finalPreflight aggressive enforce;
- finalPreflight retry CMYK conversion.

Previous broad validation saw `maxGhostscriptProcesses=3` with order/rasterize concurrency set to `2` because finalPreflight and post-embed CMYK were outside the semaphore. That is now fixed in code.

Semaphore smoke after the fix:

- artifact: `artifacts/diagnostics/live-white-smoke-f7f6f2-semaphore-800-p2-r2-20260426.json`
- orders: `29846`, `29845`
- max active orders: `2`
- max Ghostscript processes: `2`
- finalPreflight corrected pixels: `0` for both orders

## Validated Live Result

Broad A/B validation on live orders `29846..29820`, matched successful orders: `23`.

| Metric | `FFFEFA` baseline | `F7F6F2` current default |
| --- | ---: | ---: |
| Pipeline phase | 2633.4s | 1354.0s |
| Projected successful orders/day | ~755 | ~1468 |
| FinalPreflight corrected pixels | 39,950,659 | 0 |
| Orders with zero corrected pixels | 2 / 23 | 23 / 23 |
| Aggressive white out share | 0.000274% | 0.000687% |
| Avg edge delta | baseline | +0.027 |
| Avg RMSE delta | baseline | -2.776 |

Artifacts:

- `artifacts/diagnostics/live-white-broad-fffe-800-p2-r2-20260426.json`
- `artifacts/diagnostics/live-white-broad-f7f6f2-800-p2-r2-20260426.json`

## Server Validation After Deploy

After deploying to the server, test with the same production env and verify:

- `pdf_pipeline_started.rasterizeDpi` is `800` for standard SKUs and `1200` for high-detail SKUs.
- Telegram caption shows processing time; `pdf_pipeline_finished` logs the expected `rasterizeDpi` and `finalPreflightCorrectedPixels`.
- `finalPreflightCorrectedPixels` stays `0` or near `0` for most normal orders.
- Ghostscript process count does not exceed the configured cap under `ORDER_QUEUE_CONCURRENCY=2`.
- Missing design source orders fail deterministically before PDF generation and do not use preview as print source.
