import assert from "node:assert/strict";
import test from "node:test";
import type { RasterImage } from "../src/modules/pdf/pdf.types";
import { __materialGeneratorTestUtils } from "../src/modules/pdf/material-generator";

const { blurMaskInPlace, dilateMaskInPlace, fillMaskPinholes } = __materialGeneratorTestUtils;

// Reference implementations: the previous full-size-temp versions, kept to prove the in-place
// line-buffer filters produce bit-identical Float32 masks.
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function referenceBlur(mask: Float32Array, width: number, height: number, radius: number): void {
  const kernelSize = radius * 2 + 1;
  const temp = new Float32Array(mask.length);
  for (let y = 0; y < height; y += 1) {
    let sum = 0;
    for (let x = -radius; x <= radius; x += 1) sum += mask[y * width + clamp(x, 0, width - 1)]!;
    for (let x = 0; x < width; x += 1) {
      temp[y * width + x] = sum / kernelSize;
      sum += mask[y * width + clamp(x + radius + 1, 0, width - 1)]! - mask[y * width + clamp(x - radius, 0, width - 1)]!;
    }
  }
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = -radius; y <= radius; y += 1) sum += temp[clamp(y, 0, height - 1) * width + x]!;
    for (let y = 0; y < height; y += 1) {
      mask[y * width + x] = sum / kernelSize;
      sum += temp[clamp(y + radius + 1, 0, height - 1) * width + x]! - temp[clamp(y - radius, 0, height - 1) * width + x]!;
    }
  }
}

function referenceDilate(mask: Float32Array, width: number, height: number, radius: number): void {
  const temp = new Float32Array(mask.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let maxVal = 0;
      for (let dx = -radius; dx <= radius; dx += 1) maxVal = Math.max(maxVal, mask[y * width + clamp(x + dx, 0, width - 1)]!);
      temp[y * width + x] = maxVal;
    }
  }
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) {
      let maxVal = 0;
      for (let dy = -radius; dy <= radius; dy += 1) maxVal = Math.max(maxVal, temp[clamp(y + dy, 0, height - 1) * width + x]!);
      mask[y * width + x] = maxVal;
    }
  }
}

function referencePinholes(png: RasterImage, mask: Float32Array, minNeighborMask: number, maxAlpha: number, minNeighbors: number): number {
  const { width, height } = png;
  const marks = new Uint8Array(mask.length);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = y * width + x;
      if (mask[index]! >= minNeighborMask || png.data[index * 4 + 3]! > maxAlpha) continue;
      let neighbors = 0;
      for (let ny = -1; ny <= 1; ny += 1) {
        for (let nx = -1; nx <= 1; nx += 1) {
          if ((nx !== 0 || ny !== 0) && mask[(y + ny) * width + (x + nx)]! >= minNeighborMask) neighbors += 1;
        }
      }
      if (neighbors >= minNeighbors) marks[index] = 1;
    }
  }
  let filled = 0;
  for (let index = 0; index < marks.length; index += 1) {
    if (marks[index]) {
      mask[index] = 1;
      filled += 1;
    }
  }
  return filled;
}

function randomMask(length: number, seed: number): Float32Array {
  const mask = new Float32Array(length);
  let state = seed;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const roll = state / 0x100000000;
    mask[index] = roll < 0.45 ? 0 : roll < 0.8 ? 1 : roll;
  }
  return mask;
}

function randomRaster(width: number, height: number, seed: number): RasterImage {
  const data = Buffer.alloc(width * height * 4);
  let state = seed;
  for (let index = 3; index < data.length; index += 4) {
    state = (state * 22695477 + 1) >>> 0;
    data[index] = state >>> 24 < 90 ? state & 0x1f : 255;
  }
  return { width, height, data };
}

const SIZES: Array<[number, number]> = [
  [1, 1],
  [1, 9],
  [9, 1],
  [2, 2],
  [3, 3],
  [17, 5],
  [64, 48],
];

test("blur and dilate in place match the full-size temp implementations bit for bit", () => {
  for (const [width, height] of SIZES) {
    for (const radius of [1, 2, 5]) {
      const seed = width * 131 + height * 7 + radius;
      const actualBlur = randomMask(width * height, seed);
      const expectedBlur = Float32Array.from(actualBlur);
      blurMaskInPlace(actualBlur, width, height, radius);
      referenceBlur(expectedBlur, width, height, radius);
      assert.deepEqual(actualBlur, expectedBlur, `blur ${width}x${height} r=${radius}`);

      const actualDilate = randomMask(width * height, seed + 1);
      const expectedDilate = Float32Array.from(actualDilate);
      dilateMaskInPlace(actualDilate, width, height, radius);
      referenceDilate(expectedDilate, width, height, radius);
      assert.deepEqual(actualDilate, expectedDilate, `dilate ${width}x${height} r=${radius}`);
    }
  }
});

test("fillMaskPinholes with row-delayed marks matches the full marks buffer", () => {
  const settings: Array<[number, number, number]> = [
    [0.86, 40, 6],
    [0.92, 18, 7],
    [0.5, 255, 1],
  ];
  for (const [width, height] of SIZES) {
    for (const [minNeighborMask, maxAlpha, minNeighbors] of settings) {
      const png = randomRaster(width, height, width + height);
      const actual = randomMask(width * height, width * 17 + height);
      const expected = Float32Array.from(actual);

      const actualFilled = fillMaskPinholes({ png, mask: actual, minNeighborMask, maxAlpha, minNeighbors });
      const expectedFilled = referencePinholes(png, expected, minNeighborMask, maxAlpha, minNeighbors);

      assert.equal(actualFilled, expectedFilled, `filled count ${width}x${height}`);
      assert.deepEqual(actual, expected, `mask ${width}x${height} min=${minNeighbors}`);
    }
  }
});
