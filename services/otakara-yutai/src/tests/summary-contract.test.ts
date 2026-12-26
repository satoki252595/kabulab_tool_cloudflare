/**
 * 公開表示用要約の契約テスト。
 *
 * 本番実測 (2026-09-12 / 8,314 行) で見つかった違反の実物を固定し、
 * 「事実の記述」は誤検知しないことも同時に固定する。
 */
import { describe, expect, it } from "vitest";
import {
  SUMMARY_MAX_CHARS,
  checkSummary,
  formatViolations,
  isSummaryPercentGrounded,
  isSummaryNumbersGrounded,
  isHoldingOnlyDefined,
  itemFixedByShares,
  missingSummaryConditions,
  isVerbatimCopy,
  sourceSummaryConditions,
} from "../../data-scripts/summary-contract.js";

const rules = (s: string) => checkSummary(s).map((v) => v.rule).sort();

it("選択・保有・抽選・応募条件を全経路で検証し、株数を保有期間にしない", () => {
  expect(missingSummaryConditions("100株以上の株主に商品", "商品")).toEqual([]);
  expect(missingSummaryConditions("5年以上継続保有で商品3万円相当", "商品3万円相当")).toEqual(["holding_condition_missing"]);
  expect(missingSummaryConditions("5年以上継続保有で商品3万円相当", "長期保有で商品3万円相当")).toEqual(["holding_condition_missing"]);
  expect(missingSummaryConditions("5年以上継続保有で商品3万円相当", "5年以上保有で商品3万円相当")).toEqual([]);
  expect(missingSummaryConditions("5年以上継続保有で商品3万円相当", "3年以上保有で商品3万円相当")).toEqual(["holding_condition_missing"]);
  expect(missingSummaryConditions("1年未満2千円・1年以上5千円のカタログ", "保有期間に応じたカタログ")).toEqual([]);
  expect(missingSummaryConditions("1年未満2千円・1年以上5千円のカタログ", "保有期間別のカタログ5千円")).toEqual(["holding_condition_missing"]);
  expect(missingSummaryConditions("商品又は寄付を選択", "商品")).toEqual(["choice_condition_missing"]);
  expect(missingSummaryConditions("応募株主から抽選で贈呈", "商品")).toEqual(["lottery_condition_missing", "application_condition_missing"]);
  expect(missingSummaryConditions("応募株主から抽選で贈呈", "応募して抽選で商品")).toEqual([]);
  expect(missingSummaryConditions("応募株主から抽選で贈呈", "抽選で商品")).toEqual(["application_condition_missing"]);
  expect(missingSummaryConditions("申し込みが必要な商品", "商品")).toEqual(["application_condition_missing"]);
  expect(missingSummaryConditions("申込株主から抽選で贈呈", "申込後に抽選で商品")).toEqual([]);
  expect(missingSummaryConditions("半年以上保有し株主名簿に記載又は記録された株主に商品", "半年以上保有で商品")).toEqual([]);
  expect(missingSummaryConditions("株主名簿に記載又は記録された株主は商品又は寄付を選択", "商品")).toEqual(["choice_condition_missing"]);
});

it.each(["6カ月以上保有", "6カ月以上保有、6か月以上継続保有"])(
  "実期間の同値表記 %s を閾値・比較条件を保って照合する", (source) => {
    // 2026-10-05 の同原文生成で、正しい6か月表記が期間欠落として拒否された。
    const context = { minShares: [100], recordMonths: [3] };
    for (const unit of ["か月", "ヶ月", "カ月", "ヵ月"]) {
      const summary = `6${unit}以上保有`;
      expect(missingSummaryConditions(source, summary)).toEqual([]);
      expect(isSummaryNumbersGrounded(source, summary, context)).toBe(true);
    }
    for (const summary of ["3か月以上保有", "6か月未満保有", "6か月以下保有", "6年保有", "180日保有", "6月保有"]) {
      expect(missingSummaryConditions(source, summary)).toEqual(["holding_condition_missing"]);
    }
    for (const summary of ["3か月以上保有", "6年保有", "180日保有", "2026-6か月以上保有"]) {
      expect(isSummaryNumbersGrounded(source, summary, context)).toBe(false);
    }
  },
);

it.each(["1年以上保有株主", "半年以上保有", "6カ月以上保有"])(
  "対象見出し%sと別期間の独立定義を混同しない", (heading) => {
    const ownDefinition = `${heading}：連続して2回以上`;
    const source = `【${heading}】\n商品を選択して申込、米は抽選\n■継続保有期間について\n${ownDefinition}\n3年以上継続保有：連続7回以上\n■贈呈時期\n毎年8月頃`;
    expect(missingSummaryConditions(source, `${heading}、商品を選択申込、米は抽選`)).toEqual([]);
    expect(missingSummaryConditions(source, "3年以上保有、商品を選択申込、米は抽選")).toEqual(["holding_condition_missing"]);
    expect(missingSummaryConditions(source, `${heading}、商品`)).toEqual([
      "choice_condition_missing", "lottery_condition_missing", "application_condition_missing",
    ]);
    expect(missingSummaryConditions(source.replace("\n3年以上", "\nただし3年以上"), `${heading}、商品を選択申込、米は抽選`)).toEqual(["holding_condition_missing"]);
    expect(missingSummaryConditions(source.replace(`【${heading}】`, heading), `${heading}、商品を選択申込、米は抽選`)).toEqual(["holding_condition_missing"]);
    expect(missingSummaryConditions(source.replace("■継続保有期間について", "■利用条件"), `${heading}、商品を選択申込、米は抽選`)).toEqual(["holding_condition_missing"]);
    expect(missingSummaryConditions(source.replace(`${ownDefinition}\n`, ""), `${heading}、商品を選択申込、米は抽選`)).toEqual(["holding_condition_missing"]);
    expect(missingSummaryConditions(source.replace("商品を選択して", "2027年の半年以上保有も対象、商品を選択して"), `${heading}、商品を選択申込、米は抽選`)).toEqual(heading.startsWith("半") ? [] : ["holding_condition_missing"]);
    expect(missingSummaryConditions(source.replace("連続7回以上", "連続7回以上、2年未満は対象外"), `${heading}、商品を選択申込、米は抽選`)).toEqual(["holding_condition_missing"]);
    expect(missingSummaryConditions(source.replace("商品を選択して申込、米は抽選", "商品").replace("3年以上継続保有：連続7回以上", "3年以上保有とは、抽選に応募して商品を選択"), `${heading}、商品`)).toEqual([
      "choice_condition_missing", "holding_condition_missing", "lottery_condition_missing", "application_condition_missing",
    ]);
    expect(missingSummaryConditions(source.replace(`【${heading}】`, `【${heading}】\n【3年以上保有】`), `${heading}、商品を選択申込、米は抽選`)).toEqual(["holding_condition_missing"]);
    for (const grant of ["30000円特典", "商品を贈呈", "連続7回以上で商品贈呈", "連続7回以上、ただし2年未満対象外"]) {
      expect(missingSummaryConditions(source.replace("連続7回以上", grant), `${heading}、商品を選択申込、米は抽選`)).toEqual(["holding_condition_missing"]);
    }
    expect(missingSummaryConditions(source.replace("3年以上継続保有：連続7回以上", "3年以上保有とは、30000円特典の対象"), `${heading}、商品を選択申込、米は抽選`)).toEqual(["holding_condition_missing"]);
  },
);

it("別期間の『とは』も実在する名簿・同一番号・連続回数の全行定義だけを識別する", () => {
  const definition = (years: number, count: number) => `${years}年以上保有とは、株主名簿（毎年9月30日及び3月31日）に100株以上の保有が同一株主番号で${count}回以上連続して記録されたことをいいます。`;
  const source = `【1年以上保有株主】\n商品\n■継続保有期間について\n${definition(1, 3)}\n${definition(3, 7)}`;
  expect(missingSummaryConditions(source, "1年以上保有で商品")).toEqual([]);
  expect(missingSummaryConditions(source, "3年以上保有で商品")).toEqual(["holding_condition_missing"]);
  for (const other of ["3年以上保有とは、30000円特典の対象", "3年以上保有とは、長期株主に商品を贈呈", definition(3, 7).replace("ことをいいます。", "ことをいい、30000円特典の対象です。")]) {
    expect(missingSummaryConditions(source.replace(definition(3, 7), other), "1年以上保有で商品")).toEqual(["holding_condition_missing"]);
  }
});

describe("checkSummary — 本番で実在した違反", () => {
  it("注記記号の取り込みを検出する", () => {
    // 9042: 利用方法の説明文をそのまま持ち込んでいた
    expect(rules("※従来の2冊相当、グループ各社で利用可能なクーポン券。")).toContain("annotation");
    // 3289: ※2 のような参照記号
    expect(rules("【3年以上保有株主】5,000ポイント※2、長期保有感謝ポイント")).toContain("annotation");
    // 7621: ◆ を見出しに使ったもの
    expect(rules("◆以下より1点を選択66,000円相当")).toContain("annotation");
    // 3679 の掲載文側で使われる ◇
    expect(rules("◇保有する株式数に応じて付与")).toContain("annotation");
  });

  it("256字まで条件を保持し、257字を拒否する", () => {
    expect(SUMMARY_MAX_CHARS).toBe(256);
    expect(rules("あ".repeat(SUMMARY_MAX_CHARS + 1))).toContain("too_long");
    expect(rules("あ".repeat(SUMMARY_MAX_CHARS))).not.toContain("too_long");
  });

  it("説明文調を検出する", () => {
    expect(rules("株主優待品をお得に購入できます。")).toContain("prose");
    expect(rules("リーガメンバーズ会員にご登録いただく必要があります。")).toContain("prose");
  });

  it("内部 headed marker の書き写しを検出する (読みやすい条件文言は通す)", () => {
    expect(rules("【種別：\"500円割引券\"】 1枚")).toContain("internal");
    // 取り込み側は NFKC 済み (：→:) で来る。両形を落とす。
    expect(rules("【種別：\"500円割引券\"】 1枚".normalize("NFKC"))).toContain("internal");
    expect(rules("割引券 500円 1枚")).not.toContain("internal");
  });

  it("空を検出する", () => {
    expect(rules("")).toEqual(["empty"]);
    expect(rules("   ")).toEqual(["empty"]);
  });

  it("複数違反を全て返す", () => {
    const v = checkSummary("※" + "あ".repeat(SUMMARY_MAX_CHARS + 1) + "です。");
    expect(v.map((x) => x.rule).sort()).toEqual(["annotation", "prose", "too_long"]);
    expect(formatViolations(v)).toContain("annotation");
  });
});

describe("checkSummary — 事実の記述は通す (誤検知しない)", () => {
  // 本番データから採った実物。いずれも公開してよい事実の記述。
  const FACTUAL = [
    "1,000円相当",
    "5kg",
    "2,500ポイント",
    "あべのハルカス展望台「ハルカス 300」入場優待券",
    "ワタミ:8枚4000円相当の株主優待券。",
    "カタログギフト 3,000円相当",
    "【6カ月以上保有】4,000円相当分",
    "<梅>1回分5,000円相当、<竹>2回分10,000円相当",
    "10%割引や15%割引の優待券を提供",
    "入園券2枚、招待用乗車券4枚",
  ];
  it.each(FACTUAL)("%s は違反なし", (text) => {
    expect(checkSummary(text)).toEqual([]);
  });
});

describe("isVerbatimCopy", () => {
  it("事実の最小表現は逐語コピー扱いしない", () => {
    // 掲載文1行目と一致する 759 行は中央値 8 字・最大 34 字で全て事実
    expect(isVerbatimCopy("1,000円相当", "1,000円相当\n■贈呈時期\n毎年5月末頃")).toBe(false);
    expect(isVerbatimCopy("5枚", "5枚")).toBe(false);
    expect(
      isVerbatimCopy(
        "あべのハルカス展望台「ハルカス 300」入場優待券",
        "あべのハルカス展望台「ハルカス 300」入場優待券\n■2枚（年間 4枚）",
      ),
    ).toBe(false);
  });

  it("40字以上の逐語一致は検出する", () => {
    const long = "自社オンラインショップで8,500円以上の買物につき1個利用できる長い説明文がここに続く";
    expect(long.length).toBeGreaterThanOrEqual(40);
    expect(isVerbatimCopy(long, `見出し\n${long}\n※注記`)).toBe(true);
  });

  it("空文字は判定しない", () => {
    expect(isVerbatimCopy("", "なにか")).toBe(false);
    expect(isVerbatimCopy("なにか", "")).toBe(false);
  });
});

describe("isSummaryPercentGrounded — 要約の % は掲載文の % で裏づける", () => {
  it("% の無い要約は判定しない", () => {
    expect(isSummaryPercentGrounded("なにか", "QUOカード 1,000円相当")).toBe(true);
  });

  it("掲載文に % があれば通す (半角・全角)", () => {
    expect(isSummaryPercentGrounded("系列店で使える20%割引券 2枚", "系列店の20%割引券 2枚")).toBe(true);
    expect(isSummaryPercentGrounded("系列店で使える２０％割引券", "系列店の20%割引券")).toBe(true);
  });

  it("掲載文に % が無ければ落とす (別群の割引要約の貼り付け)", () => {
    // 8508 型: 抽選の掲載文に割引率の要約
    expect(isSummaryPercentGrounded("応募口数で抽選招待", "美容施設の20%割引")).toBe(false);
  });

  it("数値が違えば落とす (単位つき数値の一致。10%で20%は根拠づけられない)", () => {
    expect(isSummaryPercentGrounded("系列店で使える10%割引券", "系列店の20%割引券")).toBe(false);
    expect(isSummaryPercentGrounded("系列店で使える10%割引券", "系列店の10%割引券")).toBe(true);
  });

  it("人数は率の根拠にならない (raw20名で20%は根拠づけられない)", () => {
    expect(isSummaryPercentGrounded("20名に抽選で贈呈", "施設利用の20%割引")).toBe(false);
    expect(isSummaryPercentGrounded("２０名に抽選で贈呈", "施設利用の２０％割引")).toBe(false);
  });

  it("複数の % は全ての数値が一致すれば通す (615 行の適正形)", () => {
    expect(isSummaryPercentGrounded("平日10%・土曜20%の割引券", "土曜20%割引券")).toBe(true);
    expect(isSummaryPercentGrounded("平日10%・土曜20%の割引券", "日曜30%割引券")).toBe(false);
  });
});

it("生成した円額・枚数・株数・保有条件を単位ごとに照合し、別単位や計算値を採用しない", () => {
  const context = { minShares: [100], recordMonths: [3, 9] };
  const source = "1年以上保有で2千円分の券2枚、20名に贈呈";
  expect(isSummaryNumbersGrounded(source, "100株・1年以上:2,000円の券2枚", context)).toBe(true);
  expect(isSummaryNumbersGrounded(source, "券4,000円分", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "券3枚", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "20%割引", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "300株:券2枚", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "3年以上:券2枚", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "3月・9月:券2枚", context)).toBe(true);
  expect(isSummaryNumbersGrounded(source, "100株:券2枚", { ...context, minShares: [100, 300] })).toBe(false);
  expect(isSummaryNumbersGrounded("1,2枚から選択", "券12枚", context)).toBe(false);
  expect(isSummaryNumbersGrounded("500円相当", "商品券1億円相当", context)).toBe(false);
  expect(isSummaryNumbersGrounded("5000円相当", "商品券1万5千円相当", context)).toBe(false);
  expect(isSummaryNumbersGrounded("1万5千円相当", "商品券5000円相当", context)).toBe(false);
  expect(isSummaryNumbersGrounded("500円相当", "商品券一万円相当", context)).toBe(false);
  expect(isSummaryNumbersGrounded("新米5kg", "新米 5kg", context)).toBe(true);
  expect(isSummaryNumbersGrounded("新米5kg", "新米 3kg", context)).toBe(false);
});

it("実原文の数量「1部」を照合し、数値・単位の変更は採用しない", () => {
  // 2026-10-04 の通常 .3 実測で、原文と同じ「1部」が未対応単位として拒否された。
  const source = "1部";
  const context = { minShares: [100], recordMonths: [3] };
  expect(isSummaryNumbersGrounded(source, "1部", context)).toBe(true);
  expect(isSummaryNumbersGrounded(source, "１部", context)).toBe(true);
  expect(isSummaryNumbersGrounded(source, "2部", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "1本", context)).toBe(false);
  expect(isSummaryNumbersGrounded("一部は対象外", "一部は対象外", context)).toBe(true);
});

it("実在の株数範囲は下限recipientと原文の全範囲で照合する", () => {
  // 2026-10-04の21時定時実行で、正しい範囲が上限株数だけで誤拒否された。
  const source = "100株以上200株未満";
  const context = { minShares: [100], recordMonths: [3] };
  expect(isSummaryNumbersGrounded(source, source, context)).toBe(true);
  expect(isSummaryNumbersGrounded("1,000株以上2,000株未満", "1000株以上2000株未満", { ...context, minShares: [1000] })).toBe(true);
  expect(isSummaryNumbersGrounded(source, "100株以上300株未満", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "100株以上200株以下", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "200株", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, source, { ...context, minShares: [100, 200] })).toBe(false);
  expect(isSummaryNumbersGrounded(source, source, { ...context, minShares: [] })).toBe(false);
  expect(isSummaryNumbersGrounded("100株以上・別条件200株未満", source, context)).toBe(false);
  expect(isSummaryNumbersGrounded("100株以上100株未満", "100株以上100株未満", context)).toBe(false);
  expect(isSummaryNumbersGrounded("1,2株以上200株未満", "12株以上200株未満", { ...context, minShares: [12] })).toBe(false);
  expect(isSummaryNumbersGrounded("-100株以上200株未満", source, context)).toBe(false);
  expect(isSummaryNumbersGrounded("1万100株以上200株未満", source, context)).toBe(false);
});

it("原文と同じ日数・か月期間だけを裏づけ、権利月や換算から期間を補わない", () => {
  const context = { minShares: [100], recordMonths: [3] };
  expect(isSummaryNumbersGrounded("利用期限30日", "30日間利用可能", context)).toBe(true);
  expect(isSummaryNumbersGrounded("6か月以上継続保有", "6か月以上保有", context)).toBe(true);
  expect(isSummaryNumbersGrounded("利用券", "30日間利用可能", context)).toBe(false);
  expect(isSummaryNumbersGrounded("利用期限30日", "60日間利用可能", context)).toBe(false);
  expect(isSummaryNumbersGrounded("継続保有で贈呈", "3か月以上保有", context)).toBe(false);
  expect(isSummaryNumbersGrounded("6か月以上継続保有", "3か月以上保有", context)).toBe(false);
  expect(isSummaryNumbersGrounded("3月に贈呈", "3か月以上保有", context)).toBe(false);
  expect(isSummaryNumbersGrounded("3か月以上保有", "3月に贈呈", { ...context, recordMonths: [] })).toBe(false);
  expect(isSummaryNumbersGrounded("1年以上保有", "12か月以上保有", context)).toBe(false);
  expect(isSummaryNumbersGrounded("3か月以上保有", "90日以上保有", context)).toBe(false);
  expect(isSummaryNumbersGrounded("1日間利用可能", "一日間利用可能", context)).toBe(false);
  expect(isSummaryNumbersGrounded("6か月以上保有", "6ヶ月以上保有", context)).toBe(true);
  expect(isSummaryNumbersGrounded("6か月以上保有", "6カ月以上保有", context)).toBe(true);
});

it.each(["袋", "パック", "セット", "冊", "ケース", "リットル", "室", "杯", "台", "箱", "ゲーム", "ホール", "商品", "親等", "種類", "品", "缶", "足"])("実在する数量単位%sを同数・同単位だけで照合する", (unit) => {
  const context = { minShares: [100], recordMonths: [3] };
  const source = `合成優待商品2${unit}`;
  expect(isSummaryNumbersGrounded(source, `商品2${unit}`, context)).toBe(true);
  expect(isSummaryNumbersGrounded(source, `商品3${unit}`, context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "商品2枚", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, `商品二${unit}`, context)).toBe(false);
  expect(isSummaryNumbersGrounded("合成商品", `商品2${unit}`, context)).toBe(false);
});

it("品目・品種・缶目・缶詰を数量に切り出さず、未確認の尾を裏づけない", () => {
  const context = { minShares: [100], recordMonths: [3] };
  for (const source of ["1品目", "1品種"]) {
    expect(isSummaryNumbersGrounded(source, "1品", context)).toBe(false);
  }
  for (const summary of ["1品目", "1品種", "1尾"]) {
    expect(isSummaryNumbersGrounded("1品", summary, context)).toBe(false);
  }
  for (const source of ["1缶目", "1缶詰"]) {
    expect(isSummaryNumbersGrounded(source, "1缶", context)).toBe(false);
    expect(isSummaryNumbersGrounded("1缶", source, context)).toBe(false);
  }
  expect(isSummaryNumbersGrounded("1缶", "1尾", context)).toBe(false);
});

it("足は同数・同単位だけで照合し、足目・足袋・漢数字から切り出さない", () => {
  const context = { minShares: [100], recordMonths: [3] };
  expect(isSummaryNumbersGrounded("合成優待1足", "優待1足", context)).toBe(true);
  expect(isSummaryNumbersGrounded("合成優待2足", "優待1足", context)).toBe(false);
  expect(isSummaryNumbersGrounded("合成優待1枚", "優待1足", context)).toBe(false);
  expect(isSummaryNumbersGrounded("合成優待1足", "優待1枚", context)).toBe(false);
  expect(isSummaryNumbersGrounded("合成優待1足", "優待一足", context)).toBe(false);
  expect(isSummaryNumbersGrounded("合成優待一足", "優待1足", context)).toBe(false);
  for (const source of ["合成優待1足目", "合成優待1足袋", "合成優待足袋"]) {
    expect(isSummaryNumbersGrounded(source, "優待1足", context)).toBe(false);
  }
  for (const summary of ["優待1足目", "優待1足袋"]) {
    expect(isSummaryNumbersGrounded("合成優待1足", summary, context)).toBe(false);
  }
});

it("実原文のkg/Kgだけを同義照合し、重量の変更・換算・未観測大小文字を認めない", () => {
  const context = { minShares: [100], recordMonths: [3] };
  expect(isSummaryNumbersGrounded("新米5Kg", "新米5Kg", context)).toBe(true);
  expect(isSummaryNumbersGrounded("新米5Kg", "新米5kg", context)).toBe(true);
  expect(isSummaryNumbersGrounded("新米5kg", "新米5Kg", context)).toBe(true);
  for (const summary of ["新米3kg", "新米5000g", "新米5KG"]) {
    expect(isSummaryNumbersGrounded("新米5Kg", summary, context)).toBe(false);
  }
  expect(isSummaryNumbersGrounded("新米5KG", "新米5kg", context)).toBe(false);
});

it("原Unicode省略記号の数値前区切りを小数の断片と誤認しない", () => {
  const context = { minShares: [100], recordMonths: [0] };
  const source = "株主本人…100%割引、家族…70%割引、他社本人…50%割引、家族…30%割引";
  expect(isSummaryNumbersGrounded(source, "本人家族100%70%50%30%割引", context)).toBe(true);
  expect(isSummaryNumbersGrounded("株主本人…１００％割引", "100%割引", context)).toBe(true);
  expect(isSummaryNumbersGrounded(source, "80%割引", context)).toBe(false);
  for (const malformed of [".100%", "1.100%", "1,100%", "1…100%", "1,…100%", "1.…100%", "１…100%", "1…１００％", "1万…100%", "一…100%"]) {
    expect(isSummaryNumbersGrounded(malformed, "100%割引", context)).toBe(false);
  }
});

it("随時のrecipient0を暦0月の根拠にせず、他の実月・期間は同じ契約を保つ", () => {
  const context = { minShares: [100], recordMonths: [0, 3] };
  expect(isSummaryNumbersGrounded("随時利用できるサービス", "随時利用可能", context)).toBe(true);
  expect(isSummaryNumbersGrounded("随時利用できるサービス", "0月に利用可能", context)).toBe(false);
  expect(isSummaryNumbersGrounded("誤記0月", "0月に利用可能", context)).toBe(false);
  expect(isSummaryNumbersGrounded("サービス", "3月に利用可能", context)).toBe(true);
  expect(isSummaryNumbersGrounded("サービス", "3か月利用可能", context)).toBe(false);
});

it("原文と同じ同一株主番号を一株の数量と誤認せず、実際の数量と条件を検証する", () => {
  const context = { minShares: [100], recordMonths: [3] };
  const source = "同一株主番号で1年以上継続保有、1,000円相当、割引1%";
  const summary = "同一株主番号で1年以上保有、1,000円相当、割引1%";
  expect(isSummaryNumbersGrounded(source, summary, context)).toBe(true);
  expect(missingSummaryConditions(source, summary)).toEqual([]);
  expect(isSummaryNumbersGrounded(source.replace("同一株主番号", "株主番号"), summary, context)).toBe(false);
  for (const changed of [
    summary.replace("番号", "番号1株"),
    summary.replace("番号", "番号１株"),
    summary.replace("番号", "番号一株"),
    summary.replace("同一株主番号", "同一株"),
    summary.replace("1,000円", "2,000円"),
    summary.replace("1年以上", "2年以上"),
    summary.replace("1%", "2%"),
  ]) expect(isSummaryNumbersGrounded(source, changed, context)).toBe(false);
  expect(isSummaryNumbersGrounded("同一株主番号で一株保有", "同一株主番号で一株保有", { minShares: [1], recordMonths: [3] })).toBe(false);
  expect(missingSummaryConditions(source, summary.replace("1年以上保有", "商品贈呈"))).toEqual(["holding_condition_missing"]);
});

it.each(["同一株主番号", "同一の株主番号"])("原文の%sと同義の固定語だけを数量検査から外す", (sourceTerm) => {
  const context = { minShares: [100], recordMonths: [3] };
  const source = `${sourceTerm}で連続3回記載、1年以上保有、1,000円相当、割引1%`;
  for (const summaryTerm of ["同一株主番号", "同一の株主番号"]) {
    const summary = `${summaryTerm}で連続3回記載、1年以上保有、1,000円相当、割引1%`;
    expect(isSummaryNumbersGrounded(source, summary, context)).toBe(true);
    expect(missingSummaryConditions(source, summary)).toEqual([]);
    expect(isSummaryNumbersGrounded(source.replace(sourceTerm, "株主番号"), summary, context)).toBe(false);
    for (const changed of [
      summary.replace(summaryTerm, "同一株"),
      summary.replace(summaryTerm, `${summaryTerm}一株`),
      summary.replace(summaryTerm, `${summaryTerm}1株`),
      summary.replace(summaryTerm, `${summaryTerm}１株`),
      summary.replace("3回", "2回"),
      summary.replace("1年以上", "2年以上"),
      summary.replace("1,000円", "2,000円"),
      summary.replace("1%", "2%"),
    ]) expect(isSummaryNumbersGrounded(source, changed, context)).toBe(false);
    expect(missingSummaryConditions(source, summary.replace("1年以上保有", "商品贈呈"))).toContain("holding_condition_missing");
  }
});

it("原文と同じ3D住宅製品語の数字を数量と誤認せず、他の数字と条件を検証する", () => {
  const context = { minShares: [100], recordMonths: [6] };
  const source = "合成優待:3Dプリンター住宅の1%割引券2枚、100株以上、1年以上保有";
  const summary = "3Dプリンター住宅1%割引券2枚、100株以上、1年以上保有";
  expect(isSummaryNumbersGrounded(source, summary, context)).toBe(true);
  expect(isSummaryNumbersGrounded(source.replace("3D", "３Ｄ"), summary, context)).toBe(true);
  for (const changed of [
    source.replace("3Dプリンター住宅", "住宅"),
    source.replace("3D", "33D"),
    source.replace("3D", "13D"),
    source.replace("3D", "A3D"),
  ]) expect(isSummaryNumbersGrounded(changed, summary, context)).toBe(false);
  for (const changed of [
    summary.replace("3D", "33D"),
    summary.replace("3D", "13D"),
    summary.replace("住宅", "車両"),
    summary.replace("1%", "2%"),
    summary.replace("2枚", "3枚"),
    summary.replace("100株", "200株"),
    summary.replace("1年以上", "2年以上"),
    `${summary}500円`,
    `${summary}2台`,
  ]) expect(isSummaryNumbersGrounded(source, changed, context)).toBe(false);
});

it("数値を含む製品語は各literalを原文へ束縛し、別製品語や後続の数量・金額を素通ししない", () => {
  const context = { minShares: [100], recordMonths: [3] };
  const source = "合成優待:1デーパスポート2枚、年間4枚";
  const summary = "1デーパスポート2枚、年間4枚";
  expect(isSummaryNumbersGrounded(source, summary, context)).toBe(true);
  expect(isSummaryNumbersGrounded(source.replace("1デー", "１デー"), summary, context)).toBe(true);
  for (const name of ["11デーパスポート", "2デーパスポート", "A1デーパスポート", "1デーチケット", "3Dプリンター住宅"]) {
    expect(isSummaryNumbersGrounded(source, summary.replace("1デーパスポート", name), context)).toBe(false);
    expect(isSummaryNumbersGrounded(source.replace("1デーパスポート", name), summary, context)).toBe(false);
  }
  for (const changed of [summary.replace("2枚", "3枚"), summary.replace("4枚", "5枚"), `${summary}500円`, `${summary}2台`])
    expect(isSummaryNumbersGrounded(source, changed, context)).toBe(false);
});

describe("保有期間の段で分かれた掲載文に、要約で求める期間", () => {
  const source = (definitions: string, tiers = "【1年以上保有】\n1,000円相当") =>
    `${tiers}\n\n■継続保有期間について\n${definitions}\n\n■贈呈時期\n毎年6月`;
  const summary = "QUOカード 1年以上保有は1,000円相当";

  it("段の区切りの言い直しと、別の株数の段の数え方だけの行は求めない", () => {
    for (const definitions of [
      "1年以上2年未満：連続して3回以上記載\n2年以上：連続して5回以上記載",
      "・1年以上継続保有:連続して3回以上記載または記録\n・3年以上継続保有:連続して7回以上記載または記録",
      "継続保有期間1年以上3年未満：株主名簿に3回以上連続して記載\n継続保有期間3年以上：株主名簿に7回以上連続して記載",
      "「1年以上保有」とは、株主名簿に同一株主番号で連続して3回以上記録された場合をいいます。また、「3年以上保有」とは、株主名簿に連続して7回以上記録された場合をいいます。",
      "継続保有の判定は基準日の名簿で行う\n（1年以上　3回以上、3年以上　7回以上、5年以上　11回以上）",
    ]) expect(missingSummaryConditions(source(definitions), summary)).toEqual([]);
    // 見出しの「2年以上」があれば「2年未満」はその手前の段の言い直し。`半年` と `6か月`、`超` と `以上` は同じ段。
    expect(missingSummaryConditions(source("1年以上2年未満とは、連続3回以上記載", "【1年以上保有】\n1,000円相当\n【2年以上保有】\n2,000円相当"),
      "QUOカード 1年以上保有は1,000円相当、2年以上保有は2,000円相当")).toEqual([]);
    expect(missingSummaryConditions(source("6か月以上：連続2回以上記載", "【半年以上保有】\n1,000円相当"), "QUOカード 半年以上保有は1,000円相当")).toEqual([]);
  });

  it("もらえる物・例外・経過措置に添えられた期間と、見出しと並ばない期間はこれまでどおり求める", () => {
    for (const definitions of [
      "1年以上：連続3回以上記載\n3年以上：連続7回以上記載、カタログを贈呈",
      "1年以上：連続3回以上記載\n3年以上：連続7回以上記載。ただし初回は対象外",
      "1年以上：連続3回以上記載\n経過措置として半年以上の株主も対象",
      "3年以上：連続7回以上記載",
    ]) expect(missingSummaryConditions(source(definitions), summary), definitions).toEqual(["holding_condition_missing"]);
    // 見出しが「1年未満」だけなら、「1年以上」は別の段があるしるし。逆の「1年未満」は、もらえない側の言い直し。
    expect(missingSummaryConditions(source("1年以上：連続3回以上記載", "【1年未満保有】\n1,000円相当"), "QUOカード 1年未満保有は1,000円相当")).toEqual(["holding_condition_missing"]);
    expect(missingSummaryConditions(source("1年未満：連続2回以下記載"), summary)).toEqual([]);
    // 見出しでなく本文の文に期間があるときは、欄のどの期間も落とせない。
    expect(missingSummaryConditions(source("1年以上：連続3回以上記載\n3年以上：連続7回以上記載", "1年以上の保有で1,000円相当"), summary)).toEqual(["holding_condition_missing"]);
  });
});

describe("「継続保有期間について」の欄が言葉の説明だけの掲載文", () => {
  // 欄は会社の全部の行に同じ文が付く。見出しに保有の区分が無い行では、もらうための条件ではない。
  const definition = "3年以上継続保有とは、3月末と9月末の株主名簿に、同一株主番号で連続して7回以上記載されたことをいう。";
  const source = (body: string, note = definition) => `【種別："${body}"】\n1,000円相当\n■継続保有期間について\n${note}\n■贈呈時期\n毎年6月`;

  it("保有期間を求めず、公開条件にも保有を載せない", () => {
    expect(isHoldingOnlyDefined(source("QUOカード"))).toBe(true);
    expect(missingSummaryConditions(source("QUOカード"), "QUOカード 1,000円相当")).toEqual([]);
    expect(sourceSummaryConditions(source("QUOカード"))).toEqual({ choice: false, holding: false, holdingPeriods: [], lottery: false, application: false });
    // 選ぶ・申し込むなど、ほかの条件はこれまでどおり求める。
    expect(missingSummaryConditions(source("QUOカードまたは寄付"), "QUOカード 1,000円相当")).toEqual(["choice_condition_missing"]);
  });

  it("持ち続けることを条件に書いた要約をはじく", () => {
    for (const text of ["3年以上保有でQUOカード 1,000円相当", "QUOカード 1,000円相当(同一株主番号の継続保有が条件)", "QUOカード 1,000円相当、連続7回以上の記載が必要",
      "長期保有の株主向けQUOカード 1,000円相当", "QUOカード 1,000円相当(上乗せなし)。3年以上継続保有が対象"])
      expect(missingSummaryConditions(source("QUOカード"), text), text).toEqual(["holding_condition_unfounded"]);
    for (const text of ["QUOカード 1,000円相当(3年以上保有の上乗せは、より多い株数から)", "QUOカード 1,000円相当(3年以上保有の条件はなし)", "QUOカード 1,000円相当。長期保有の追加は対象外"])
      expect(missingSummaryConditions(source("QUOカード"), text), text).toEqual([]);
  });

  it("見出しか本文に保有の区分があれば、欄は条件の一部として読む", () => {
    for (const body of ["QUOカード(長期保有者向け)", "QUOカード(3年以上保有)", "QUOカード(5年ごと)", "QUOカード(初年度)", "QUOカード(3期以上保有)", "QUOカード(連続7回以上の記載で追加)"])
      expect(isHoldingOnlyDefined(source(body)), body).toBe(false);
    expect(missingSummaryConditions(source("QUOカード(長期保有者向け)"), "QUOカード 1,000円相当")).toEqual(["holding_condition_missing"]);
    expect(missingSummaryConditions(source("QUOカード(長期保有者向け)"), "QUOカード 3年以上保有で1,000円相当")).toEqual([]);
    // 利用できる期間の「権利保有期間」は、保有の区分ではない。欄が無い掲載文は対象にしない。
    expect(isHoldingOnlyDefined(`${source("QUOカード")}\n■権利保有期間\n1年間`)).toBe(true);
    expect(isHoldingOnlyDefined("1,000円相当\n■贈呈時期\n毎年6月")).toBe(false);
  });

  it("ポイントの繰越に要る保有は、繰越の話としてだけ書ける", () => {
    const points = source("ポイント", "翌年3月末の株主名簿に同一株主番号で連続2回以上記載された場合にのみ繰り越せる。\n3年以上継続保有とは、連続7回以上記載されたことをいう。");
    expect(sourceSummaryConditions(points)).toMatchObject({ holding: true, holdingPeriods: [] });
    expect(missingSummaryConditions(points, "1,000円相当のポイント(継続保有で1回だけ繰り越せる)")).toEqual([]);
    expect(missingSummaryConditions(points, "1,000円相当のポイント")).toEqual(["holding_condition_missing"]);
    for (const text of ["1,000円相当のポイント(連続2回以上の継続保有が対象)", "3年以上保有で1,000円相当のポイント(繰越は1回)。連続2回以上保有が対象"])
      expect(missingSummaryConditions(points, text), text).toEqual(["holding_condition_unfounded"]);
  });
});

it("名簿の「記載または登録」と制度の「変更または廃止」を、もらう物の選択と数えない", () => {
  for (const wording of ["記載または記録", "記載又は登録", "掲載又は記録", "記録もしくは記載", "変更または廃止", "変更、または廃止", "中止又は変更", "終了 または 延期"])
    expect(missingSummaryConditions(`商品1個。${wording}されることがある`, "商品1個"), wording).toEqual([]);
  for (const wording of ["商品または寄付", "店頭又は通販", "変更または返品"])
    expect(missingSummaryConditions(`商品1個。${wording}`, "商品1個"), wording).toEqual(["choice_condition_missing"]);
  // 名簿の数え方の欄の「または」は、選ぶ物が書かれた文だけを選択と読む。
  const counting = (text: string) => `商品1個\n■継続保有期間について\n${text}\n■贈呈時期\n6月`;
  expect(missingSummaryConditions(counting("基準日 (3月末または9月末) の名簿で、100株または200株を下回らずに保有"), "商品1個")).toEqual([]);
  expect(missingSummaryConditions(counting("3月末または9月末の名簿で判定。2年目は商品または寄付"), "商品1個")).toEqual(["choice_condition_missing"]);
});

it("権利の有効期間を書いた「権利保有期間」を、株の保有期間と読まない", () => {
  expect(missingSummaryConditions("割引カード1枚\n■権利保有期間\n7月1日〜12月31日", "割引カード1枚")).toEqual([]);
  expect(missingSummaryConditions("割引カード1枚\n■株式の保有期間\n継続して保有", "割引カード1枚")).toEqual(["holding_condition_missing"]);
});

it("丸数字は項目の番号として読み、後ろの数量と続けて読まない", () => {
  const context = { minShares: [100], recordMonths: [3] };
  const source = "①3枚の割引券 ②10個入りの菓子";
  expect(isSummaryNumbersGrounded(source, "割引券3枚、菓子10個", context)).toBe(true);
  expect(isSummaryNumbersGrounded(source, "割引券13枚", context)).toBe(false);
  expect(isSummaryNumbersGrounded(source, "菓子210個", context)).toBe(false);
});

it("割・倍・歳・輪・ロールは、掲載文の同じ数・同じ単位だけで裏づける", () => {
  const context = { minShares: [100], recordMonths: [3] };
  for (const [source, text] of [["会員価格の4割引", "4割引"], ["ポイント3倍", "ポイント3倍"], ["18歳未満は対象外", "18歳未満は対象外"], ["胡蝶蘭10輪", "胡蝶蘭10輪"], ["紙12ロール", "紙12ロール"]]) {
    expect(isSummaryNumbersGrounded(source, text, context), text).toBe(true);
    expect(isSummaryNumbersGrounded(source, text.replace(/[0-9]+/, "5"), context), text).toBe(false);
  }
  for (const [source, text] of [["2,000マイル進呈", "2,000マイル"], ["抽選で30組60名", "抽選で30組60名"], ["うなぎ1尾", "うなぎ1尾"], ["練習場24球", "練習場24球"], ["2路線", "2路線"], ["検定3級", "検定3級"]]) {
    expect(isSummaryNumbersGrounded(source, text, context), text).toBe(true);
    expect(isSummaryNumbersGrounded(source, text.replace(/[0-9]+/, "7"), context), text).toBe(false);
  }
  // `pt` はポイントの略記。額や別の単位の根拠にはしない。
  expect(isSummaryNumbersGrounded("5,000pt", "5,000ポイント", context)).toBe(true);
  expect(isSummaryNumbersGrounded("5,000pt", "5,000円", context)).toBe(false);
  expect(isSummaryNumbersGrounded("会員価格の4割引", "40%割引", context)).toBe(false);
  expect(isSummaryNumbersGrounded("胡蝶蘭10輪", "胡蝶蘭10本", context)).toBe(false);
});

it("英字や℃と一体の型番・ブランド名は、掲載文に同じ字句があるときだけ数量に数えない", () => {
  const context = { minShares: [100], recordMonths: [3] };
  const source = "店舗「ABC20」「4℃」で使える割引券2枚";
  expect(isSummaryNumbersGrounded(source, "ABC20、4℃の割引券2枚", context)).toBe(true);
  for (const text of ["ABC30の割引券2枚", "5℃の割引券2枚", "ABC20の割引券3枚", "割引券20枚", "割引券4枚"])
    expect(isSummaryNumbersGrounded(source, text, context), text).toBe(false);
  // 英字の後ろに単位が続くときは、数量のまま照合する。
  expect(isSummaryNumbersGrounded("QUO10枚", "QUO20枚", context)).toBe(false);
});

it("額や割合の幅と、株数ごとの増え方は、掲載文に同じ字句があるときだけ通す", () => {
  const context = { minShares: [600], recordMonths: [3] };
  const source = "特産品 2,500～3,000円相当、割引 8～10％、1袋10～20 個、10枚＋2,000株超過分400株毎に1枚";
  for (const text of ["2,500〜3,000円相当", "8~10%割引", "10〜20個入り", "10枚と、2,000株超過分400株ごとに1枚"])
    expect(isSummaryNumbersGrounded(source, text, context), text).toBe(true);
  for (const text of ["2,000〜3,000円相当", "2,500円相当", "10枚と、2,000株超過分200株ごとに1枚", "2,000株で10枚", "400株に1枚"])
    expect(isSummaryNumbersGrounded(source, text, context), text).toBe(false);
});

describe("見出しに「A、またはB」と並び、本文がその株数の品を1つだけ書いた掲載文", () => {
  const source = (heading: string, body: string) => `【種別："${heading}"】\n${body}\n■贈呈時期\n毎年6月`;

  it("品は株数で決まるので、選択を求めず、「選択」と書いた要約をはじく", () => {
    const fixed = source("QUOカード、または自社製品", "QUOカード 1,000円相当");
    expect(itemFixedByShares(fixed)).toBe("QUOカード");
    expect(sourceSummaryConditions(fixed).choice).toBe(false);
    expect(missingSummaryConditions(fixed, "QUOカード 1,000円相当")).toEqual([]);
    expect(missingSummaryConditions(fixed, "QUOカード 1,000円相当(自社製品との選択は不可)")).toEqual([]);
    expect(missingSummaryConditions(fixed, "QUOカード 1,000円相当(自社製品を選べるのは、より多い株数から)")).toEqual([]);
    for (const text of ["QUOカードか自社製品を選択 1,000円相当", "QUOカードまたは自社製品 1,000円相当"])
      expect(missingSummaryConditions(fixed, text), text).toEqual(["choice_condition_unfounded"]);
    // 段があっても、どの段も同じ品なら株数で決まる。
    expect(itemFixedByShares(source("QUOカードまたは自社製品", "【1年以上保有】\nQUOカード 1,000円相当\n(年間 2,000円相当)\n【3年以上保有】\nQUOカード 2,000円相当"))).toBe("QUOカード");
  });

  it("本文から決められないときは、これまでどおり選択と読む", () => {
    for (const [heading, body] of [
      ["QUOカードまたは自社製品", "1,000円相当"], // 量だけ
      ["QUOカードまたは自社製品", "QUOカード 1,000円相当\n自社製品 1,000円相当"], // 両方の品
      ["QUOカードまたは自社製品", "QUOカード 1,000円相当\n※自社製品に代えることもできる"], // 注記にほかの品
      ["QUOカードまたは自社製品", "QUOカード 1,000円相当\n※どちらかを選択"],
      ["QUOカードまたは自社製品(選択)", "QUOカード 1,000円相当"],
      ["QUOカードまたは自社製品引換券", "QUOカード 1,000円相当"], // 引き換える先の品かもしれない
      ["QUOカードまたは自社製品", "QUOカード 1,000円相当\n詰め合わせ"], // 何の行か分からない
    ]) {
      expect(itemFixedByShares(source(heading, body)), `${heading} / ${body}`).toBeNull();
      expect(sourceSummaryConditions(source(heading, body)).choice, `${heading} / ${body}`).toBe(true);
    }
    expect(itemFixedByShares(source("QUOカード", "QUOカード 1,000円相当"))).toBeNull();
    expect(itemFixedByShares("QUOカードまたは自社製品 1,000円相当")).toBeNull();
  });
});

describe("掲載文に無い 選択・抽選・応募 を書いた要約", () => {
  const source = "【種別：\"自社製品\"】\n1,000円相当\n■贈呈時期\n毎年6月";

  it("どれも、無い条件としてはじく", () => {
    expect(missingSummaryConditions(source, "自社製品 1,000円相当")).toEqual([]);
    expect(missingSummaryConditions(source, "自社製品 1,000円相当から1点選択")).toEqual(["choice_condition_unfounded"]);
    expect(missingSummaryConditions(source, "抽選で自社製品 1,000円相当")).toEqual(["lottery_condition_unfounded"]);
    expect(missingSummaryConditions(source, "自社製品 1,000円相当(申込が必要)")).toEqual(["application_condition_unfounded"]);
  });

  it("別の言い方で書かれた選択・抽選・申込は、根拠として認める", () => {
    expect(missingSummaryConditions(source.replace("1,000円相当", "1,000円相当\n※お好みの品を1品"), "自社製品 1,000円相当から1点選択")).toEqual([]);
    expect(missingSummaryConditions(source.replace("自社製品", "カタログギフト"), "カタログギフト 1,000円相当(商品を選べる)")).toEqual([]);
    expect(missingSummaryConditions(source.replace("1,000円相当", "1,000円相当\n※多数の場合は抽せん"), "自社製品 1,000円相当(多数の場合は抽選)")).toEqual([]);
    expect(missingSummaryConditions(source.replace("1,000円相当", "1,000円相当\n※専用サイトで会員登録"), "自社製品 1,000円相当(専用サイトで申込)")).toEqual([]);
  });

  it("「お好みの品」「対象商品より1点」「商品の中から交換」も選択と読み、要約に選べることを求める", () => {
    const wording = (line: string) => source.replace("1,000円相当", `1,000円相当\n${line}`);
    for (const line of ["※お好みの品を1品", "※好きな商品と交換", "◇対象商品より1点", "◇3種類から1点", "◇協力店50社の利用券の中から1つ", "※4,000点以上の商品の中から交換", "◇以下の中から希望する施設の入場券", "◇ギフトカードもしくは詰め合わせに引き換え"]) {
      expect(sourceSummaryConditions(wording(line)).choice, line).toBe(true);
      expect(missingSummaryConditions(wording(line), "自社製品 1,000円相当"), line).toEqual(["choice_condition_missing"]);
      expect(missingSummaryConditions(wording(line), "自社製品 1,000円相当(好きな商品と交換)"), line).toEqual([]);
    }
    // 料理の名前・会社が選ぶ品・使える場所・枚数の言い換えは、株主が品を選ぶ話ではない。
    for (const line of ["※お好み焼の食事券", "※自社ブランドの中から商品を進呈", "※産地の銘柄の中から当社が選定", "※店頭もしくは電話で利用可", "※1枚もしくは2枚"])
      expect(sourceSummaryConditions(wording(line)).choice, line).toBe(false);
    // 見出しだけの「もしくは」は、もらえる品が株数で変わるという意味のことがある。
    expect(sourceSummaryConditions(source.replace("自社製品", "食事無料券、もしくはお米")).choice).toBe(false);
  });

  it("優待の選択肢ではない「または」「いずれか」と、「相当選択」の当選は数えない", () => {
    const facts = (line: string) => sourceSummaryConditions(source.replace("■贈呈時期", `${line}\n■贈呈時期`));
    for (const line of ["※招集通知に同封または別途郵送", "※6月末及び12月末のいずれかの当社株主名簿に記載", "※書籍『手段を選んでいられない架空の会社の物語』を進呈"])
      expect(facts(line).choice, line).toBe(false);
    expect(facts("※500円相当選択").lottery).toBe(false);
    expect(facts("※500円相当選択").choice).toBe(true);
    expect(facts("※お申し 込みが必要").application).toBe(true);
  });
});

it("コイン・包・分の数量も、同じ数と単位で照合する", () => {
  const context = { minShares: [], recordMonths: [] };
  for (const [description, text, wrong] of [
    ["会員コイン 1,000コイン", "会員コイン 1,000コイン", "会員コイン 2,000コイン"],
    ["顆粒 14包", "顆粒 14包", "顆粒 7包"],
    ["駐車場 60分無料券", "駐車場 60分無料券", "駐車場 30分無料券"],
    ["缶詰め 3個", "缶詰め 3個", "缶詰め 5個"],
  ]) {
    expect(isSummaryNumbersGrounded(description, text, context), text).toBe(true);
    expect(isSummaryNumbersGrounded(description, wrong, context), wrong).toBe(false);
  }
  // 「万年筆」の「万年」は数ではない。
  expect(isSummaryNumbersGrounded("筆記具(万年筆) 1本", "万年筆 1本", context)).toBe(true);
});
