import { describe, expect, it } from "vitest";
import {
  classifyBuybackTitle,
  isBuybackAcquisitionTitle,
} from "../services/buyback/kind.js";

// タイトルは 2026-11-29 時点の本番 ir_disclosures 実タイトルから採った。
describe("isBuybackAcquisitionTitle — アーカイブ対象の選定", () => {
  it("取得ライフサイクルの定型タイトルを対象にする", () => {
    for (const title of [
      "自己株式取得に係る事項の決定に関するお知らせ",
      "自己株式の取得状況に関するお知らせ",
      "自己株式の取得状況及び取得終了に関するお知らせ",
      "自己株式立会外買付取引（ToSTNeT-3）による自己株式の買付けに関するお知らせ",
      "自己株式立会外買付取引（ＴｏＳＴＮｅＴ－３）による自己株式の取得結果及び取得終了に関するお知らせ",
      "自己株式の取得及び自己株式の公開買付けに関するお知らせ",
      "剰余金の配当及び自己株式取得にかかる事項の決定並びに監査等委員でない取締役に対するストック・オプションとしての報酬等の額及び内容に関するお知らせ",
    ]) {
      expect(isBuybackAcquisitionTitle(title), title).toBe(true);
    }
  });

  it("取得決議と消却の同居は対象に残す", () => {
    expect(
      isBuybackAcquisitionTitle(
        "自己株式取得に係る事項の決定及び自己株式の消却に関するお知らせ"
      )
    ).toBe(true);
  });

  it("処分・消却単体は買い戻しではない", () => {
    for (const title of [
      "譲渡制限付株式報酬としての自己株式の処分に関するお知らせ",
      "譲渡制限付株式報酬としての自己株式の処分の払込完了に関するお知らせ",
      "自己株式の消却に関するお知らせ",
      "自己株式の消却完了に関するお知らせ",
      "第三者割当による自己株式処分に関するお知らせ",
      "従業員向け株式給付制度の導入及び株式給付信託（J-ESOP）に係る信託拠出に伴う自己株式の処分に関するお知らせ",
    ]) {
      expect(isBuybackAcquisitionTitle(title), title).toBe(false);
    }
  });

  it("他社・子会社の公開買付けへの応募 (売り手側) は対象外", () => {
    expect(
      isBuybackAcquisitionTitle(
        "artience株式会社による自己株式の公開買付けへの応募及び本件応募に伴う利益計上に関するお知らせ"
      )
    ).toBe(false);
    expect(
      isBuybackAcquisitionTitle(
        "当社子会社による自己株式の公開買付け及び当社による応募に関するお知らせ"
      )
    ).toBe(false);
  });

  it("自己株式を含まない開示は対象外", () => {
    expect(isBuybackAcquisitionTitle("2026年3月期 第2四半期決算短信")).toBe(false);
    expect(classifyBuybackTitle("配当予想の修正（増配）に関するお知らせ")).toBeNull();
  });
});

describe("classifyBuybackTitle — 種別", () => {
  it("決議・状況・結果・終了を区別する", () => {
    expect(classifyBuybackTitle("自己株式取得に係る事項の決定に関するお知らせ"))
      .toEqual({ kind: "resolution", isCorrection: false });
    expect(classifyBuybackTitle("自己株式の取得状況に関するお知らせ"))
      .toEqual({ kind: "status", isCorrection: false });
    expect(classifyBuybackTitle("自己株式の取得状況（途中経過）に関するお知らせ"))
      .toEqual({ kind: "status", isCorrection: false });
    expect(
      classifyBuybackTitle(
        "自己株式立会外買付取引（ToSTNeT-3）による自己株式の取得結果に関するお知らせ"
      )
    ).toEqual({ kind: "result", isCorrection: false });
    expect(classifyBuybackTitle("自己株式の取得状況及び取得終了に関するお知らせ"))
      .toEqual({ kind: "completion", isCorrection: false });
    expect(classifyBuybackTitle("自己株式の取得結果及び取得終了に関するお知らせ"))
      .toEqual({ kind: "completion", isCorrection: false });
  });

  it("ToSTNeT 買付けの告知は決議として扱う", () => {
    expect(
      classifyBuybackTitle(
        "自己株式の取得及び自己株式立会外買付取引（ToSTNeT-3）による自己株式の買付けに関するお知らせ"
      )
    ).toEqual({ kind: "resolution", isCorrection: false });
  });

  it("変更・中止は決議語が同居しても change_cancel を優先する", () => {
    expect(
      classifyBuybackTitle(
        "「自己株式取得に係る事項の決定及び自己株式の消却に関するお知らせ」の一部変更に関するお知らせ"
      )
    ).toEqual({ kind: "change_cancel", isCorrection: false });
    expect(
      classifyBuybackTitle(
        "コミットメント型自己株式取得（FCSR）による自己株式取得のための第三者割当による第１回新株予約権の発行中止に関するお知らせ"
      )
    ).toEqual({ kind: "change_cancel", isCorrection: false });
  });

  it("訂正開示は対象内容の種別 + isCorrection で表す", () => {
    expect(
      classifyBuybackTitle(
        "(訂正)「自己株式立会外買付取引（ToSTNeT-3）による自己株式の取得結果及び取得終了に関するお知らせ」の訂正について"
      )
    ).toEqual({ kind: "completion", isCorrection: true });
  });

  it("および/ならびに表記・括弧挟みの決議告知も resolution にする (実タイトル)", () => {
    expect(
      classifyBuybackTitle(
        "自己株式の取得および自己株式立会外買付取引（ToSTNeT-3）による自己株式の買付けならびに自己株式の消却に関するお知らせ"
      )
    ).toEqual({ kind: "resolution", isCorrection: false });
    expect(classifyBuybackTitle("自己株式の取得（代物弁済）に関するお知らせ"))
      .toEqual({ kind: "resolution", isCorrection: false });
    expect(classifyBuybackTitle("自己株式の取得枠設定に関するお知らせ"))
      .toEqual({ kind: "resolution", isCorrection: false });
    expect(classifyBuybackTitle("自己株式の公開買付け開始に関するお知らせ"))
      .toEqual({ kind: "resolution", isCorrection: false });
  });

  it("取得枠拡大は既存決議の変更として扱う", () => {
    expect(classifyBuybackTitle("自己株式の取得枠拡大に関するお知らせ"))
      .toEqual({ kind: "change_cancel", isCorrection: false });
  });

  it("どれにも当てはまらなければ other (推測で決議にしない)", () => {
    expect(
      classifyBuybackTitle(
        "ファシリティ型自己株式取得（Accelerated Share Repurchase）における事後調整のお知らせ"
      )
    ).toEqual({ kind: "other", isCorrection: false });
  });
});
