/**
 * PDF バイト列 → テキスト抽出 (`unpdf` ラッパ)。
 *
 * - 抽出失敗 / 0 文字 / タイムアウト時は **null** を返す (架空文字列で埋めない)
 * - unpdf は Mozilla pdf.js を Vercel Serverless 対応にバンドルした OSS 実装
 *   (Apache-2.0)。`getDocumentProxy` が disableFontFace を自動設定するので
 *   Node.js 環境でフォント不足エラーを出さない
 * - 画像化 PDF (スキャン取込み) は文字情報を持たないため 0 文字になる →
 *   呼び出し側で `unknown` 扱い (OCR は導入しない — ルール1 整合)
 * - 日本語フォントの文字対応表 (CMap) は unpdf に入っていない。渡さないと、表を名前だけで
 *   参照する PDF の文字が例外にもならずに消える (短信の約8%でサマリーのページが抜けていた)。
 *   同じ版の pdf.js の配布物 (pdfjs-dist) にある公式の表を読む
 */
import { access, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractText, getDocumentProxy } from "unpdf";
import { recordIrPdfPdfParse } from "../../../../../src/shared/notion-archive/ir-pdf-timing.js";

const DEFAULT_TIMEOUT_MS = 5_000;

/** 対応表の置き場所。Worker バンドルの起動検証では import.meta.url が無いので、使うときに決める。 */
function cMapPath(filename: string): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../node_modules/pdfjs-dist/cmaps", filename);
}

/** pdf.js が要求した対応表をファイルから渡す。 */
class CMapFiles {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    if (kind !== "cMapUrl") throw new Error(`PDF の文字対応表以外は用意していません: ${kind}`);
    return new Uint8Array(await readFile(cMapPath(filename)));
  }
}

/** 対応表が無い環境では日本語が黙って消えるので、読み始める前に止める。 */
export async function assertCMapsReadable(): Promise<void> {
  try {
    await access(cMapPath("Adobe-Japan1-UCS2.bcmap"));
  } catch (e) {
    throw new Error("PDF の文字対応表 (pdfjs-dist/cmaps) が読めません。pnpm install をやり直してください", { cause: e });
  }
}

export interface ExtractOptions {
  /** タイムアウト超過は null を返す (再試行は呼び出し側責務) */
  timeoutMs?: number;
}

/**
 * @returns 抽出テキスト (空白除去後で 1 文字以上) または null
 */
export async function extractPdfText(
  bytes: Uint8Array,
  opts: ExtractOptions = {}
): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // PDF ヘッダ事前チェック (`%PDF-`): 非 PDF を抽出器に渡さない
  if (
    bytes.length < 5 ||
    bytes[0] !== 0x25 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x44 ||
    bytes[3] !== 0x46 ||
    bytes[4] !== 0x2d
  ) {
    return null;
  }

  await assertCMapsReadable();

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });

  const parseStarted = performance.now();
  try {
    const result = await Promise.race([extract(bytes), timeout]);
    return result;
  } catch (e) {
    console.warn(`[pdf-sentiment extract] 抽出失敗: ${(e as Error).message}`);
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
    recordIrPdfPdfParse(performance.now() - parseStarted);
  }
}

async function extract(bytes: Uint8Array): Promise<string | null> {
  const doc = await getDocumentProxy(bytes.slice(), {
    cMapUrl: "cmaps/", cMapPacked: true, useWorkerFetch: false, BinaryDataFactory: CMapFiles,
  });
  const { text } = await extractText(doc, { mergePages: true });
  const merged = Array.isArray(text) ? text.join("\n") : text;
  const trimmed = (merged ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}
