import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildCaption,
  buildPreviewCaption,
  sendOrderFilesToTelegram,
} from "../src/modules/telegram/telegram-client";

test("buildCaption puts warnings first and hides QR link when absent", () => {
  const caption = buildCaption({
    orderId: "555",
    fileNames: ["CGU_AA5_555_1_1.pdf"],
    flags: ["QR +"],
    warnings: ["🚨 QR не згенеровано", "⚠️ Preview warning: 404"],
    qrUrl: null,
  });

  assert.match(caption, /^Попередження:\n🚨 QR не згенеровано\n⚠️ Preview warning: 404/);
  assert.doesNotMatch(caption, /Посилання QR:/);
  assert.doesNotMatch(caption, /\nПримітки:\n🚨 QR не згенеровано/);
});

test("buildCaption adds green check when no warnings exist", () => {
  const caption = buildCaption({
    orderId: "556",
    fileNames: ["CGU_AA5_556_1_1.pdf"],
    flags: [],
    warnings: [],
    qrUrl: null,
  });

  assert.match(caption, /^✅ Замовлення 556/);
});

test("buildCaption highlights manual A6 and keychain flags", () => {
  const caption = buildCaption({
    orderId: "557",
    fileNames: ["CGU_AA5_557_1_3.pdf"],
    flags: ["QR +", "A6 +", "B +"],
    warnings: [],
    qrUrl: null,
  });

  assert.match(caption, /\n📌 QR \+\n📌 A6 \+\n📌 B \+/);
});

test("buildCaption shows processing time but hides DPI and white metrics", () => {
  const caption = buildCaption({
    orderId: "558",
    fileNames: ["CGU_AA5_558_1_1.pdf"],
    flags: [],
    warnings: [],
    qrUrl: null,
    pipelineMetrics: {
      rasterizeDpi: 1200,
      finalWhiteStrictPixels: 0,
      finalWhiteAggressivePixels: 0,
      finalWhiteCorrectedPixels: 0,
      orderProcessingDurationMs: 125000,
    },
  });

  assert.equal(
    caption,
    "✅ Замовлення 558\n\nФайли:\nCGU_AA5_558_1_1.pdf\n\nЧас опрацювання: 2хв 5с",
  );
});

test("buildCaption appends normalized customer comment after flags", () => {
  const caption = buildCaption({
    orderId: "559",
    fileNames: ["CGU_AA5_559_1_1.pdf"],
    flags: ["QR +"],
    warnings: [],
    qrUrl: null,
    customerComment: "  Без коробки, будь ласка\r\n\r\n\r\n\r\nДякую  ",
  });

  assert.match(
    caption,
    /\n📌 QR \+\n\nКоментар клієнта:\nБез коробки, будь ласка\n\nДякую$/,
  );
});

test("buildCaption omits customer comment block when comment is blank", () => {
  for (const customerComment of [null, undefined, "", "   \r\n  "]) {
    const caption = buildCaption({
      orderId: "560",
      fileNames: ["CGU_AA5_560_1_1.pdf"],
      flags: [],
      warnings: [],
      qrUrl: null,
      customerComment,
    });

    assert.doesNotMatch(caption, /Коментар клієнта/);
  }
});

test("buildCaption truncates long customer comment but keeps flags", () => {
  const caption = buildCaption({
    orderId: "561",
    fileNames: ["CGU_AA5_561_1_1.pdf"],
    flags: ["Термінове"],
    warnings: [],
    qrUrl: null,
    customerComment: "а".repeat(2000),
  });

  assert.equal(caption.length, 1024);
  assert.match(caption, /\n📌 Термінове\n\nКоментар клієнта:\nа+\.\.\.$/);
});

test("buildCaption does not leave half of an emoji when truncating customer comment", () => {
  for (const customerComment of ["😍".repeat(600), `a${"😍".repeat(600)}`]) {
    const caption = buildCaption({
      orderId: "562",
      fileNames: ["CGU_AA5_562_1_1.pdf"],
      flags: [],
      warnings: [],
      qrUrl: null,
      customerComment,
    });

    assert.ok(caption.length <= 1024);
    assert.match(caption, /😍\.\.\.$/);
  }
});

test("buildPreviewCaption includes engraving and sticker text when present", () => {
  const caption = buildPreviewCaption({
    orderId: "29068",
    previewDetails: {
      engravingTexts: ["25.05.25", "Найкращому татові"],
      stickerTexts: ["Любимо тебе"],
    },
  });

  assert.match(caption, /^Замовлення 29068\nПрев'ю макету/);
  assert.match(caption, /\nГравіювання:\n- 25\.05\.25\n- Найкращому татові/);
  assert.match(caption, /\nСтікер:\n- Любимо тебе/);
});

test("buildPreviewCaption includes product quantities when provided", () => {
  const caption = buildPreviewCaption({
    orderId: "29565",
    previewDetails: {
      quantityLines: ["PhotoPosterA5WoodWW × 5 шт"],
      engravingTexts: [],
      stickerTexts: [],
    },
  });

  assert.match(caption, /^Замовлення 29565\nПрев'ю макету/);
  assert.match(caption, /\nКількість:\n- PhotoPosterA5WoodWW × 5 шт/);
});

test("sendOrderFilesToTelegram keeps preview ids separate from file message ids", async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "telegram-client-test-"));
  const pdfPath = path.join(tempDir, "CGU_AA5_29403_1_1.pdf");
  await fs.writeFile(pdfPath, Buffer.from("%PDF-1.4\n% test\n"));

  t.after(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  let previewCaption = "";
  let fileCaption = "";

  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const urlString = String(url);
    calls.push(urlString);

    if (urlString.includes("/sendPhoto")) {
      const form = init?.body;
      if (form instanceof FormData) {
        previewCaption = String(form.get("caption") ?? "");
      }
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 700 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }

    if (urlString.includes("/sendDocument")) {
      const form = init?.body;
      if (form instanceof FormData) {
        fileCaption = String(form.get("caption") ?? "");
      }
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 701 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }

    throw new Error(`Unexpected fetch URL: ${urlString}`);
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const result = await sendOrderFilesToTelegram({
    botToken: "token",
    chatId: "-100123",
    messageThreadId: "456",
    orderId: "29403",
    flags: [],
    warnings: [],
    qrUrl: null,
    previewImages: ["https://example.com/preview.jpg"],
    previewDetails: {
      engravingTexts: ["23.06.1999"],
      stickerTexts: ["Cancer"],
    },
    customerComment: "Без коробки",
    generatedFiles: [
      {
        filename: "CGU_AA5_29403_1_1.pdf",
        path: pdfPath,
      },
    ],
  });

  assert.deepEqual(calls.length, 2);
  assert.deepEqual(result.preview_message_ids, [700]);
  assert.deepEqual(result.message_ids, [701]);
  assert.equal(result.preview_count, 1);
  assert.equal(result.message_count, 1);
  assert.match(previewCaption, /\nГравіювання:\n- 23\.06\.1999/);
  assert.match(previewCaption, /\nСтікер:\n- Cancer/);
  assert.doesNotMatch(previewCaption, /Коментар клієнта/);
  assert.doesNotMatch(fileCaption, /Гравіювання|Стікер/);
  assert.match(fileCaption, /\n\nКоментар клієнта:\nБез коробки$/);
});
