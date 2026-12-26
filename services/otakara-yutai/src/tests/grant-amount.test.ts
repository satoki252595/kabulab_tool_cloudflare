/**
 * 「1回の付与で受け取る額」への整形 (`grant-amount.ts`) と、額の候補の選び方のテスト。
 * 掲載文はすべて架空。表の書き方の型 (単価・枚数・総額の並び) だけを実際の掲載に合わせている。
 */
import { describe, expect, it } from "vitest";
import { headedDescription } from "../../data-scripts/estimated-value-guard.js";
import { canonicalGrantText, joinSplitDelivery, normalizeNumeric } from "../../data-scripts/grant-amount.js";
import { evaluateCompanyValue } from "../../data-scripts/public-facts.js";

const amount = (description: string, minShares = 100, recordMonths: readonly number[] = [3]) =>
  evaluateCompanyValue(description, { minShares: recordMonths.map(() => minShares), recordMonths });

describe("canonicalGrantText", () => {
  it("全角の数字と桁区切りだけを半角にし、文字数を変えない", () => {
    expect(normalizeNumeric("２，５００円×１０枚")).toBe("2,500円×10枚");
  });

  it.each([
    ["総額と内訳", "3,000円相当（500円券×6枚）", "3,000円相当"],
    ["総額と2種類の内訳", "6,400円相当(600円相当×4枚、1,000円相当×4枚)", "6,400円相当"],
    ["内訳と総額", "2,000円券×2枚（4,000円相当）", "4,000円相当"],
    ["内訳の足し算と総額", "1,000円券10枚+10,000円券2枚/30,000円相当", "30,000円相当"],
    ["単価と枚数の後に総額", "1,000円相当 / 2枚（2,000円相当）", "2,000円相当"],
    ["総額が無い掛け算", "500円×2枚", "1,000円相当"],
    ["全角", "５００円券４枚", "2,000円相当"],
  ])("%s を総額1つにまとめる", (_name, text, expected) => {
    expect(canonicalGrantText(text)).toBe(expected);
  });

  it.each([
    ["総額と内訳が合わない", "3,000円相当（500円券×5枚）", "3,000円相当（2,500円相当）"],
    ["割引券は額面にしない", "1,000円割引券 3枚", "1,000円割引券 3枚"],
    ["1枚あたりの説明は枚数に掛けない", "1枚につき500円×2枚まで", "1枚につき500円×2枚まで"],
    ["小数は掛けない", "1.5千円×2枚", "1.5千円×2枚"],
  ])("%s ときは額を作らない", (_name, text, expected) => {
    expect(canonicalGrantText(text)).toBe(expected);
  });

  it("別の行に書かれた単価を、枚数だけの行に掛ける", () => {
    expect(canonicalGrantText("株主優待券 20枚\n※1枚当たり500円相当").split("\n")[0]).toBe("株主優待券 10,000円相当");
    expect(canonicalGrantText("上期 2枚 / 下期 3枚\n※1枚:1,000円券").split("\n")[0]).toBe("上期 2,000円相当 / 下期 3,000円相当");
  });

  it("別の行の単価が総額と合わない・2種類ある・枚数の行が1区分に2つあるときは、どれも変えない", () => {
    for (const text of [
      "3枚（2,000円相当）\n※1枚当たり500円相当",
      "2枚\n※1枚当たり500円相当\n※1枚当たり1,000円相当",
      "2枚\n3枚\n※1枚当たり500円相当",
    ]) expect(canonicalGrantText(text)).toBe(text);
  });

  it("決まった額の品から2つ以上を選ぶ優待は、品の額と選べる数を掛ける", () => {
    expect(canonicalGrantText("2,000円相当の架空の名産品の中から3商品を選択")).toBe("6,000円相当の架空の名産品の中から選択");
    expect(canonicalGrantText("２，０００円相当の名産品から２点お選びいただく")).toBe("4,000円相当の名産品からお選びいただく");
    expect(amount("【種別：\"名産品\"】\n2,000円相当の架空の名産品の中から3商品を選択\n■贈呈時期\n毎年6月").value).toBe(6000);
    for (const text of [
      "2,000円相当の架空の名産品の中から1商品を選択", // 1つなら品の額そのまま
      "2,000円相当の名産品から2点を選択（合計4,000円相当）", // 合計が書かれている
      "2,000円相当の名産品から2点を選択\n※送料500円", // ほかの額がある
      "2,000円相当の名産品から2点を贈呈", // 選ぶ話ではない
      "2,000円引きの名産品から2点を選択",
    ]) expect(canonicalGrantText(text), text).toBe(text);
  });

  it("保有年数の区分ごとに1つずつ枚数があれば、区分ごとの額にする", () => {
    expect(canonicalGrantText("【1年未満保有】\n1枚\n【1年以上保有】\n2枚\n※1枚当たり1,000円相当").split("\n").slice(0, 4))
      .toEqual(["【1年未満保有】", "1,000円相当", "【1年以上保有】", "2,000円相当"]);
  });
});

describe("evaluateCompanyValue (額の候補から1つを決める)", () => {
  it.each([
    ["額面そのまま", "架空ギフト 1,000円相当", 1000],
    ["単価×枚数", "お食事券 500円×4枚", 2000],
    ["別の行の単価×枚数", "株主優待券 20枚\n※1枚当たり500円相当", 10000],
    ["総額と内訳", "お買物券 3,000円分（500円券×6枚）", 3000],
    ["見出しの券×本文の枚数", headedDescription("500円割引券", "4枚"), 2000],
    ["ポイント×明示の換算率", "1,500ポイント（1ポイント1円相当）", 1500],
    ["1回の権利を分けて届ける優待の合計", "2,000円相当を年4回（年8,000円相当）\n■発送時期：5月～翌年2月", 8000],
    ["2つの品と、書かれた合計", "架空コイン（AAA）2,500 円相当と 架空メダル（BBB）2,500 円相当 合計 5,000 円相当", 5000],
    ["額の違う2つの品と、書かれた合計", "架空コイン 2,000円相当＋架空メダル 3,000円相当（合計5,000円相当）", 5000],
    ["2つの品と、合わない合計", "架空コイン 2,500円相当と架空メダル 2,500円相当 合計 6,000円相当", null],
    ["時期ごとに同じ額", "3月末 1,000円相当と9月末 1,000円相当", 1000],
    ["通常の額と、初回登録の特典", "架空ギフト 1,000円相当\n※初回登録の方に500円相当のポイントを進呈", null],
    ["株数が減ったときの注意は、額を消さない", "架空ギフト 1,000円分\n※300株未満になった場合は、会員資格を失います", 1000],
  ])("%s を読む", (_name, description, expected) => {
    expect(amount(description).value).toBe(expected);
  });

  it.each([
    ["1枚の額か全体の額か決まらない (額の後に枚数)", "施設利用券 1,000円相当/3枚", "unlinked_quantity"],
    ["1枚の額か全体の額か決まらない (括弧の額の後に枚数)", "施設利用券(1,000円相当)3枚", "unlinked_quantity"],
    ["長く持つ株主だけの額", "【1年未満保有】\n優待カード\n【1年以上保有】\n2,000円相当", "longer_holding_only"],
    ["実施しない", "架空ギフト 1,000円相当\n※2026年は実施いたしません。", "not_offered"],
    ["最初の権利がまだ先", "架空ギフト 1,000円相当\n※2028年3月末に初回権利発生", "future_first_grant"],
    ["申込みをした人だけ", "10,000円相当\n※期間中にお申込みいただいた株主様が対象", "purchase_condition"],
    ["初めて登録したときだけの額", "会員サービスの利用\n※初回登録ポイントとして、500円相当のポイントを進呈。", "purchase_condition"],
    ["株数が増えた回だけの額", "架空ギフト 1,000円分\n前の期末は300株未満の株主が、今回300株以上になった場合に贈呈", "ambiguous_condition_tiers"],
    ["別々の品が同じ額", "・お米 2,500円相当\n・お茶 2,500円相当", "multi_face_components"],
    ["別々の品が同じ額 (1つの文)", "架空コイン 2,500円相当と架空メダル 2,500円相当", "multi_face_components"],
    ["別々の品が同じ額 (品の名前が後ろ)", "2,500円分のお米＋2,500円分のお茶", "multi_face_components"],
    ["上限としての額", "お食事券 1,000円分\n年間最大2,500円相当", "multi_face_components"],
    ["年間の合計だけ", "年間 4枚/2,000円相当", "annual"],
  ])("%s ときは額を入れず、理由を残す", (_name, description, reason) => {
    const result = amount(description);
    expect(result.value).toBeNull();
    expect(result.reason.split(",")).toContain(reason);
  });

  it("権利月と同じ回数だけ届く優待は、1回分の額を1回の額とする", () => {
    expect(amount("2,000円相当を年2回（年4,000円相当）", 100, [3, 9]).value).toBe(2000);
    expect(joinSplitDelivery("2,000円相当を年4回（年6,000円相当）", [3])).toBe("2,000円相当を年4回（年6,000円相当）");
  });

  it("「100株ごとに1枚」の額は、100株の行だけで読む", () => {
    const text = "100株ごとに1枚(100円券)";
    expect(amount(text, 100).value).toBe(100);
    expect(amount(text, 1000)).toMatchObject({ value: null, reason: "per_share_step" });
  });

  it("保有年数の区分があっても、最短の区分と同じ額だけなら読む", () => {
    expect(amount("【1年未満保有】\n1,000円相当\n【1年以上保有】\n1,000円相当＋カレンダー").value).toBe(1000);
  });
});
