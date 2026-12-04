import assert from "node:assert/strict";
import test from "node:test";
import { inflateSync } from "node:zlib";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  type PDFPage,
} from "pdf-lib";
import type { PagePlacement, RasterImage } from "../src/modules/pdf/pdf.types";
import {
  drawImageXObject,
  embedImageXObject,
  embedRgbaRaster,
  embedRgbaRasterAsPage,
} from "../src/modules/pdf/raster-pdf-image";

const { PNG } = require("pngjs") as {
  PNG: { sync: { write(png: RasterImage): Buffer } };
};

type DecodedImage = {
  dict: Record<string, string>;
  pixels: Buffer;
  smask: { dict: Record<string, string>; pixels: Buffer } | null;
};

function createRaster(width: number, height: number, alphaAt: (x: number, y: number) => number): RasterImage {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = (x * 13 + y) & 0xff;
      data[index + 1] = (y * 7) & 0xff;
      data[index + 2] = (x ^ y) & 0xff;
      data[index + 3] = alphaAt(x, y);
    }
  }
  return { width, height, data };
}

function describeDict(dict: PDFDict): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [key, value] of dict.entries()) {
    const name = key.decodeText();
    if (name === "Length" || name === "SMask") continue;
    entries[name] = value instanceof PDFArray ? `[${value.asArray().map(String).join(" ")}]` : String(value);
  }
  return entries;
}

function lookupStream(doc: PDFDocument, ref: PDFRef): PDFRawStream {
  const stream = doc.context.lookup(ref);
  assert.ok(stream instanceof PDFRawStream);
  return stream;
}

function decodeImage(doc: PDFDocument, ref: PDFRef): DecodedImage {
  const stream = lookupStream(doc, ref);
  const smaskRef = stream.dict.get(PDFName.of("SMask"));
  const smaskStream = smaskRef instanceof PDFRef ? lookupStream(doc, smaskRef) : null;
  return {
    dict: describeDict(stream.dict),
    pixels: inflateSync(stream.contents),
    smask: smaskStream
      ? { dict: describeDict(smaskStream.dict), pixels: inflateSync(smaskStream.contents) }
      : null,
  };
}

function pageImageRefs(page: PDFPage): PDFRef[] {
  const resources = page.node.Resources();
  const xObjects = resources?.lookupMaybe(PDFName.of("XObject"), PDFDict);
  if (!xObjects) return [];
  return xObjects.values().filter((value): value is PDFRef => value instanceof PDFRef);
}

async function reloadSingleImage(bytes: Uint8Array): Promise<{ doc: PDFDocument; image: DecodedImage }> {
  const doc = await PDFDocument.load(bytes);
  const refs = pageImageRefs(doc.getPage(0));
  assert.equal(refs.length, 1);
  return { doc, image: decodeImage(doc, refs[0]!) };
}

function pageContentWithoutImageNames(doc: PDFDocument): string {
  const contents = doc.getPage(0).node.Contents();
  assert.ok(contents instanceof PDFArray);
  const text = contents
    .asArray()
    .map((ref) => {
      assert.ok(ref instanceof PDFRef);
      return inflateSync(lookupStream(doc, ref).contents).toString("latin1");
    })
    .join("\n");
  return text.replace(/\/Image-\d+/g, "/Image");
}

async function embedViaPdfLibPng(raster: RasterImage, size: { width: number; height: number }) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([size.width, size.height]);
  const image = await doc.embedPng(PNG.sync.write(raster));
  page.drawImage(image, { x: 0, y: 0, width: size.width, height: size.height });
  return doc.save();
}

test("embedRgbaRaster matches pdf-lib embedPng for a raster with transparency", async () => {
  const raster = createRaster(2000, 1000, (x, y) => (x < 40 || y % 97 === 0 ? 0 : x % 5 === 0 ? 128 : 255));
  const pageSize = { width: 400, height: 200 };

  const doc = await PDFDocument.create();
  const page = doc.addPage([pageSize.width, pageSize.height]);
  drawImageXObject(page, await embedRgbaRaster(doc, raster), { x: 0, y: 0, ...pageSize });
  const actual = await reloadSingleImage(await doc.save());
  const expected = await reloadSingleImage(await embedViaPdfLibPng(raster, pageSize));

  assert.deepEqual(actual.image.dict, expected.image.dict);
  assert.ok(actual.image.pixels.equals(expected.image.pixels), "RGB stream differs");
  assert.ok(actual.image.smask && expected.image.smask);
  assert.deepEqual(actual.image.smask.dict, expected.image.smask.dict);
  assert.ok(actual.image.smask.pixels.equals(expected.image.smask.pixels), "alpha stream differs");
  assert.equal(pageContentWithoutImageNames(actual.doc), pageContentWithoutImageNames(expected.doc));
});

test("embedRgbaRaster omits the SMask for a fully opaque raster, like embedPng", async () => {
  const raster = createRaster(31, 17, () => 255);

  const doc = await PDFDocument.create();
  const page = doc.addPage([31, 17]);
  drawImageXObject(page, await embedRgbaRaster(doc, raster), { x: 0, y: 0, width: 31, height: 17 });
  const actual = await reloadSingleImage(await doc.save());
  const expected = await reloadSingleImage(await embedViaPdfLibPng(raster, { width: 31, height: 17 }));

  assert.equal(actual.image.smask, null);
  assert.equal(expected.image.smask, null);
  assert.deepEqual(actual.image.dict, expected.image.dict);
  assert.ok(actual.image.pixels.equals(expected.image.pixels));
});

test("embedImageXObject writes exactly the rows produced by fillRgbRows", async () => {
  const width = 1500;
  const height = 1200;
  const doc = await PDFDocument.create();
  const page = doc.addPage([150, 120]);
  const ref = await embedImageXObject(doc, {
    width,
    height,
    fillRgbRows: (firstRow, rowCount, out) => {
      for (let row = 0; row < rowCount; row += 1) {
        out.fill((firstRow + row) & 0xff, row * width * 3, (row + 1) * width * 3);
      }
    },
  });
  drawImageXObject(page, ref, { x: 10.5, y: 20.25, width: 100, height: 80 });
  const { doc: reloaded, image } = await reloadSingleImage(await doc.save());

  assert.equal(image.smask, null);
  assert.equal(image.dict.Width, String(width));
  assert.equal(image.dict.Height, String(height));
  assert.equal(image.dict.ColorSpace, "/DeviceRGB");
  assert.equal(image.pixels.length, width * height * 3);
  for (const row of [0, 1, 700, 1199]) {
    assert.equal(image.pixels[row * width * 3], row & 0xff, `row ${row}`);
    assert.equal(image.pixels[(row + 1) * width * 3 - 1], row & 0xff, `row ${row} end`);
  }
  assert.match(pageContentWithoutImageNames(reloaded), /1 0 0 1 10\.5 20\.25 cm[\s\S]*100 0 0 80 0 0 cm[\s\S]*\/Image Do/);
});

test("embedImageXObject rejects when a row filler throws", async () => {
  const doc = await PDFDocument.create();
  await assert.rejects(
    embedImageXObject(doc, {
      width: 2000,
      height: 2000,
      fillRgbRows: (firstRow) => {
        if (firstRow > 0) throw new Error("fill failed on a later batch");
      },
    }),
    /fill failed on a later batch/,
  );
});

test("embedRgbaRaster rejects a raster whose buffer does not match its size", async () => {
  const doc = await PDFDocument.create();
  const raster = { width: 10, height: 10, data: Buffer.alloc(10 * 9 * 4) };
  await assert.rejects(embedRgbaRaster(doc, raster), /has 360 bytes, expected 400/);
});

// The page raster a cut came from: the cut's pixels at `placement`, RGBA 0,0,0,0 elsewhere.
function pageAround(cut: RasterImage, placement: PagePlacement) {
  const page = { width: placement.pageWidth, height: placement.pageHeight, data: Buffer.alloc(placement.pageWidth * placement.pageHeight * 4) };
  for (let y = 0; y < cut.height; y += 1) {
    cut.data.copy(page.data, ((placement.y + y) * page.width + placement.x) * 4, y * cut.width * 4, (y + 1) * cut.width * 4);
  }
  return page;
}

async function embedOnPage(embed: (doc: PDFDocument) => Promise<PDFRef>) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  drawImageXObject(page, await embed(doc), { x: 0, y: 0, width: 300, height: 200 });
  return reloadSingleImage(await doc.save());
}

test("embedRgbaRasterAsPage writes the same image as embedRgbaRaster of the whole page", async () => {
  const cases = [
    { cut: createRaster(700, 90, (x) => (x % 9 === 0 ? 0 : 255)), placement: { pageWidth: 1500, pageHeight: 1200, x: 800, y: 1110 } },
    { cut: createRaster(150, 40, () => 255), placement: { pageWidth: 1500, pageHeight: 1200, x: 0, y: 0 } },
    { cut: createRaster(40, 30, (x) => (x === 3 ? 100 : 255)), placement: { pageWidth: 40, pageHeight: 30, x: 0, y: 0 } },
  ];

  for (const { cut, placement } of cases) {
    const actual = await embedOnPage((doc) => embedRgbaRasterAsPage(doc, cut, placement));
    const expected = await embedOnPage((doc) => embedRgbaRaster(doc, pageAround(cut, placement)));

    assert.deepEqual(actual.image.dict, expected.image.dict);
    assert.ok(actual.image.pixels.equals(expected.image.pixels), "RGB stream differs");
    assert.ok(actual.image.smask && expected.image.smask, "both need an SMask");
    assert.deepEqual(actual.image.smask.dict, expected.image.smask.dict);
    assert.ok(actual.image.smask.pixels.equals(expected.image.smask.pixels), "alpha stream differs");
    assert.equal(pageContentWithoutImageNames(actual.doc), pageContentWithoutImageNames(expected.doc));
  }
});

test("embedRgbaRasterAsPage omits the SMask only for an opaque cut that covers the page", async () => {
  const cut = createRaster(40, 30, () => 255);
  const actual = await embedOnPage((doc) => embedRgbaRasterAsPage(doc, cut, { pageWidth: 40, pageHeight: 30, x: 0, y: 0 }));
  const expected = await embedOnPage((doc) => embedRgbaRaster(doc, cut));

  assert.equal(actual.image.smask, null);
  assert.equal(expected.image.smask, null);
  assert.ok(actual.image.pixels.equals(expected.image.pixels));
});

test("embedRgbaRasterAsPage rejects a cut that does not fit the page or its own size", async () => {
  const doc = await PDFDocument.create();
  const cut = createRaster(10, 10, () => 255);
  await assert.rejects(
    embedRgbaRasterAsPage(doc, cut, { pageWidth: 20, pageHeight: 20, x: 11, y: 0 }),
    /lies outside the page/,
  );
  await assert.rejects(
    embedRgbaRasterAsPage(doc, { ...cut, height: 11 }, { pageWidth: 20, pageHeight: 20, x: 0, y: 0 }),
    /has 400 bytes, expected 440/,
  );
});
