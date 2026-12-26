/**
 * 反映後の点検 (`verify-published.ts`) の検証。
 *
 * 固定したい契約:
 *   1. 保存した説明文が銘柄ページに1つでも無ければ、行の番号つきで知らせる。
 *   2. 開けないページ・エラーを返す内部API・読めない通信を、「違いなし」にしない。
 *   3. 内部API を確かめなかったときは、確かめたことにしない。
 *
 * 会社と優待はすべて架空。1300 未満のコードは JPX に割り当てが無い。
 */
import { describe, expect, it } from "vitest";
import { findProblems, parseOptions, type PublishedStock } from "../../data-scripts/verify-published.js";
import { summaryHtml } from "../../app.js";

const rows = [{ id: 1, shortSummary: "架空ギフト 1,000円相当" }, { id: 2, shortSummary: "架空の「A&B」<梅>セット\n1年以上保有は2個" }, { id: 3, shortSummary: null }];
const html = (texts: readonly string[]) => `<html><body>${texts.map((t) => `<div class="product-desc">${summaryHtml(t)}</div>`).join("")}</body></html>`;
const good: PublishedStock = { code: "1298", rows, page: { status: 200, body: html(rows.flatMap((r) => r.shortSummary ?? [])) }, api: { status: 200, body: JSON.stringify({ data: [{}, {}, {}] }) } };

describe("findProblems", () => {
  it("保存した行どおりなら、違いは無い (山括弧・引用符・改行のある説明文と、説明文の無い行を含む)", () => {
    expect(findProblems(good)).toEqual([]);
  });

  it("銘柄ページに無い説明文を、行の番号つきで知らせる", () => {
    expect(findProblems({ ...good, page: { status: 200, body: html(["架空ギフト 1,000円相当"]) } })).toEqual(["1298 銘柄ページに説明文がありません (行 2)"]);
  });

  it("銘柄ページが開けなければ、説明文は比べずに HTTP の番号を知らせる", () => {
    expect(findProblems({ ...good, page: { status: 404, body: "" } })).toEqual(["1298 銘柄ページが HTTP 404"]);
  });

  it("内部API のエラーを知らせる", () => {
    expect(findProblems({ ...good, api: { status: 500, body: "" } })).toEqual(["1298 内部APIが HTTP 500"]);
  });

  it("内部API の件数と、応答の形の違いを知らせる", () => {
    expect(findProblems({ ...good, api: { status: 200, body: JSON.stringify({ data: [{}] }) } })).toEqual(["1298 内部API の優待が 1行 (保存は 3行)"]);
    expect(findProblems({ ...good, api: { status: 200, body: JSON.stringify({ rows: [] }) } })).toEqual(["1298 内部API の応答の形が違います"]);
    expect(findProblems({ ...good, api: { status: 200, body: "<html>" } })).toEqual(["1298 内部API の応答の形が違います"]);
  });

  it("通信の失敗も違いとして数える", () => {
    const failed = { status: null, body: "timeout" };
    expect(findProblems({ ...good, page: failed, api: failed })).toEqual(["1298 銘柄ページを読めません: timeout", "1298 内部APIを読めません: timeout"]);
  });

  it("内部API を確かめないときは、画面だけを比べる", () => {
    expect(findProblems({ ...good, api: null })).toEqual([]);
  });
});

describe("parseOptions", () => {
  it("URL の末尾の斜線を除き、会社の指定を分ける", () => {
    expect(parseOptions(["--site", "https://example.com/otakara-yutai/", "--codes", "1298,1299"]))
      .toEqual({ site: "https://example.com/otakara-yutai", codes: ["1298", "1299"], api: null });
    expect(parseOptions(["--site", "https://example.com", "--api", "https://api.example.com/v1/yutai", "--api-key-file", "/tmp/key"]).api)
      .toEqual({ url: "https://api.example.com/v1/yutai", keyFile: "/tmp/key" });
  });

  it("公開URL が無いとき、内部API の URL と鍵が片方だけのときは止まる", () => {
    expect(() => parseOptions([])).toThrow("使い方");
    expect(() => parseOptions(["--site", "https://example.com", "--api", "https://api.example.com"])).toThrow("使い方");
    expect(() => parseOptions(["--site", "https://example.com", "--api-key-file", "/tmp/key"])).toThrow("使い方");
  });
});
