/**
 * 題名に「優待」が無い開示から、優待の変更を知らせるものを選ぶ規則。会社と文はすべて架空。
 */
import { describe, expect, it } from "vitest";
import { benefitPassages, isReferenceTitle, reportsBenefitChange } from "../../data-scripts/disclosure-body.js";

describe("本文で優待の変更を知らせているか", () => {
  it.each([
    ["配当のお知らせの一節で知らせる見直し", "３．株主優待制度の運用見直しについて 2027 年８月末日の株主様への進呈をもちまして、現行の制度を終了いたします。"],
    ["別の名前で始める制度", "「架空株主プレミアム」を開始します。本制度は既存の株主優待制度 に加えて導入するものです。"],
    ["分割の後も株数を変えない", "今回の株式分割に伴う株主優待制度の基準となる株数の変更はございません。"],
    ["言葉の途中に空白がある", "株 主 優 待 制 度 を 廃 止 い た し ま す。"],
    ["経営統合までの扱い", "2027年２月28日までの日を基準日とする株主優待を実施する予定です。"],
  ])("%s", (_label, text) => expect(reportsBenefitChange(text)).toBe(true));

  it.each([
    ["ほかの開示を題名で指すだけ", "2026 年 10 月 26 日公表の「株主優待制度の変更（拡充）に関するお知らせ」をご参照ください。"],
    ["引当金や費用の話", "株主優待引当金の変更により営業外費用が増えました。株主優待制度に係る費用の計上時期変更の影響を含みます。"],
    ["別の文の変更", "株主の皆様には優待券をお送りしています。業績予想を変更します。"],
    ["優待に触れていない", "期末配当を変更します。"],
  ])("選ばない: %s", (_label, text) => expect(reportsBenefitChange(text)).toBe(false));

  it("費用の話が混ざっていても、変更を知らせる文があれば選ぶ", () => {
    expect(reportsBenefitChange("株主優待制度に係る費用の計上時期を変更しました。あわせて株主優待制度を拡充します。")).toBe(true);
  });
});

describe("まとめ直した資料の題名", () => {
  it.each(["2027年３月期 決算短信〔日本基準〕（連結）", "2027年３月期 第２四半期決算説明資料", "決算の概要", "決算説明会の書き起こし", "決算に関する質疑応答集", "第３四半期 決算 ＦＡＱ",
    "Ｑ＆Ａ（質問への回答）", "第１回社債型種類株式に関するQ&amp;A", "月次売上のお知らせ", "資本コストや株価を意識した経営の実現に向けた対応"])("除く: %s", (title) => expect(isReferenceTitle(title)).toBe(true));
  it.each(["剰余金の配当に関するお知らせ", "株式分割および定款の一部変更に関するお知らせ", "「架空株主プレミアム」の導入に関するお知らせ", "公開買付けの開始に関するお知らせ", "連結業績予想の修正に関するお知らせ"])(
    "読む: %s", (title) => expect(isReferenceTitle(title)).toBe(false));
});

describe("読み手に渡す文", () => {
  it("短い開示は全文のまま渡す", () => {
    const text = `${"あ".repeat(3_000)}株主優待を廃止します。${"い".repeat(3_000)}`;
    expect(benefitPassages(text)).toBe(text);
  });

  it("長い開示は、優待に触れている箇所を前後の文ごと抜き出し、間を飛ばしたことを示す", () => {
    const text = `${"あ".repeat(20_000)}一つ目の優待${"い".repeat(500)}二つ目の優待${"う".repeat(20_000)}三つ目の優待`;
    const passages = benefitPassages(text), [first, second, ...rest] = passages.split("\n\n（中略）\n\n");
    expect(rest).toEqual([]);
    expect(first).toMatch(/^あ+一つ目の優待い{500}二つ目の優待う+$/);
    expect(second).toMatch(/^う+三つ目の優待$/);
    expect(passages.length).toBeLessThan(5_000);
    // 抜き出した文は本文のままなので、引用の照合に使える。
    expect([first, second].every((p) => text.includes(p))).toBe(true);
  });
});
