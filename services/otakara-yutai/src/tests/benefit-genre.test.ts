/**
 * 優待 1 行の分野を決める規則 (`benefit-genre.ts`) の検証。
 *
 * 規則は、優待 2,180 種類を読み手が読んで選んだ分野と突き合わせて作った (元の決め方は約半分しか
 * 合わなかった。docs/002-otakara-yutai.md「ジャンルの決め方」)。掲載文は載せられないので、ここでは
 * 同じ形の架空の文で、間違えやすい組み合わせだけを固定する。
 * 1300 未満のコードは JPX に割り当てが無い。会社ごとの表の確認だけは、表にある実在のコードを使う。
 */
import { describe, expect, it } from "vitest";
import { benefitGenre, disclosureGenre } from "../../data-scripts/benefit-genre.js";
import { headedDescription } from "../../data-scripts/estimated-value-guard.js";
import { YUTAI_GENRES } from "../../data-scripts/genres.js";

type Over = { code?: string; body?: string; summary?: string | null; industry?: string | null };
const genreOf = (heading: string, over: Over = {}) => {
  const { code = "1299", body = "架空の本文", summary = "架空の説明", industry = null } = over;
  return benefitGenre({ code, description: headedDescription(heading, body), summary, industry }).slug;
};

describe("見出しの品名", () => {
  it.each([
    ["QUOカードPay", "quo-card"], ["おこめ券", "rice"], ["新潟県産コシヒカリ", "rice"], ["お食事券", "dining"], ["ジェフグルメカード", "dining"],
    ["デジタルギフト", "gift-card"], ["図書カード", "gift-card"], ["プレミアム優待倶楽部ポイント", "point"], ["カタログギフト", "catalog"], ["地元の特産品", "catalog"],
    ["株主優待乗車証", "travel"], ["宿泊優待券", "travel"], ["映画招待券", "leisure"], ["スキー場リフト券", "leisure"], ["化粧品", "beauty"], ["紳士服", "beauty"],
    ["オリジナルカレンダー", "living"], ["タオル", "living"], ["ビットコイン", "financial"], ["定期預金の金利優遇", "financial"], ["人間ドック割引", "medical"],
    ["ジャンボ宝くじ", "other"], ["自社商品の優待販売", "voucher"], ["お米割引券", "voucher"], ["レトルトカレー", "food"], ["社会貢献活動への寄付", "social"],
  ])("%s は %s", (heading, slug) => expect(genreOf(heading)).toBe(slug));

  it.each([
    ["ウイスキー", "food"], ["ドローン体験", "leisure"], ["ドライブインお食事券", "dining"], ["入浴剤", "living"], ["バスタオル", "living"], ["証券取引所見学会", "leisure"],
    ["ハムスターのぬいぐるみ", "living"], ["パンフレット", "other"], ["エンジンオイル", "other"],
  ])("別の語に含まれるだけの語では決めない: %s は %s", (heading, slug) => expect(genreOf(heading)).toBe(slug));

  it("括弧の中は品名に数えない", () => {
    expect(genreOf("自社商品割引販売(食品(サプリメント)、化粧品)")).toBe("voucher");
    expect(genreOf("カタログギフト(お米、映画券など)")).toBe("catalog");
  });
  it("品名だけで決まらなければ、括弧の中の使い道を読む", () => {
    expect(genreOf("株主優待券(直営レストラン)")).toBe("dining");
  });
});

describe("株数や月で変わる品", () => {
  const heading = "QUOカード、自社製品、株主優待券";
  it("品名が並ぶときは、その行の説明文に先に出てくるもの", () => {
    expect(genreOf(heading, { summary: "QUOカード1,000円分" })).toBe("quo-card");
    expect(genreOf(heading, { summary: "自社製品3,000円相当", industry: "食料品" })).toBe("food");
    expect(genreOf(heading, { summary: "株主優待券2枚" })).toBe("voucher");
  });
  it("カタログに載った自社製品を割引で買えるものは、買い物の割引", () => {
    expect(genreOf("自社製品カタログ、自社製品割引", { summary: "カタログの自社製品を20%割引で購入" })).toBe("voucher");
  });
});

describe("品名が中身を表さないとき", () => {
  it("券は、説明文にある使い道。買い物が先に出てくれば買い物の券", () => {
    expect(genreOf("株主優待券", { summary: "全国の飲食店で使える優待券2,000円分" })).toBe("dining");
    expect(genreOf("株主優待券", { summary: "運営するホテルの割引券2枚" })).toBe("travel");
    expect(genreOf("株主優待券", { summary: "店舗での買い物が10%引、ホテルは5%引" })).toBe("voucher");
    expect(genreOf("株主優待券", { summary: "紳士服店で使える20%割引券3枚" })).toBe("voucher");
  });
  it("券の対象外や、一緒に売る食べ物の名前では決めない", () => {
    expect(genreOf("株主優待券", { summary: "対象店で使える優待券500円分（酒・お米は対象外）" })).toBe("voucher");
  });
  it("説明文に使い道が無い券は、本文の注記、会社ごとの表の順に見る", () => {
    expect(genreOf("株主優待券", { body: "500円×2枚\n※当社グループのレストランで利用可", summary: "優待券1,000円分" })).toBe("dining");
    expect(genreOf("株主優待券", { code: "9020", summary: "優待券2枚" })).toBe("travel");
    expect(genreOf("株主優待券", { summary: "優待券2枚" })).toBe("voucher");
  });
  it("自社製品は、説明文にある中身、会社ごとの表、業種の順。どれも無ければ日用品・自社製品", () => {
    expect(genreOf("自社製品", { summary: "自社の入浴剤とタオル" })).toBe("living");
    expect(genreOf("自社製品詰め合わせ", { summary: "自社のカレーなど3,000円相当" })).toBe("food");
    expect(genreOf("自社製品", { code: "4922", summary: "自社製品3,000円相当" })).toBe("beauty");
    expect(genreOf("自社製品", { summary: "自社製品3,000円相当", industry: "食料品" })).toBe("food");
    expect(genreOf("自社製品", { summary: "自社製品3,000円相当", industry: "化学" })).toBe("living");
    expect(genreOf("自社製品", { summary: "3,000ポイント分の自社製品" })).toBe("living");
  });
  it("「優待品」や「商品」から選ぶものは、カタログから選ぶ優待と同じ", () => {
    expect(genreOf("優待品", { summary: "3,000円相当の優待品から1点選択" })).toBe("catalog");
    expect(genreOf("優待品", { summary: "3,000円相当の優待品" })).toBe("living");
  });
  it("手がかりが無ければ、近い分野へ寄せずその他にする", () => {
    expect(benefitGenre({ code: "1299", description: headedDescription("株主優待", "架空の本文"), summary: "架空の説明", industry: null })).toEqual({ slug: "other", basis: "none" });
  });
});

describe("説明文がまだ無い行", () => {
  it("本文の、注記より前を読む", () => {
    expect(genreOf("株主優待券", { summary: null, body: "飲食店で使える500円券×4枚\n※ホテルでは使えません" })).toBe("dining");
    expect(genreOf("株主優待券", { summary: null, body: "500円券×4枚\n■商品券・お米とは引き換えできません" })).toBe("voucher");
  });
  it("見出しの無い掲載文も読む", () => {
    expect(benefitGenre({ code: "1299", description: "デジタルギフト 1,000円分", summary: null, industry: null }).slug).toBe("gift-card");
  });
});

describe("会社の開示から入れた行", () => {
  const row = (heading: string, summary: string) => ({ code: "1299", description: headedDescription(heading, "架空の本文"), summary });
  it("見出しの品名で決まるときだけ規則に揃え、ほかは読み手の答えを使う", () => {
    expect(disclosureGenre(row("お食事券", "お食事券3,000円分"), "voucher")).toBe("dining");
    expect(disclosureGenre(row("株主優待券", "飲食店で使える優待券"), "leisure")).toBe("leisure");
  });
});

describe("分野の一覧", () => {
  it("規則が返す記号はすべて一覧にあり、名前と記号は重ならない", () => {
    expect(new Set(YUTAI_GENRES.map((g) => g.slug)).size).toBe(YUTAI_GENRES.length);
    expect(new Set(YUTAI_GENRES.map((g) => g.name)).size).toBe(YUTAI_GENRES.length);
    for (const { slug, description } of YUTAI_GENRES) {
      expect(slug).toMatch(/^[a-z-]+$/);
      expect(description.length).toBeGreaterThan(0);
    }
  });
});
