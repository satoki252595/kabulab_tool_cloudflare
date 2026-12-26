/** 見出しの品名と本文の量だけで説明文を作る。掲載文はすべて文法試験用の架空のもの。 */
import { describe, expect, it } from "vitest";
import { headedDescription } from "../../data-scripts/estimated-value-guard.js";
import { compileHeadedSummary, headingItem } from "../../data-scripts/headed-summary.js";
import { isSummaryNumbersGrounded, missingSummaryConditions } from "../../data-scripts/summary-contract.js";

const compile = (heading: string, ...lines: string[]) => compileHeadedSummary(headedDescription(heading, lines.join("\n")))?.text ?? null;
const shipping = ["■贈呈時期", "毎年6月下旬"];

describe("見出しの品名", () => {
  it("添え書きを括弧の中へ移し、本文への前置きは落とす", () => {
    expect(headingItem("QUOカード")).toBe("QUOカード");
    expect(headingItem("ＱＵＯカード※9月のみ")).toBe("QUOカード(9月のみ)");
    expect(headingItem("自社製品（菓子等）※長期保有者向け")).toBe("自社製品(菓子等・長期保有者向け)");
    expect(headingItem("優待券（※長期保有者向け）")).toBe("優待券(長期保有者向け)");
    expect(headingItem("商品券※（1）3月、（2）9月")).toBe("商品券・(1)3月、(2)9月");
    expect(headingItem("商品詰合せ※以下の優待を実施")).toBe("商品詰合せ");
    expect(headingItem("商品詰合せ（以下より選択）")).toBe("商品詰合せ");
    expect(headingItem("株主優待割割引券")).toBe("株主優待割引券");
  });
  it("括弧が合わない・本文の記号が混じる・品名が空の見出しは読まない", () => {
    for (const heading of ["QUOカード（", "QUOカード）", "■QUOカード", "QUO【カード】", "※9月のみ", "QUOカード※"]) expect(headingItem(heading)).toBeNull();
  });
});

describe("品名 + 量", () => {
  it("額・枚数・年間の額・月ごとの額を、数字も並びも変えずに書く", () => {
    expect(compile("QUOカード", "1,000円相当", ...shipping)).toBe("QUOカード 1,000円相当");
    expect(compile("QUOカード", "500円相当（年間 1,000円相当）", ...shipping)).toBe("QUOカード 500円相当(年間1,000円相当)");
    expect(compile("QUOカード", "500円相当", "（年間 1,000円相当）")).toBe("QUOカード 500円相当(年間1,000円相当)");
    expect(compile("優待食事券", "500円券 × 4枚", ...shipping)).toBe("優待食事券 500円券×4枚");
    expect(compile("お米", "5 kg", ...shipping)).toBe("お米 5 kg");
    expect(compile("カタログギフト", "3月末：2,000円相当", "9月末：1,000円相当")).toBe("カタログギフト 3月末:2,000円相当、9月末:1,000円相当");
    expect(compile("自社製品", "■3,000円相当", ...shipping)).toBe("自社製品 3,000円相当");
  });
  it("保有期間の段をすべて書き、段を選ばない", () => {
    expect(compile("QUOカード", "【1年未満保有】", "500円相当", "【1年以上保有】", "1,000円相当", "■継続保有期間について", "1年以上保有とは名簿に3回以上"))
      .toBe("QUOカード 1年未満保有は500円相当、1年以上保有は1,000円相当");
    expect(compile("QUOカード※長期保有者向け", "【保有期間6ヶ月以上】", "500円相当", "【保有期間3年以上】", "2,000円相当"))
      .toBe("QUOカード(長期保有者向け) 6か月以上保有は500円相当、3年以上保有は2,000円相当");
  });
  it("持ち始めてから何年目かの段は、続けて持つことが要ると分かるように書く", () => {
    expect(compile("カタログギフト", "【初年度付与】", "3,000円相当", "【2年目以降付与】", "5,000円相当", ...shipping))
      .toBe("カタログギフト 初年度は3,000円相当、2年目以降(継続保有)は5,000円相当");
    expect(compile("カタログギフト", "【初年度】", "3,000円相当", "【初年度】", "5,000円相当")).toBeNull();
    expect(compile("カタログギフト", "【1年目以降】", "3,000円相当")).toBeNull();
  });
  it("品を選ぶことが注記にだけあるときは、短く言い添える", () => {
    expect(compile("自社製品", "1,000円相当", "※商品に代えて寄付を選択することもできる", ...shipping)).toBe("自社製品 1,000円相当(寄付も選択可)");
    expect(compile("株主優待ポイント", "5,000ポイント", "※特設サイトでお好みの商品から選択", ...shipping)).toBe("株主優待ポイント 5,000ポイント(商品などを選んで交換)");
    expect(compile("デジタルギフト", "500円相当", "※好きなギフトを選べる", ...shipping)).toBe("デジタルギフト 500円相当(好きな商品を選べる)");
    expect(compile("カタログギフト", "2,000円相当（年間 4,000円相当）", "※カタログより1点選択", ...shipping)).toBe("カタログギフト 2,000円相当(年間4,000円相当)、商品を選択");
    expect(compile("デジタルギフト", "500円相当", "◇受け取ったポイント内でお好きな商品と交換できる", ...shipping)).toBe("デジタルギフト 500円相当(好きな商品を選べる)");
    expect(compile("カタログギフト", "2,000円相当", "◇体験型ギフトなどより、お好みの商品を1点", ...shipping)).toBe("カタログギフト 2,000円相当(商品を選択)");
    // 名簿の数え方の説明にある「または」は、品を選ぶことではない。
    expect(compile("自社製品", "【1年以上保有】", "1,000円相当", "■継続保有期間について", "1年以上：連続3回以上記載または記録")).toBe("自社製品 1年以上保有は1,000円相当");
  });
  it("枚数だけの優待には、注記にある1枚の中身を品名の後ろに添える", () => {
    const coupon = compileHeadedSummary(headedDescription("株主優待券", ["【3年未満保有】", "2枚（年間 4枚）", "【3年以上保有】", "3枚（年間 6枚）", "※1、1枚当たり 500円相当。", ...shipping].join("\n")));
    expect(coupon).toEqual({ text: "株主優待券(1枚当たり500円相当) 3年未満保有は2枚(年間4枚)、3年以上保有は3枚(年間6枚)",
      quantity: "500円相当 3年未満保有は2枚(年間4枚)、3年以上保有は3枚(年間6枚)" });
    expect(compile("優待割引券（電子チケット）", "2枚", "※15%割引")).toBe("優待割引券(電子チケット・15%割引) 2枚");
    // 中身が 2 通りあるときはどちらか決められない。額が本文にあるときは重ねて書かない。
    expect(compile("優待割引券", "2枚", "※10%割引", "※20%割引")).toBe("優待割引券 2枚");
    expect(compile("優待食事券", "2枚/2,000円相当", "※1枚当たり1,000円相当。")).toBe("優待食事券 2枚/2,000円相当");
  });
  it("品が株数で決まる優待は、その株数の本文に書かれた品だけを書く", () => {
    expect(compile("QUOカード、または自社製品", "QUOカード 1,000円相当", ...shipping)).toBe("QUOカード 1,000円相当");
    expect(compile("QUOカードまたは自社製品", "・自社製品", "3,000円相当", ...shipping)).toBe("自社製品 3,000円相当");
    // 品名は本文の書き方のまま使う。
    expect(compile("QUOカードまたは自社製品", "【1年以上保有】", "オリジナルQUOカード 1,000円相当", "【3年以上保有】", "オリジナルQUOカード 2,000円相当", ...shipping))
      .toBe("オリジナルQUOカード 1年以上保有は1,000円相当、3年以上保有は2,000円相当");
    // 量だけの行はどちらの品か決まらないので、見出しのまま「または」を残す。品名の書き方が行ごとに違えば作らない。
    expect(compile("QUOカードまたは自社製品", "1,000円相当", ...shipping)).toBe("QUOカードまたは自社製品 1,000円相当");
    expect(compile("QUOカードまたは自社製品", "【1年以上保有】", "QUOカード 1,000円相当", "【3年以上保有】", "限定QUOカード 2,000円相当", ...shipping)).toBeNull();
  });
  it("作った説明は、掲載文の数字と条件の契約を必ず満たす", () => {
    const description = headedDescription("自社製品、または寄付", ["【1年以上保有】", "1,000円相当（年間 2,000円相当）", ...shipping].join("\n"));
    const text = compileHeadedSummary(description)!.text;
    expect(text).toBe("自社製品、または寄付 1年以上保有は1,000円相当(年間2,000円相当)");
    expect(isSummaryNumbersGrounded(description, text, { minShares: [], recordMonths: [] })).toBe(true);
    expect(missingSummaryConditions(description, text)).toEqual([]);
  });
});

describe("読めない掲載文は作らない", () => {
  it.each([
    ["見出しが無い", "1,000円相当"],
    ["量が無い", headedDescription("カレンダー", "■贈呈時期\n12月")],
    ["概算", headedDescription("自社製品", "約1,000円相当")],
    ["量の前に別の行", headedDescription("自社製品", "人気の商品\n1,000円相当")],
    ["量の後に印の無い文", headedDescription("商品券", "1,000円相当\n併用できない")],
    ["同じ段に量が2つ", headedDescription("自社製品", "1,000円相当\n2,000円相当")],
    ["段の前に量", headedDescription("自社製品", "1,000円相当\n【1年以上保有】\n2,000円相当")],
    ["同じ段が2回", headedDescription("自社製品", "【1年以上保有】\n1,000円相当\n【1年以上保有】\n2,000円相当")],
    ["段で量が変わらない", headedDescription("自社製品", "【1年未満保有】\n1,000円相当\n【1年以上保有】\n1,000円相当")],
    ["段に量が無い", headedDescription("自社製品", "【1年未満保有】\n【1年以上保有】\n1,000円相当")],
    ["注記に別の量", headedDescription("自社製品", "1,000円相当\n※長期の株主には次も贈呈\n2,000円相当")],
    ["注記に別途の量", headedDescription("自社製品", "1,000円相当\n※別途500円分を贈呈")],
    ["注記の選択が、何を選ぶのか決まらない", headedDescription("自社製品", "1,000円相当\n※店頭または通販で利用")],
    ["ポイントの寄付先だけ", headedDescription("株主優待ポイント", "1,000ポイント\n※寄付先を選べる")],
    ["注記に抽選", headedDescription("観戦チケット", "2枚\n※応募者多数の場合は抽選")],
    ["注記に保有期間", headedDescription("自社製品", "1,000円相当\n※1年以上の継続保有が必要")],
    ["注記に口座の条件", headedDescription("ポイント付与", "100ポイント\n※自社の口座をお持ちの株主")],
    ["注記にその他の条件", headedDescription("自社製品", "1,000円相当\n※その他の利用条件あり")],
    ["桁の大きすぎる額", headedDescription("自社製品", "9,007,199,254,740,992円相当")],
    ["説明文に書けない見出し", headedDescription("■自社製品", "1,000円相当")],
    ["丁寧な文の見出し", headedDescription("商品を贈呈いたします", "1,000円相当")],
  ])("%s", (_, description) => { expect(compileHeadedSummary(description)).toBeNull(); });
});
