# Current PDF Pipeline

Last updated: 2026-12-03.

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
4. The mask is released, then `src/modules/pdf/raster-pdf-image.ts` writes the page as raw FlateDecode image XObjects with native zlib: the same objects pdf-lib `embedPng` built (DeviceRGB 8 bpc, DeviceGray SMask with `Decode [0 1]` only when some alpha is below 255; opaque crop for stripped soft masks).

Pixels and recolor/preflight statistics are identical to the previous implementation: decoded image streams and Ghostscript rasterization at the order DPI matched on 17 live orders and on the `enforce` retry path. Compressed bytes differ (native zlib instead of pako), so the intermediate RGB PDF size changes by a few percent; CMYK output is re-encoded by Ghostscript anyway.

Memory model: the peak per page is about 8 bytes per pixel (RGBA 4 + Float32 mask 4) on top of the worker baseline. The largest page is the engraving page, which is a full A3 sheet (297x420 mm):

| Page | 800 DPI | 1200 DPI |
| --- | ---: | ---: |
| Engraving (A3) | ~124 Mpx, ~1.0 GB | ~278 Mpx, ~2.2 GB |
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
