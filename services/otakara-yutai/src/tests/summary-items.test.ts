/** 説明文に「何がもらえるか」が掲載文どおり書かれているか。掲載文はすべて文法試験用の架空のもの。 */
import { describe, expect, it } from "vitest";
import { headedDescription } from "../../data-scripts/estimated-value-guard.js";
import { compileHeadedSummary } from "../../data-scripts/headed-summary.js";
import { SUMMARY_CONTRACT_VERSION } from "../../data-scripts/summary-contract.js";
import { planSummaryImport } from "../../data-scripts/summary-import.js";
import { summaryItemIssues } from "../../data-scripts/summary-items.js";
import { selectSummaryTasks, type BenefitRow } from "../../data-scripts/summary-tasks.js";

const quo = headedDescription("QUOカード", "3,000円相当\n■贈呈時期\n毎年6月下旬");
const row = (description: string, shortSummary: string | null): BenefitRow => ({ id: 1, stockId: 1, stockCode: "1299", stockName: "架空フーズ",
  description, shortSummary, estimatedValue: 3000, estimateValueSource: "company", minShares: 100, recordMonth: 3, recordDate: null, updatedAt: 1 });

describe("品名の抜け", () => {
  it("額・枚数・条件だけの説明と、見出しと重ならない品名を見つける", () => {
    for (const summary of ["3,000円相当", "100株以上で3,000円相当", "【1年以上保有】3,000円相当の優待", "優待を1点選択 3,000円相当", "3,000円相当の商品"]) {
      expect(summaryItemIssues(quo, summary)).toEqual(["item_missing"]);
    }
    for (const summary of ["QUOカード 3,000円相当", "3,000円相当のオリジナルQUOカード", "ＱＵＯカード3,000円相当"]) expect(summaryItemIssues(quo, summary)).toEqual([]);
  });
  it("見出しの括弧の外が一般的な語だけなら、括弧の中の品名で見る", () => {
    const sugar = headedDescription("自社製品（砂糖等）", "■贈呈時期\n毎年6月");
    expect(summaryItemIssues(sugar, "自社製品の詰合せ")).toEqual(["item_missing"]);
    expect(summaryItemIssues(sugar, "砂糖などの自社製品")).toEqual([]);
    // 見出しだけでは何の品か分からないときは、説明の語を疑わない。
    expect(summaryItemIssues(headedDescription("自社商品", "■贈呈時期\n毎年6月"), "お菓子の詰合せ")).toEqual([]);
    expect(summaryItemIssues(headedDescription("株主優待品（選択制）", "1,000ポイント"), "株主優待品(選択制) 1,000ポイント")).toEqual([]);
  });
  it("見出しに品名が並ぶときは、その株数でもらえる 1 つを書いていればよい", () => {
    const listed = headedDescription("架空カード、優待品（長期保有者向け）", "架空そば詰合せ\n■贈呈時期\n毎年6月");
    // 見出しの品名の 1 つをそのまま書いたものと、本文の品名を書いたもの。
    for (const summary of ["架空カード 1枚", "架空そばの詰合せ"]) expect(summaryItemIssues(listed, summary)).toEqual([]);
    // 注記の語 (贈呈時期) や、一般的な語だけでは品名とみなさない。
    for (const summary of ["毎年6月に贈呈する優待", "優待の内容から選択"]) expect(summaryItemIssues(listed, summary)).toEqual(["item_missing"]);
    // 品名が 1 つの見出しでは、本文の語で代えない。
    expect(summaryItemIssues(headedDescription("架空カード", "架空そば詰合せ"), "そばの詰合せ")).toEqual(["item_missing"]);
  });
  it("商品券は、一般語の「商品」とは別の品名として見る", () => {
    const voucher = headedDescription("商品券", "1,000円相当\n※全国の書店で利用可能");
    expect(summaryItemIssues(voucher, "全国の書店で利用可能な1,000円相当")).toEqual(["item_missing"]);
    expect(summaryItemIssues(voucher, "優待商品 1,000円相当")).toEqual(["item_missing"]);
    expect(summaryItemIssues(voucher, "書店の商品券 1,000円相当")).toEqual([]);
  });
  it("見出しの無い掲載文は、品名の語が残っているかだけを見る", () => {
    expect(summaryItemIssues("QUOカード 1,000円相当", "1,000円相当")).toEqual(["item_missing"]);
    expect(summaryItemIssues("自社のお米 5kg", "お米 5kg")).toEqual([]);
    expect(summaryItemIssues("優待券 2枚", "優待券 2枚")).toEqual([]);
  });
});

describe("品名の取り違え", () => {
  it("掲載文に裏づけの無い種類を見つける", () => {
    expect(summaryItemIssues(quo, "カタログギフト 3,000円相当")).toEqual(["item_missing", "item_ungrounded"]);
    expect(summaryItemIssues(headedDescription("飲食券", "2枚\n※グループのレストランで利用可"), "食事券 2枚、宿泊割引も可")).toEqual(["item_missing", "item_ungrounded"]);
    // 言い方が違うだけの品は取り違えに数えない。社名に含まれる語も同じ。
    expect(summaryItemIssues(headedDescription("飲食券", "2枚\n※グループのレストランで利用可"), "飲食券(食事に利用可) 2枚")).toEqual([]);
    const pass = headedDescription("回数券", "2枚");
    expect(summaryItemIssues(pass, "路線バスの回数券 2枚")).toEqual(["item_ungrounded"]);
    expect(summaryItemIssues(pass, "路線バスの回数券 2枚", "架空バス")).toEqual([]);
  });
});

describe("量の抜け", () => {
  it("機械的に読める量が説明に無ければ見つけ、年間の合計は求めない", () => {
    const tiers = headedDescription("QUOカード", "【1年未満保有】\n500円相当（年間 1,000円相当）\n【1年以上保有】\n1,000円相当（年間 2,000円相当）");
    expect(summaryItemIssues(tiers, "保有期間に応じたQUOカード")).toEqual(["amount_missing"]);
    expect(summaryItemIssues(tiers, "QUOカード 1年未満500円相当、1年以上1,000円相当")).toEqual([]);
    expect(summaryItemIssues(tiers, compileHeadedSummary(tiers)!.text)).toEqual([]);
    const coupon = headedDescription("株主優待券", "3枚\n※1枚当たり500円相当");
    expect(summaryItemIssues(coupon, "株主優待券 3枚")).toEqual(["amount_missing"]);
    expect(summaryItemIssues(coupon, "500円の株主優待券 3枚")).toEqual([]);
  });
  it("量を機械的に読めない掲載文では、量の抜けを決めつけない", () => {
    expect(summaryItemIssues(headedDescription("QUOカード", "約1,000円相当"), "QUOカード")).toEqual([]);
  });
});

describe("決まった額との食い違い", () => {
  const sets = headedDescription("架空カード", "2セット（2,400円相当）\n1セット：架空カード300円相当×4枚（1,200円相当）");
  it("別の株数の量を書いた説明を、数字が掲載文にあっても見つける", () => {
    // 100株 (1セット) の文が、2セットもらえる株数の行に残っていた形。
    expect(summaryItemIssues(sets, "架空カード 300円相当×4枚(1,200円相当)", "", 2400)).toEqual(["amount_mismatch"]);
    for (const summary of ["架空カード 2セット(2,400円相当)", "架空カード 300円相当×4枚を2セット", "架空カード 1,200円相当を2セット"]) {
      expect(summaryItemIssues(sets, summary, "", 2400)).toEqual([]);
    }
  });
  it("額が決まらない行・額の無い説明・年間の合計だけの説明は、食い違いと決めつけない", () => {
    expect(summaryItemIssues(sets, "架空カード 300円相当×4枚(1,200円相当)")).toEqual([]);
    expect(summaryItemIssues(sets, "架空カード 2セット", "", 2400)).toEqual([]);
    expect(summaryItemIssues(sets, "架空カード 2セット、年間4,800円相当", "", 2400)).toEqual([]);
  });
  it("別々の品の額の和と、万・千の書き方を読む", () => {
    const pack = headedDescription("架空カードと架空券", "架空カード 1万円相当と架空券 500円券 4枚、架空本 1,000円相当");
    expect(summaryItemIssues(pack, "架空カード 1万円相当と架空券 500円券4枚", "", 12_000)).toEqual([]);
    expect(summaryItemIssues(pack, "架空カード 1万円相当、架空券 2千円分、架空本 1,000円相当", "", 13_000)).toEqual([]);
    expect(summaryItemIssues(pack, "架空カード 1万円相当と架空券 500円券4枚", "", 13_000)).toEqual(["amount_mismatch"]);
  });
  it("食い違う説明を作り直しに選び、取込でもはじく。機械で作る文は決まった額と合う", () => {
    const stale = { ...row(sets, "架空カード 300円相当×4枚(1,200円相当)"), estimatedValue: 2400 };
    const [task] = selectSummaryTasks([stale]);
    expect(task).toMatchObject({ reason: "rework", violations: [] });
    // 会社の開示額として確定していない行では選ばない。
    expect(selectSummaryTasks([{ ...stale, estimateValueSource: null }])).toEqual([]);
    const answer = (shortSummary: string) => planSummaryImport({ tasks: [task], currentRows: [stale],
      resultsText: JSON.stringify({ taskId: task.taskId, contractVersion: task.contractVersion, shortSummary, estimatedValue: null }) });
    expect(answer("架空カード 1セット(1,200円相当)").rejections).toMatchObject([{ reason: "summary_item", detail: "amount_mismatch" }]);
    expect(answer("架空カード 2セット(2,400円相当。1セットは300円相当×4枚)").updates).toHaveLength(1);
  });
});

describe("選定と取込", () => {
  it("品名の無い・取り違えた説明を作り直しに選び、正しい説明は選ばない", () => {
    expect(selectSummaryTasks([row(quo, "3,000円相当")])).toMatchObject([{ reason: "rework", violations: [] }]);
    expect(selectSummaryTasks([row(quo, "カタログギフト 3,000円相当")])).toMatchObject([{ reason: "rework" }]);
    expect(selectSummaryTasks([row(quo, "QUOカード 3,000円相当")])).toEqual([]);
  });
  it("品名か量が合わない結果は、数字が合っていてもはじく", () => {
    const rows = [row(quo, null)], tasks = selectSummaryTasks(rows);
    const plan = (shortSummary: string) => planSummaryImport({ tasks, currentRows: rows,
      resultsText: JSON.stringify({ taskId: tasks[0].taskId, contractVersion: SUMMARY_CONTRACT_VERSION, shortSummary, estimatedValue: 3000 }) });
    expect(plan("カタログギフト 3,000円相当")).toMatchObject({ updates: [], rejections: [{ reason: "summary_item", detail: "item_missing,item_ungrounded" }] });
    expect(plan("QUOカード")).toMatchObject({ updates: [], rejections: [{ reason: "summary_item", detail: "amount_missing" }] });
    expect(plan("QUOカード 3,000円相当")).toMatchObject({ updates: [{ shortSummary: "QUOカード 3,000円相当", estimatedValue: 3000 }], rejections: [] });
  });
  it("厳密判定が決めた券の額を、割引の粗いガードで落とさない", () => {
    const description = headedDescription("500円割引券", "1枚\n※1日1枚利用可能"), rows = [{ ...row(description, null), estimatedValue: 500 }], tasks = selectSummaryTasks(rows);
    const plan = (estimatedValue: number | null) => planSummaryImport({ tasks, currentRows: rows,
      resultsText: JSON.stringify({ taskId: tasks[0].taskId, contractVersion: SUMMARY_CONTRACT_VERSION, shortSummary: "500円割引券 1枚", estimatedValue }) });
    expect(plan(500)).toMatchObject({ updates: [{ estimatedValue: 500, estimateValueSource: "company" }], rejections: [], valueChanges: { toNull: 0 } });
    expect(plan(1000)).toMatchObject({ updates: [], rejections: [{ reason: "value_guard" }] });
  });
});
