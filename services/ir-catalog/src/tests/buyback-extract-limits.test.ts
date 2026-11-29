import { describe, expect, it } from "vitest";
import { extractBuybackLimits } from "../services/buyback/extract-limits.js";

// 本文断片は実 PDF (2026-11-27 開示) の抽出テキストの形を模したもの。
const RESOLUTION_TEXT =
  "２． 取得に係る事項の内容 （１） 取得対象株式の種類 普通株式 " +
  "（２） 取 得 し 得 る 株 式 の 総 数 300,000株（上限） " +
  "（発行済株式総数（自己株式を除く）に対する割合 0.76％） " +
  "（３） 株 式 の 取 得 価 額 の 総 額 2,000,000,000円（上限） " +
  "（４） 取 得 期 間 2026年11月30日～2027年１月29日 " +
  "（５） 取 得 方 法 東京証券取引所における市場買付け";

const TOSTNET_TEXT =
  "３．取得の内容 （１）取得する株式の種類 当社普通株式 " +
  "（２）取得する株式の総数 200,000 株（上限） " +
  "（３）株式の取得価格の総額 140,000,000 円（上限） " +
  "（４）取得結果の公表 2026 年 11 月 30 日午前８時 45 分の取引終了後に取得結果を公表します";

describe("extractBuybackLimits", () => {
  it("決議開示の定型表から株数・金額・期間を取る", () => {
    expect(extractBuybackLimits(RESOLUTION_TEXT)).toEqual({
      status: "ok",
      maxShares: 300_000,
      maxAmountYen: 2_000_000_000,
      periodFrom: "2026-11-30",
      periodTo: "2027-01-29",
    });
  });

  it("ToSTNeT は期間が無いので partial (期間を捏造しない)", () => {
    expect(extractBuybackLimits(TOSTNET_TEXT)).toEqual({
      status: "partial",
      maxShares: 200_000,
      maxAmountYen: 140_000_000,
      periodFrom: null,
      periodTo: null,
    });
  });

  it("億・万の単位表記を円へ換算する", () => {
    const r = extractBuybackLimits(
      "取得する株式の総数 150万株（上限） 株式の取得価額の総額 20億円（上限） 取得期間 2026年12月1日から2027年2月28日まで"
    );
    expect(r).toEqual({
      status: "ok",
      maxShares: 1_500_000,
      maxAmountYen: 2_000_000_000,
      periodFrom: "2026-12-01",
      periodTo: "2027-02-28",
    });
  });

  it("同じ上限の再掲 (状況開示の参考表) は1値として採用する", () => {
    const r = extractBuybackLimits(
      RESOLUTION_TEXT + " (ご参考) " + RESOLUTION_TEXT
    );
    expect(r.status).toBe("ok");
    expect(r.maxShares).toBe(300_000);
  });

  it("異なる上限が複数あればその項目は null (どちらか推測しない)", () => {
    const r = extractBuybackLimits(
      "取得する株式の総数 100,000株（上限） 取得する株式の総数 200,000株（上限） " +
        "株式の取得価額の総額 1,000,000,000円（上限）"
    );
    expect(r.maxShares).toBeNull();
    expect(r.maxAmountYen).toBe(1_000_000_000);
    expect(r.status).toBe("partial");
  });

  it("上限表記の無い本文は not_found", () => {
    expect(
      extractBuybackLimits("自己株式の取得状況についてお知らせいたします。")
    ).toEqual({
      status: "not_found",
      maxShares: null,
      maxAmountYen: null,
      periodFrom: null,
      periodTo: null,
    });
  });

  it("存在しない日付・逆転した期間は採用しない", () => {
    const r = extractBuybackLimits(
      "取得期間 2026年2月30日～2026年3月1日 取得する株式の総数 10,000株（上限）"
    );
    expect(r.periodFrom).toBeNull();
    expect(r.periodTo).toBeNull();
    expect(r.maxShares).toBe(10_000);
  });

  it("実績表の表現 (取得した株式の総数・素の取得価額の総額) は上限として拾わない", () => {
    const r = extractBuybackLimits(
      "取得した株式の総数 55,000株 取得価額の総額 66,000,000円"
    );
    expect(r.maxShares).toBeNull();
    expect(r.maxAmountYen).toBeNull();
    expect(r.status).toBe("not_found");
  });

  it("「株式の」を伴わない取得価額の総額は (上限) 併記時のみ拾う", () => {
    const r = extractBuybackLimits("取得価額の総額 66,000,000円（上限）");
    expect(r.maxAmountYen).toBe(66_000_000);
  });

  it("実績欄の「株式の取得価額の総額」(上限なし) は上限として拾わない", () => {
    // 2026-11-29 実測: 結果・終了開示は実績欄でもこの表記を使う。
    // (上限) のある決議再掲が同居すればそちらだけが残る。
    const onlyActual = extractBuybackLimits(
      "１．取得の内容 株式の取得価額の総額 161,500,000円 取得日 2026年11月27日"
    );
    expect(onlyActual.maxAmountYen).toBeNull();
    const withResolution = extractBuybackLimits(
      "１．取得の内容 株式の取得価額の総額 100,000,000円 " +
        "２．決議内容 株式の取得価額の総額 161,500,000円（上限）"
    );
    expect(withResolution.maxAmountYen).toBe(161_500_000);
  });
});
