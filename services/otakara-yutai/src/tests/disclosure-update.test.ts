/**
 * 会社の適時開示から優待を直近化する経路の検証。
 *
 * 固定したい契約:
 *   1. 開示の本文に無い引用・株数・月・数字を含む結果は、1 つでもあれば会社ごとはじく。
 *   2. まだ始まっていない変更・過ぎた 1 回限り・分割前の株数は行に入れない。
 *   3. いまの行と開示は、どれも必ず 1 回だけ扱いが決まる (黙って残さない・消さない)。
 *   4. 書き込みは 1 社ずつ原子的で、読んだ後に行が変わっていれば何も書かない。
 *   5. 画面は、適時開示を読んだ行を掲載サイトの情報と言わず、未反映の開示を反映済みと言わない。
 *   6. 有価証券報告書は、読んでいない適時開示があれば使わず、次に確認する日や廃止の根拠にしない。
 *   7. 題名に「優待」が無い開示も、本文で優待の変更を知らせていれば読む。
 *   8. 株式分割で株数だけが変わる行は、比率と日付を引用から読んで株数だけを書き換え、二重に読み替えない。
 *
 * 会社・開示・優待はすべて架空。1300 未満のコードは JPX に割り当てが無い。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { eq } from "drizzle-orm";
import { ROOT } from "../../../../src/shared/db/tests/source-scan.js";
import type { D1BatchStatement } from "../../../../src/shared/db/d1-http-client.js";
import { otakaraYutaiApp, renderBenefitFacts, renderYutaiDisclosures } from "../../app.js";
import type { AnnualReport } from "../../data-scripts/annual-reports.js";
import { snapshotStockPreimages } from "../../data-scripts/atomic-apply.js";
import {
  DISCLOSURE_CONTRACT_VERSION, disclosureTaskId, foldDocument, foldText, isQuoted, nextRecordDate, planDisclosureUpdate,
  type DisclosureResult, type DisclosureTask,
} from "../../data-scripts/disclosure-update.js";
import { headedDescription } from "../../data-scripts/estimated-value-guard.js";
import { YUTAI_GENRES } from "../../data-scripts/genres.js";
import { fetchYieldInputs } from "../../data-scripts/recompute-yields.js";
import { loadBenefits } from "../../data-scripts/benefit-publishing.js";
import { assertDisclosurePost, buildDisclosureBatch, loadAnnualReportTasks, loadDisclosureTasks, parseSince, planAll, reloadTasks, renderTaskForReading, tasksSince } from "../../data-scripts/update-from-disclosures.js";
import type { YutaiFullImportDb } from "../../data-scripts/yutai-full-import.js";
import { yutaiDisclosureReviews } from "../db/schema.js";
import { disclosureBaseline, disclosureReviewLabel, formatJapaneseDate, japanDate } from "../disclosure-review.js";
import { edinetDocumentUrl, parseListingBenefitFacts, parsePublicBenefitFacts } from "../public-facts.js";

const AS_OF = "2026-12-25";
const TEXT = "2026 年 12 月 7 日 架空商事株式会社 株主優待制度の変更に関するお知らせ " +
  "変更前 毎年３月末現在の株主名簿に記載された 100 株以上の株主様に QUO カード 1,000 円分 " +
  "変更後 200 株以上 QUO カード 3,000 円分 1,000 株以上 QUO カード 11,000 円分 半年以上継続保有の株主様を対象 " +
  "2027 年３月末日現在の株主名簿に記載された株主様から適用いたします。";
const OLD_DESCRIPTION = headedDescription("QUOカード", "1,000円相当");

function makeTask(over: Partial<DisclosureTask> = {}): DisclosureTask {
  const body = {
    stockCode: "1299",
    disclosures: [{ tdnetId: "9000001", title: "株主優待制度の変更に関するお知らせ", publishedAt: "2026-12-07T06:00:00.000Z",
      documentUrl: "https://www2.jpx.co.jp/disc/12990/140120261207000001.pdf", textSha256: "a".repeat(64), text: TEXT }],
    rows: [{ id: 11, genre: "quo-card", minShares: 100, recordMonth: 3, recordDate: null, description: OLD_DESCRIPTION, shortSummary: "QUOカード1,000円相当", estimatedValue: 1000 }],
    ...over,
  };
  return { taskId: disclosureTaskId(body), contractVersion: DISCLOSURE_CONTRACT_VERSION, asOf: AS_OF, since: disclosureBaseline().toISOString(), stockId: 1, stockName: "架空商事", previousText: null, related: [], ...body } as DisclosureTask;
}

type Add = DisclosureResult["add"][number];
const makeAdd = (over: Partial<Add> = {}): Add => ({
  tdnetId: "9000001", alsoTdnetIds: [], genre: "quo-card", heading: "QUOカード", minShares: 200, schedule: [{ from: "2027-03-31", once: false }],
  lines: ["QUOカード 3,000円分", "半年以上継続保有"], tierQuote: "200株以上 QUOカード 3,000円分", fromQuote: "2027年3月末日現在の株主名簿に記載",
  sharesValidFrom: null, shortSummary: "半年以上の継続保有でQUOカード3,000円分", ...over,
});
function makeResult(task: DisclosureTask, over: Partial<DisclosureResult> = {}): DisclosureResult {
  return {
    taskId: task.taskId, contractVersion: DISCLOSURE_CONTRACT_VERSION, stockCode: task.stockCode,
    reviews: [{ tdnetId: "9000001", outcome: "reflected", reason: "100株の1,000円分を200株の3,000円分へ変更", recheckOn: null }],
    keep: [], finish: [], remove: [{ id: 11, tdnetId: "9000001", quote: "変更後 200株以上" }], rescale: [], add: [makeAdd()], ...over,
  };
}
/** 不合格の理由を 1 本の文字列で返す。合格なら空文字。 */
function errorsOf(task: DisclosureTask, result: DisclosureResult, asOf = AS_OF): string {
  const outcome = planDisclosureUpdate(task, result, asOf);
  return outcome.ok ? "" : outcome.errors.join("\n");
}

describe("引用と日付の照合", () => {
  it("全角半角・空白・桁区切り・波線の違いだけを無視する", () => {
    expect(foldText("１，０００ 円\n分 200 株〜299 株")).toBe("1000円分200株~299株");
    expect(isQuoted(foldDocument(TEXT), "QUOカード 3,000円分")).toBe(true);
    expect(isQuoted(foldDocument(TEXT), "200株以上｜半年以上継続保有")).toBe(true);
    expect(isQuoted(foldDocument("保有株式数 1 0 0 株以上"), "100株以上")).toBe(true);
  });
  it("表の隣り合う欄の数字を、1つの数としてつなげて読まない", () => {
    const folded = foldDocument("400 株（4 単元） 2,000 4,000 500 株（5 単元） 2,500 5,000");
    expect(isQuoted(folded, "500 株（5 単元） 2,500")).toBe(true);
    expect(isQuoted(folded, "4,000 500 株")).toBe(true);
    expect(isQuoted(folded, "000 500 株")).toBe(false);
    expect(isQuoted(folded, "2,500 5")).toBe(false);
  });
  it("数字の途中からの一致や、片方だけ実在する引用を認めない", () => {
    const folded = foldDocument("優待券 11,000円分");
    expect(isQuoted(folded, "11,000円分")).toBe(true);
    expect(isQuoted(folded, "1,000円分")).toBe(false);
    expect(isQuoted(foldDocument("保有 1000"), "保有 100")).toBe(false);
    expect(isQuoted(folded, "優待券｜割引券")).toBe(false);
    expect(isQuoted(folded, "優待券｜")).toBe(false);
  });
  it("次の基準日は作業日以後の最初の同じ月日。月末はその年の月末に合わせる", () => {
    expect(nextRecordDate("2027-03-31", AS_OF)).toBe("2027-03-31");
    expect(nextRecordDate("2024-12-31", AS_OF)).toBe("2026-12-31");
    expect(nextRecordDate("2026-12-20", AS_OF)).toBe("2027-12-20");
    expect(nextRecordDate("2027-02-28", "2027-03-01")).toBe("2028-02-29");
    expect(nextRecordDate("2027-02-28", "2028-02-29")).toBe("2028-02-29");
  });
});

describe("結果の検証", () => {
  const task = makeTask();

  it("本文と合う変更は、古い行を消して新しい行を足す計画になる", () => {
    const outcome = planDisclosureUpdate(task, makeResult(task, { add: [makeAdd(), makeAdd({ minShares: 1000, lines: ["QUOカード 11,000円分", "半年以上継続保有"],
      tierQuote: "1,000株以上 QUOカード 11,000円分", shortSummary: "半年以上の継続保有でQUOカード11,000円分" })] }), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    expect(outcome.plan).toMatchObject({ stockId: 1, removeIds: [11], finish: [], notes: [] });
    expect(outcome.plan.inserts.map((r) => [r.minShares, r.recordMonth, r.recordDate, r.estimatedValue])).toEqual([[200, 3, null, 3000], [1000, 3, null, 11000]]);
    const [row] = outcome.plan.inserts;
    expect(row.description).toBe(headedDescription("QUOカード", "QUOカード 3,000円分\n半年以上継続保有"));
    expect(row.publicFacts).toMatchObject({ version: 8, holding: true, holdingPeriods: ["半年以上"], qualifiedAmount: 3000,
      source: { kind: "tdnet_disclosure", tdnetId: "9000001", documentUrl: task.disclosures[0].documentUrl } });
    expect(outcome.plan.reviews).toEqual([{ tdnetId: "9000001", textSha256: "a".repeat(64), outcome: "reflected", reason: "100株の1,000円分を200株の3,000円分へ変更", recheckOn: null }]);
  });

  it.each([
    ["見出し", { heading: "ギフトカード" }, "見出しが開示の本文にありません"],
    ["内容", { lines: ["QUOカード 5,000円分"], shortSummary: "QUOカード5,000円分" }, "本文に無い行です"],
    ["株数の対応", { tierQuote: "300株以上 QUOカード 3,000円分" }, "tierQuote が開示の本文にありません"],
    ["時期", { fromQuote: "2026年9月末日現在" }, "fromQuote が開示の本文にありません"],
    ["株数", { minShares: 300 }, "300株 が開示の本文にありません"],
    ["権利月", { schedule: [{ from: "2027-09-30", once: false }] }, "9月 が開示の本文にありません"],
    ["要約の数字", { shortSummary: "半年以上の継続保有でQUOカード3万円分" }, "要約の数字か単位が lines にありません"],
    ["要約の条件", { shortSummary: "QUOカード3,000円分" }, "要約の条件 (選択・保有・抽選・申込) が lines と合いません"],
    ["要約の文体", { shortSummary: "半年以上の継続保有でQUOカード3,000円分がもらえます。" }, "要約の書き方"],
    ["要約の品名の抜け", { shortSummary: "半年以上の継続保有で3,000円分" }, "要約の品名か量が見出し・lines と合いません: item_missing"],
    ["要約の品名の取り違え", { shortSummary: "半年以上の継続保有でカタログギフト3,000円分" }, "item_ungrounded"],
    ["分割後の株数", { sharesValidFrom: "2027-01-01" }, "分割・併合の後のものです"],
  ] as [string, Partial<Add>, string][])("本文に無い・決まりに反する%sは会社ごとはじく", (_label, over, message) => {
    expect(errorsOf(task, makeResult(task, { add: [makeAdd(over)] }))).toContain(message);
  });

  it("株数の範囲の下の数、表の隣の数字に続く株数、ptの単位を読む", () => {
    const table = makeTask({ disclosures: [{ ...task.disclosures[0], text: "2027 年 3 月末日を基準日とします。 保有株式数 進呈ポイント数 100～299 株 1,000pt 2,000 300 株以上 3,000 ポイント" }] });
    const points = (minShares: number, line: string) => makeAdd({ genre: "point", heading: "進呈ポイント数", minShares, lines: [line], tierQuote: line, fromQuote: "2027年3月末日を基準日",
      shortSummary: `交換用の${line.includes("1,000") ? "1,000" : "3,000"}ポイント` });
    const outcome = planDisclosureUpdate(table, makeResult(table, { remove: [{ id: 11, tdnetId: "9000001", quote: "基準日とします" }],
      add: [points(100, "100～299 株 1,000pt"), points(300, "300 株以上 3,000 ポイント")] }), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    expect(outcome.plan.inserts.map((r) => [r.minShares, r.shortSummary])).toEqual([[100, "交換用の1,000ポイント"], [300, "交換用の3,000ポイント"]]);
    expect(outcome.plan.inserts[0].description).toContain("1,000ポイント");
    expect(errorsOf(table, makeResult(table, { add: [points(200, "100～299 株 1,000pt")] }))).toContain("200株 が開示の本文にありません");
  });

  it("単位や金額の意味が表の見出しにだけある数字は、見出しと本文で確かめられるときだけ添えられる", () => {
    const table = makeTask({ disclosures: [{ ...task.disclosures[0], text: "2027 年３月末日 単位：ポイント 200 株以上 2,000 4,000 QUO カード贈呈額 300 株以上 5,000 円 優待券 400 株以上 ２枚（1,000 円） 割引 500 株以上 700 円" }] });
    const plan = (over: Partial<Add>) => planDisclosureUpdate(table, makeResult(table, { remove: [{ id: 11, tdnetId: "9000001", quote: "200株以上" }],
      add: [makeAdd({ tierQuote: "200株以上", fromQuote: "2027年3月末日", ...over })] }), AS_OF);
    const rowOf = (over: Partial<Add>) => { const r = plan(over); if (!r.ok) throw new Error(r.errors.join("\n")); return r.plan; };
    const points = rowOf({ genre: "point", heading: "ポイント", lines: ["200株以上 2,000［ポイント］"], shortSummary: "2,000ポイントを進呈" });
    expect(points.inserts[0].description).toContain("200株以上 2,000ポイント");
    expect(points.notes).toEqual([expect.stringContaining("「ポイント」を添えています")]);
    expect(rowOf({ minShares: 300, lines: ["QUOカード贈呈額｜5,000円［分］"], shortSummary: "QUOカード5,000円分" }).inserts[0]).toMatchObject({ estimatedValue: 5000 });
    expect(rowOf({ minShares: 400, heading: "優待券", lines: ["２枚（1,000円［分］）"], shortSummary: "優待券2枚（1,000円分）" }).inserts[0]).toMatchObject({ estimatedValue: 1000 });
    const errors = (over: Partial<Add>) => { const r = plan(over); return r.ok ? "" : r.errors.join("\n"); };
    expect(errors({ lines: ["2,000［マイル］"], shortSummary: "2,000マイル" })).toContain("添えた「マイル」を開示の表で確かめられません");
    expect(errors({ minShares: 500, lines: ["割引｜700円［分］"], shortSummary: "700円分の割引" })).toContain("添えた「分」を開示の表で確かめられません");
    expect(errors({ lines: ["QUOカード贈呈額｜6,000円［分］"], shortSummary: "QUOカード6,000円分" })).toContain("本文に無い行です");
  });
  it("株数を書かない変更は、同じ開示で置き換える行の株数だけを引き継ぐ", () => {
    const silent = makeTask({ disclosures: [{ ...task.disclosures[0], text: "2027 年３月末日の株主様から、QUO カードを 1,000 円分から 2,000 円分に変更いたします。" }] });
    const over = { minShares: 100, lines: ["QUOカード｜2,000円分"], tierQuote: "1,000円分から2,000円分に変更", fromQuote: "2027年3月末日", shortSummary: "QUOカード2,000円分" };
    const remove = [{ id: 11, tdnetId: "9000001", quote: "1,000円分から2,000円分に変更" }];
    const outcome = planDisclosureUpdate(silent, makeResult(silent, { remove, add: [makeAdd(over)] }), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    expect(outcome.plan.inserts[0]).toMatchObject({ minShares: 100, estimatedValue: 2000 });
    expect(outcome.plan.notes).toEqual([expect.stringContaining("置き換える行の 100株 を引き継いでいます")]);
    expect(errorsOf(silent, makeResult(silent, { remove, add: [makeAdd({ ...over, minShares: 200 })] }))).toContain("200株 が開示の本文にありません");
    expect(errorsOf(silent, makeResult(silent, { remove: [], keep: [11], add: [makeAdd(over)] }))).toContain("100株 が開示の本文にありません");
  });
  it("見出しの品名で決まる分野は規則に揃えて知らせ、決まらなければ読み手の答えを使う", () => {
    const planOf = (over: Partial<Add>) => {
      const outcome = planDisclosureUpdate(task, makeResult(task, { add: [makeAdd(over)] }), AS_OF);
      if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
      return [outcome.plan.inserts[0].genre, outcome.plan.notes];
    };
    expect(planOf({ genre: "gift-card" })).toEqual(["quo-card", [expect.stringContaining("分野は見出しの品名から gift-card ではなく quo-card に")]]);
    expect(planOf({ genre: "gift-card", heading: "株主優待" })).toEqual(["gift-card", []]);
  });
  it("次の基準日より後に始まる変更は入れず、過ぎた1回限りも入れない", () => {
    expect(errorsOf(task, makeResult(task, { add: [makeAdd({ schedule: [{ from: "2028-03-31", once: false }] })] }))).toContain("まだ始まっていません");
    expect(errorsOf(task, makeResult(task, { add: [makeAdd({ schedule: [{ from: "2026-03-31", once: true }] })] }))).toContain("過ぎた 1 回限り");
    const past = planDisclosureUpdate(task, makeResult(task, { add: [makeAdd({ schedule: [{ from: "2026-03-31", once: false }] })] }), AS_OF);
    expect(past.ok && past.plan.inserts[0].recordDate).toBe(null);
    expect(past.ok && past.plan.notes.join()).toContain("年月が本文にそのままの形で見つかりません");
  });

  it("これからの1回限りは、その日付の行になる", () => {
    const outcome = planDisclosureUpdate(task, makeResult(task, { keep: [11], remove: [], add: [makeAdd({ schedule: [{ from: "2027-03-31", once: true }] })] }), AS_OF);
    expect(outcome.ok && outcome.plan.inserts.map((r) => [r.recordMonth, r.recordDate])).toEqual([[3, "2027-03-31"]]);
  });

  it("いまの行と開示は、どれも1回だけ扱いを決める", () => {
    expect(errorsOf(task, makeResult(task, { remove: [] }))).toContain("今の行 11");
    expect(errorsOf(task, makeResult(task, { keep: [11] }))).toContain("今の行 11");
    expect(errorsOf(task, makeResult(task, { keep: [99], remove: [] }))).toContain("今の行 11");
    expect(errorsOf(task, makeResult(task, { reviews: [] }))).toContain("9000001 を 1 回ずつ");
  });

  it("扱いと行の変更が食い違う結果をはじく", () => {
    const review = (outcome: DisclosureResult["reviews"][number]["outcome"], recheckOn: string | null) => [{ tdnetId: "9000001", outcome, reason: "理由", recheckOn }];
    const untouched = { keep: [11], remove: [], add: [] };
    expect(errorsOf(task, makeResult(task, { ...untouched }))).toContain("根拠にした finish / remove / rescale / add がありません");
    expect(errorsOf(task, makeResult(task, { reviews: review("no_change", null) }))).toContain("行を変えています");
    expect(errorsOf(task, makeResult(task, { ...untouched, reviews: review("held", null) }))).toContain("recheckOn) が必要です");
    expect(errorsOf(task, makeResult(task, { ...untouched, reviews: review("held", AS_OF) }))).toContain("より後ではありません");
    expect(errorsOf(task, makeResult(task, { ...untouched, reviews: review("held", "2030-01-01") }))).toContain("先すぎます");
    expect(errorsOf(task, makeResult(task, { ...untouched, reviews: review("no_change", "2027-04-01") }))).toContain("no_change に recheckOn");
    expect(errorsOf(task, makeResult(task, { ...untouched, reviews: review("held", "2027-04-01") }))).toBe("");
    const already = planDisclosureUpdate(task, makeResult(task, { ...untouched, reviews: review("already", null) }), AS_OF);
    expect(already.ok && already.plan.reviews[0].outcome).toBe("reflected");
  });

  it("廃止は、最後の基準日の行だけを1回限りにして、その後に確認し直す", () => {
    const finish = (over: Partial<DisclosureResult["finish"][number]> = {}) => ({ remove: [], add: [], finish: [{ id: 11, lastRecordDate: "2027-03-31", tdnetId: "9000001", quote: "2027年3月末日現在の株主名簿", ...over }] });
    const recheck = (recheckOn: string | null) => ({ reviews: [{ tdnetId: "9000001", outcome: "reflected" as const, reason: "2027年3月末で廃止", recheckOn }] });
    const outcome = planDisclosureUpdate(task, makeResult(task, { ...finish(), ...recheck("2027-04-01") }), AS_OF);
    expect(outcome.ok && outcome.plan.finish).toEqual([{ id: 11, recordDate: "2027-03-31" }]);
    expect(errorsOf(task, makeResult(task, { ...finish(), ...recheck(null) }))).toContain("recheckOn は最後の基準日より後");
    expect(errorsOf(task, makeResult(task, { ...finish({ lastRecordDate: "2027-09-30" }), ...recheck("2027-10-01") }))).toContain("権利月 3 月と最後の基準日が合いません");
    expect(errorsOf(task, makeResult(task, { ...finish({ lastRecordDate: "2026-03-31" }), ...recheck("2027-04-01") }))).toContain("remove にしてください");
    expect(errorsOf(task, makeResult(task, { ...finish({ lastRecordDate: "2028-03-31" }), ...recheck("2028-04-01") }))).toContain("held にしてください");
    expect(errorsOf(task, makeResult(task, { ...finish({ quote: "廃止いたします" }), ...recheck("2027-04-01") }))).toContain("引用が開示の本文にありません");
  });

  it("版・番号の違う結果、同じ行の重複、残す行と同じ内容をはじく", () => {
    expect(errorsOf(task, makeResult(task, { taskId: "0".repeat(16) }))).toContain("作業の番号か銘柄コードが違います");
    expect(errorsOf(task, makeResult(task, { contractVersion: "2026-01-01.1" }))).toContain("仕様の版が違います");
    expect(errorsOf(task, makeResult(task, { add: [makeAdd(), makeAdd()] }))).toContain("同じ行が 2 回あります");
    const same = makeTask({ rows: [{ ...task.rows[0], description: headedDescription("QUOカード", "QUOカード 3,000円分\n半年以上継続保有") }] });
    expect(errorsOf(same, makeResult(same, { keep: [11], remove: [] }))).toContain("残す行と同じ内容です");
  });
});

describe("前の発表と合わせて読む", () => {
  const source = makeTask().disclosures[0];
  const task = makeTask({ disclosures: [
    { ...source, text: "株主優待制度の変更に関するお知らせ 2027 年３月末日の基準日から、200 株以上を半年以上継続保有の株主様へ QUO カードを贈呈します。" },
    { ...source, tdnetId: "9000002", textSha256: "b".repeat(64), text: "株主優待の額の決定に関するお知らせ 贈呈する QUO カード 3,000 円分を決定しました。" }] });
  const both = [["9000001", "条件を変更"], ["9000002", "額を決定"]].map(([tdnetId, reason]) => ({ tdnetId, outcome: "reflected" as const, reason, recheckOn: null }));
  const add = (over: Partial<Add> = {}) => makeAdd({ tdnetId: "9000002", alsoTdnetIds: ["9000001"], tierQuote: "200株以上｜3,000円分", fromQuote: "2027年3月末日の基準日", ...over });
  const result = (over: Partial<Add> = {}, reviews: DisclosureResult["reviews"] = both) => makeResult(task, { reviews, remove: [{ id: 11, tdnetId: "9000001", quote: "200株以上" }], add: [add(over)] });

  it("後の発表が書き直していない条件を、前の発表から引用できる。出典は後の発表にする", () => {
    const outcome = planDisclosureUpdate(task, result(), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    expect(outcome.plan.inserts).toMatchObject([{ minShares: 200, estimatedValue: 3000, publicFacts: { source: { tdnetId: "9000002", textSha256: "b".repeat(64) } } }]);
  });
  it("添えていない発表の文や、どちらにも無い文は引用できない", () => {
    expect(errorsOf(task, result({ alsoTdnetIds: [] }))).toContain("本文に無い行です: 半年以上継続保有");
    expect(errorsOf(task, result({ alsoTdnetIds: [] }))).toContain("200株 が開示の本文にありません");
    expect(errorsOf(task, result({ lines: ["QUOカード 5,000円分"], shortSummary: "QUOカード5,000円分" }))).toContain("本文に無い行です: QUOカード 5,000円分");
    for (const alsoTdnetIds of [["9000002"], ["9999999"], ["9000001", "9000001"]]) expect(errorsOf(task, result({ alsoTdnetIds }))).toContain("根拠の開示が無いか、同じ開示が 2 回あります");
  });
  it("添えた発表も、行に反映した扱いにする", () => {
    expect(errorsOf(task, result({}, [{ ...both[0], outcome: "no_change" }, both[1]]))).toContain("開示 9000001: no_change なのに、この開示を根拠に行を変えています");
  });
});

const SPLIT_TEXT = "株主優待制度の変更に関するお知らせ 2026 年 10 月 1 日を効力発生日とする株式分割（当社普通株式１株につき 3 株の割合をもって分割）に伴い、" +
  "2027 年３月末日の基準日から 100 株（分割後は 300 株）以上の株主様を対象とします。なお、分割に伴う変更のため実質的な変更はございません。";
const SPLIT = { splitQuote: "2026年10月1日を効力発生日とする株式分割（当社普通株式1株につき3株の割合をもって分割）", sameQuote: "実質的な変更はございません" };

describe("株式分割で株数だけが変わる行", () => {
  const [row] = makeTask().rows;
  const task = makeTask({ disclosures: [{ ...makeTask().disclosures[0], text: SPLIT_TEXT }], rows: [row, { ...row, id: 12, recordMonth: 9 }, { ...row, id: 13, minShares: 1000, description: headedDescription("QUOカード", "5,000円相当"), shortSummary: "QUOカード5,000円相当", estimatedValue: 5000 }] });
  const rescale = (over: Partial<DisclosureResult["rescale"][number]> = {}) => ({ keep: [], remove: [], add: [], rescale: [{ ids: [11, 12, 13], tdnetId: "9000001", ...SPLIT, ...over }] });
  const errorsWith = (body: Partial<DisclosureTask>, over: Parameters<typeof rescale>[0] = {}) => {
    const changed = makeTask({ disclosures: task.disclosures, rows: task.rows, ...body });
    return errorsOf(changed, makeResult(changed, rescale(over)));
  };
  const withText = (text: string) => ({ disclosures: [{ ...task.disclosures[0], text }] });

  it("比率を引用から読み、株数だけを書き換える計画にする", () => {
    const outcome = planDisclosureUpdate(task, makeResult(task, rescale()), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    expect(outcome.plan).toMatchObject({ removeIds: [], finish: [], inserts: [], rescale: [{ id: 11, minShares: 300 }, { id: 12, minShares: 300 }, { id: 13, minShares: 3000 }] });
    expect(outcome.plan.notes).toEqual(["株数を読み替える行 11, 12, 13: 株数を 3 倍にします (2026-10-01 の分割)"]);
    expect(errorsWith(withText(SPLIT_TEXT.replace("2026 年 10 月 1 日を効力発生日", "効力発生日 2026 年 10 月 1 日")), { splitQuote: "効力発生日 2026年10月1日｜1株につき3株の割合" })).toBe("");
  });

  it.each([
    ["本文に無い比率", {}, { splitQuote: "2026年10月1日を効力発生日とする株式分割（当社普通株式1株につき5株の割合" }, "splitQuote が開示の本文にありません"],
    ["比率の無い引用", {}, { splitQuote: "2026年10月1日を効力発生日とする株式分割" }, "splitQuote から 1 つに決まりません"],
    ["効力発生日の無い引用", {}, { splitQuote: "当社普通株式1株につき3株の割合" }, "splitQuote から 1 つに決まりません"],
    ["内容も変わる分割", {}, { sameQuote: "100株（分割後は300株）以上の株主様" }, "実質的な変更が無いと書いた箇所"],
    ["本文に無い「変更は無い」", {}, { sameQuote: "実質的な変更はありません" }, "実質的な変更が無いと書いた箇所"],
    ["これから効力が生じる分割", withText(SPLIT_TEXT.replace("2026 年 10 月 1 日", "2027 年 1 月 1 日")), { splitQuote: SPLIT.splitQuote.replace("2026年10月1日", "2027年1月1日") }, "分割は 2027-01-01 からです"],
    ["すでに分割後の株数の行", { rows: task.rows.map((r) => ({ ...r, minShares: r.minShares * 3 })) }, {}, "分割前の 300株 と分割後の 900株"],
    ["1回限りの行", { rows: [{ ...task.rows[0], recordDate: "2027-03-31" }, ...task.rows.slice(1)] }, {}, "行 11 は 1 回限りの優待です"],
    ["要約に株数がある行", { rows: [{ ...task.rows[0], shortSummary: "100株以上でQUOカード1,000円相当" }, ...task.rows.slice(1)] }, {}, "行 11 の要約に分割前の株数があります"],
    ["無い行", { rows: task.rows.slice(0, 2) }, {}, "行か開示がありません"],
    ["無い開示", {}, { tdnetId: "9999999" }, "行か開示がありません"],
  ] as [string, Partial<DisclosureTask>, Parameters<typeof rescale>[0], string][])("%sは読み替えない", (_label, body, over, message) => {
    expect(errorsWith(body, over)).toContain(message);
  });

  it("行は1回だけ扱い、開示は反映した扱いにする", () => {
    expect(errorsOf(task, makeResult(task, { ...rescale(), keep: [11] }))).toContain("rescale のどれか 1 つに入れてください");
    expect(errorsOf(task, makeResult(task, { ...rescale(), reviews: [{ tdnetId: "9000001", outcome: "no_change", reason: "理由", recheckOn: null }] }))).toContain("行を変えています");
  });

  it("「100株につき」のように株数で額が決まる行は、読み替えずに作り直してもらう", () => {
    const perShares = { ...row, description: headedDescription("QUOカード", "100株につき1,000円分"), shortSummary: "QUOカード1,000円分" };
    expect(errorsWith({ rows: [perShares] }, { ids: [11] })).toContain("行 11 は株数を変えると金額の読み方が変わります");
  });
});

const REPORT_ID = "S1000001";
const REPORT_TEXT = "株主に対する特典 毎年３月31日現在の株主名簿に記載された株主に対し、次のとおり贈呈する。 200株以上 QUOカード 3,000円分 (注) 半年以上継続保有の株主を対象とする。";
const REPORT_SOURCE = { tdnetId: REPORT_ID, title: "有価証券報告書（2026-03-31 期）の「株主に対する特典」", publishedAt: "2026-06-25T06:00:00.000Z",
  documentUrl: "https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?S1000001,,", textSha256: "b".repeat(64), text: REPORT_TEXT };
/** 有価証券報告書を根拠に、100株の行を200株の行へ直す結果。 */
const fromReport = (task: DisclosureTask, over: Partial<DisclosureResult> = {}) => makeResult(task, {
  reviews: [{ tdnetId: REPORT_ID, outcome: "reflected", reason: "200株以上に3,000円分", recheckOn: null }],
  remove: [{ id: 11, tdnetId: REPORT_ID, quote: "200株以上" }],
  add: [makeAdd({ tdnetId: REPORT_ID, fromQuote: "毎年3月31日現在の株主名簿に記載" })], ...over });

describe("有価証券報告書を根拠にした結果の検証", () => {
  const task = makeTask({ disclosures: [REPORT_SOURCE] });

  it("出典を有価証券報告書として行を作り、毎年の基準日には年の確認を求めない", () => {
    const outcome = planDisclosureUpdate(task, fromReport(task), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    expect(outcome.plan.inserts[0].publicFacts.source).toEqual({ kind: "edinet_annual_report", docId: REPORT_ID, publishedAt: REPORT_SOURCE.publishedAt,
      documentUrl: REPORT_SOURCE.documentUrl, textSha256: "b".repeat(64) });
    expect(outcome.plan.notes).toEqual([]);
    expect(outcome.plan.reviews.map((r) => [r.tdnetId, r.outcome])).toEqual([[REPORT_ID, "reflected"]]);
  });

  it("保留・次の確認日・最後の基準日の根拠には使えず、代わりの行なしで消すときは知らせる", () => {
    const review = (outcome: "held" | "already", recheckOn: string | null) => fromReport(task, { keep: [11], remove: [], add: [], reviews: [{ tdnetId: REPORT_ID, outcome, reason: "理由", recheckOn }] });
    expect(errorsOf(task, review("already", null))).toBe("");
    expect(errorsOf(task, review("already", "2027-04-01"))).toContain("held にできず、recheckOn も付けません");
    expect(errorsOf(task, review("held", "2027-04-01"))).toContain("held にできず、recheckOn も付けません");
    expect(errorsOf(task, fromReport(task, { remove: [], add: [], finish: [{ id: 11, lastRecordDate: "2027-03-31", tdnetId: REPORT_ID, quote: "200株以上" }] }))).toContain("廃止の発表を読んでください");
    const removal = planDisclosureUpdate(task, fromReport(task, { add: [] }), AS_OF);
    expect(removal.ok && removal.plan.notes).toEqual(["消す行 11: 有価証券報告書だけを根拠に、代わりの行なしで消します"]);
  });
});

// ---- D1 と画面 (drizzle/d1 の全マイグレーションを流したローカル SQLite) ----

const PUBDATE = Date.parse("2026-12-07T06:00:00.000Z") / 1000;
const documentUrl = (n: number) => `https://webapi.yanoshin.jp/rd.php?https://www.release.tdnet.info/inbs/14012026120700000${n}.pdf`;
let sqlite: DatabaseSync, db: YutaiFullImportDb;

/** 開示 1 件を入れる。本文が無い開示は text を渡さない。 */
function insertDisclosure(id: number, stockId: number, code: string, title: string, text?: string, pubdate = PUBDATE): void {
  sqlite.prepare("INSERT INTO ir_disclosures (id, stock_id, tdnet_id, company_code, company_name, title, pubdate, document_url, tags) VALUES (?, ?, ?, ?, '架空', ?, ?, ?, '[]')")
    .run(id, stockId, String(9000000 + id), `${code}0`, title, pubdate, documentUrl(id));
  if (text !== undefined) sqlite.prepare("INSERT INTO ir_disclosure_texts (disclosure_id, tdnet_id, text, char_count) VALUES (?, ?, ?, ?)").run(id, String(9000000 + id), text, text.length);
}

/** D1 REST の batch と同じく、1 文でも失敗したら全体を取り消す。 */
async function sendAtomically(statements: readonly D1BatchStatement[]): Promise<void> {
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    for (const s of statements) sqlite.prepare(s.sql).run(...(s.params as (null | number | string)[]));
    sqlite.exec("COMMIT");
  } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
}

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  const dir = join(ROOT, "drizzle", "d1");
  for (const file of readdirSync(dir).filter((n) => /^\d{4}_.*\.sql$/.test(n)).sort()) {
    for (const stmt of readFileSync(join(dir, file), "utf-8").split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
  }
  const stock = sqlite.prepare("INSERT INTO core_stocks (id, code, name, market, is_active, is_yutai, instrument_type) VALUES (?, ?, ?, '架空市場', ?, ?, ?)");
  stock.run(1, "1299", "架空商事", 1, 1, "equity");
  stock.run(2, "1298", "架空工業", 1, 0, "equity");
  stock.run(3, "1297", "架空ファンド", 1, 0, "reit_fund");
  stock.run(4, "1296", "架空物産", 0, 0, "equity");
  const genre = sqlite.prepare("INSERT INTO yutai_genres (id, name, slug, description) VALUES (?, ?, ?, ?)");
  YUTAI_GENRES.forEach((g, i) => genre.run(i + 1, g.name, g.slug, g.description));
  sqlite.prepare("INSERT INTO yutai_benefits (id, stock_id, genre_id, description, short_summary, min_shares, record_month, estimated_value, estimate_value_source, created_at, updated_at) VALUES (11, 1, ?, ?, 'QUOカード1,000円相当', 100, 3, 1000, 'company', 1700000000, 1700000000)")
    .run(YUTAI_GENRES.findIndex((g) => g.slug === "quo-card") + 1, OLD_DESCRIPTION);
  db = drizzle(async (sql, params, method) => {
    const stmt = sqlite.prepare(sql), bind = params as (null | number | string)[];
    if (method === "run") { stmt.run(...bind); return { rows: [] }; }
    const rows = (stmt.all(...bind) as Record<string, unknown>[]).map((o) => Object.values(o));
    return { rows: method === "get" ? (rows[0] ?? []) : rows };
  }) as unknown as YutaiFullImportDb;
});
afterEach(() => sqlite.close());

describe("読む対象の選び方", () => {
  it("まだ読んでいない開示と、確認し直す日が来た開示だけを会社ごとに出す", async () => {
    insertDisclosure(1, 1, "1299", "株主優待制度の変更に関するお知らせ", TEXT);
    insertDisclosure(2, 2, "1298", "株主優待制度の新設に関するお知らせ", TEXT);
    insertDisclosure(3, 1, "1299", "業績予想の修正に関するお知らせ", TEXT);
    insertDisclosure(4, 1, "1299", "公開買付けの開始に関するお知らせ", TEXT);
    insertDisclosure(5, 3, "1297", "投資主優待に関するお知らせ", TEXT);
    insertDisclosure(6, 4, "1296", "株主優待制度の廃止に関するお知らせ", TEXT);
    insertDisclosure(7, 2, "1298", "昔の株主優待のお知らせ", TEXT, Date.parse("2026-09-30T14:59:59.000Z") / 1000);
    const { tasks, missingText } = await loadDisclosureTasks(db, AS_OF);
    expect(missingText).toEqual([]);
    expect(tasks.map((t) => [t.stockCode, t.disclosures.map((d) => d.tdnetId), t.rows.map((r) => r.id)])).toEqual([["1298", ["9000002"], []], ["1299", ["9000001"], [11]]]);
    expect(tasks[1].related.map((r) => r.title)).toEqual(["公開買付けの開始に関するお知らせ"]);
    expect(tasks[1].disclosures[0].documentUrl).toBe("https://www2.jpx.co.jp/disc/12990/140120261207000001.pdf");
    const page = renderTaskForReading(tasks[1]);
    expect(page).toContain(`taskId: ${tasks[1].taskId}`);
    expect(page).toContain("id 11 | quo-card | 100株 | 3月 | 額 1000");
    expect(page).toContain(TEXT);

    const review = sqlite.prepare("INSERT INTO yutai_disclosure_reviews (tdnet_id, stock_id, text_sha256, outcome, reason, recheck_on, contract_version) VALUES (?, ?, 'x', ?, '理由', ?, 'v')");
    review.run("9000001", 1, "held", "2026-12-26");
    review.run("9000002", 2, "no_change", null);
    expect((await loadDisclosureTasks(db, AS_OF)).tasks).toEqual([]);
    expect((await loadDisclosureTasks(db, "2026-12-26")).tasks.map((t) => t.stockCode)).toEqual(["1299"]);
  });

  it("起点より前の開示は、会社と日付を指定したときだけ読み、同じ範囲で読み直せる", async () => {
    const at = (time: string) => Date.parse(time) / 1000;
    insertDisclosure(1, 1, "1299", "株式分割および株主優待制度の変更に関するお知らせ", TEXT, at("2026-08-31T06:00:00.000Z"));
    insertDisclosure(2, 2, "1298", "株主優待制度の変更に関するお知らせ", TEXT, at("2026-08-31T06:00:00.000Z"));
    insertDisclosure(3, 1, "1299", "株式分割に関するお知らせ", TEXT, at("2026-08-30T15:00:00.000Z"));
    insertDisclosure(4, 1, "1299", "昔の株主優待のお知らせ", TEXT, at("2026-08-30T14:59:59.000Z"));
    expect((await loadDisclosureTasks(db, AS_OF)).tasks).toEqual([]);
    const { tasks } = await loadDisclosureTasks(db, AS_OF, ["1299"], parseSince("2026-08-31", ["1299"]));
    expect(tasks.map((t) => [t.stockCode, t.disclosures.map((d) => d.tdnetId), t.related.map((r) => r.title)]))
      .toEqual([["1299", ["9000001"], ["株式分割に関するお知らせ"]]]);
    // 反映の直前は、書き出した作業から範囲を決めて読み直す。
    expect(tasksSince(tasks)).toEqual(parseSince("2026-08-31", ["1299"]));
    expect((await loadDisclosureTasks(db, AS_OF, ["1299"], tasksSince(tasks))).tasks.map((t) => t.taskId)).toEqual(tasks.map((t) => t.taskId));
    expect(() => tasksSince([...tasks, makeTask()])).toThrow("起点の違う作業");
    expect(parseSince(undefined, undefined)).toEqual(disclosureBaseline());
    expect(() => parseSince("2026-08-31", undefined)).toThrow("--codes");
    expect(() => parseSince("2026-02-30", ["1299"])).toThrow("実在する日付");
  });

  it("起点より前の開示でも、確認し直す日が来れば指定なしで読む", async () => {
    insertDisclosure(1, 1, "1299", "株式分割および株主優待制度の変更に関するお知らせ", TEXT, Date.parse("2026-09-24T06:00:00.000Z") / 1000);
    sqlite.exec("INSERT INTO yutai_disclosure_reviews (tdnet_id, stock_id, text_sha256, outcome, reason, recheck_on, contract_version) VALUES ('9000001', 1, 'x', 'held', '1月1日の分割後', '2027-01-01', 'v')");
    insertDisclosure(2, 1, "1299", "起点より前の、読んでいない株主優待のお知らせ", TEXT, Date.parse("2026-09-25T06:00:00.000Z") / 1000);
    expect((await loadDisclosureTasks(db, "2026-12-31")).tasks).toEqual([]);
    const { tasks } = await loadDisclosureTasks(db, "2027-01-01");
    expect(tasks.map((t) => t.disclosures.map((d) => d.tdnetId))).toEqual([["9000001"]]);
    // 確認し直す開示の公表日まで範囲を広げず、反映の直前にも同じ作業になる。
    expect((await loadDisclosureTasks(db, "2027-01-01", undefined, tasksSince(tasks))).tasks).toEqual(tasks);
  });

  it("題名に「優待」が無くても、本文で優待の変更を知らせる開示は読む対象に入れる", async () => {
    const CHANGE = "中間配当のお知らせ。株主優待制度は、2027 年３月末日の株主名簿の株主様から内容を変更いたします。", at = (time: string) => Date.parse(time) / 1000;
    insertDisclosure(1, 2, "1298", "剰余金の配当に関するお知らせ", CHANGE);
    insertDisclosure(2, 2, "1298", "2027年３月期 第２四半期決算短信〔日本基準〕（連結）", CHANGE);
    insertDisclosure(3, 2, "1298", "業績予想の修正に関するお知らせ", "株主優待引当金の計上により費用が増えました。");
    insertDisclosure(4, 2, "1298", "起点より前の配当のお知らせ", CHANGE, at("2026-09-30T14:59:59.000Z"));
    insertDisclosure(5, 1, "1299", "同じ日に題名で知らせた会社の、株式分割に関するお知らせ", CHANGE);
    insertDisclosure(6, 1, "1299", "株主優待制度の変更に関するお知らせ", TEXT);
    insertDisclosure(7, 4, "1296", "上場していない会社の配当のお知らせ", CHANGE);
    const idsOf = async (asOf = AS_OF, codes?: string[]) => (await loadDisclosureTasks(db, asOf, codes)).tasks.map((t) => [t.stockCode, t.disclosures.map((d) => d.tdnetId)]);
    expect(await idsOf()).toEqual([["1298", ["9000001"]], ["1299", ["9000006"]]]);
    expect(await idsOf(AS_OF, ["1299"])).toEqual([["1299", ["9000006"]]]);
    const [task] = (await loadDisclosureTasks(db, AS_OF, ["1298"])).tasks;
    expect(renderTaskForReading(task)).toContain("(題名に「優待」が無い開示。全文)");
    expect(renderTaskForReading({ ...task, disclosures: [{ ...task.disclosures[0], text: "あ".repeat(9_000) + CHANGE }] })).toContain("優待に触れている箇所とその前後だけ");

    // 有価証券報告書は、こちらも読み終えてから使う。
    expect(await loadAnnualReportTasks(db, [{ stockCode: "1298", docId: "S1000002", periodEnd: "2026-03-31", submittedAt: REPORT_SOURCE.publishedAt,
      sourceSha256: "c".repeat(64), text: REPORT_TEXT, previousText: null }], AS_OF, ["1298"])).toEqual({ tasks: [], unread: ["1298"] });

    // 読んだ開示は出さず、確認し直す日が来れば題名に関係なく戻す。
    sqlite.exec("INSERT INTO yutai_disclosure_reviews (tdnet_id, stock_id, text_sha256, outcome, reason, recheck_on, contract_version) VALUES ('9000001', 2, 'x', 'held', '3月末の後', '2027-04-01', 'v')");
    expect(await idsOf(AS_OF, ["1298"])).toEqual([]);
    expect(await idsOf("2027-04-01", ["1298"])).toEqual([["1298", ["9000001"]]]);
  });

  it("本文が無い開示がある会社は、読んだことにせず一覧に出す", async () => {
    insertDisclosure(1, 1, "1299", "株主優待制度の変更に関するお知らせ", TEXT);
    insertDisclosure(2, 1, "1299", "（訂正）株主優待制度の変更に関するお知らせ");
    const { tasks, missingText } = await loadDisclosureTasks(db, AS_OF);
    expect(tasks).toEqual([]);
    expect(missingText).toEqual([{ stockCode: "1299", tdnetId: "9000002", title: "（訂正）株主優待制度の変更に関するお知らせ" }]);
  });
});

describe("有価証券報告書を読む作業", () => {
  const REPORT: AnnualReport = { stockCode: "1299", docId: REPORT_ID, periodEnd: "2026-03-31", submittedAt: REPORT_SOURCE.publishedAt,
    sourceSha256: "c".repeat(64), text: REPORT_TEXT, previousText: "株主に対する特典 100株以上 QUOカード 1,000円分" };

  it("今の行・1期前の文・期末より後の発表の題名を添えて、会社ごとに出す", async () => {
    insertDisclosure(1, 1, "1299", "期末より前の株主優待のお知らせ", TEXT, Date.parse("2026-03-30T06:00:00.000Z") / 1000);
    insertDisclosure(2, 1, "1299", "株主優待制度の変更に関するお知らせ", TEXT, Date.parse("2026-08-07T06:00:00.000Z") / 1000);
    insertDisclosure(3, 1, "1299", "業績予想の修正に関するお知らせ", "通期の業績予想を修正いたします。");
    const { tasks, unread } = await loadAnnualReportTasks(db, [REPORT], AS_OF, ["1299"]);
    expect(unread).toEqual([]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ stockId: 1, stockName: "架空商事", previousText: REPORT.previousText, disclosures: [{ tdnetId: REPORT_ID, documentUrl: REPORT_SOURCE.documentUrl }] });
    expect(tasks[0].rows.map((r) => r.id)).toEqual([11]);
    expect(tasks[0].related.map((r) => r.title)).toEqual(["株主優待制度の変更に関するお知らせ"]);
    const page = renderTaskForReading(tasks[0]);
    expect(page).toContain("## 有価証券報告書 S1000001 (2026-06-25 提出)");
    expect(page).toContain("1 期前の有価証券報告書の同じ欄");
    expect(page).toContain("QUOカード 1,000円分");
  });

  it("まだ読んでいない適時開示がある会社は、そちらを先に読む", async () => {
    insertDisclosure(1, 1, "1299", "株主優待制度の変更に関するお知らせ", TEXT);
    expect(await loadAnnualReportTasks(db, [REPORT], AS_OF, ["1299"])).toEqual({ tasks: [], unread: ["1299"] });
    insertDisclosure(2, 2, "1298", "株主優待制度の新設に関するお知らせ");
    expect((await loadAnnualReportTasks(db, [REPORT, { ...REPORT, stockCode: "1298", docId: "S1000002" }], AS_OF, ["1298", "1299"])).unread).toEqual(["1298", "1299"]);
  });

  it("上場していない会社の報告書は止め、読む会社が無ければ何も出さない", async () => {
    await expect(loadAnnualReportTasks(db, [{ ...REPORT, stockCode: "1296" }], AS_OF, ["1296"])).rejects.toThrow("1296: 上場中の普通株ではありません");
    expect(await loadAnnualReportTasks(db, [REPORT], AS_OF)).toEqual({ tasks: [], unread: [] });
  });

  it("反映すると読んだ記録が残り、行が変わっていれば作り直しの番号が変わる", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yutai-reports-"));
    try {
      writeFileSync(join(dir, "reports.jsonl"), `${JSON.stringify(REPORT)}\n`);
      const { tasks } = await loadAnnualReportTasks(db, [REPORT], AS_OF, ["1299"]);
      expect(await reloadTasks(db, dir, tasks, AS_OF)).toEqual(tasks);
      const outcome = planDisclosureUpdate(tasks[0], fromReport(tasks[0]), AS_OF);
      if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
      const before = await loadBenefits(db, [1]), preimage = snapshotStockPreimages(await fetchYieldInputs(db, [1]), [1]).get(1)!;
      await sendAtomically(buildDisclosureBatch(db, outcome.plan, preimage, new Map(YUTAI_GENRES.map((g, i) => [g.slug, i + 1]))));
      const after = await loadBenefits(db, [1]);
      assertDisclosurePost([outcome.plan], before, after);
      expect(parsePublicBenefitFacts(after[0].publicFacts, "1299")).toMatchObject({ version: 8, source: { kind: "edinet_annual_report", docId: REPORT_ID } });
      expect(await db.select().from(yutaiDisclosureReviews)).toMatchObject([{ tdnetId: REPORT_ID, stockId: 1, outcome: "reflected", recheckOn: null }]);
      expect((await reloadTasks(db, dir, tasks, AS_OF))[0].taskId).not.toBe(tasks[0].taskId);
      const later = { ...REPORT, submittedAt: "2027-06-25T06:00:00.000Z" };
      expect((await loadAnnualReportTasks(db, [later], "2027-07-01")).tasks).toEqual([]);
      expect((await loadAnnualReportTasks(db, [{ ...later, docId: "S1000003" }], "2027-07-01")).tasks).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("反映", () => {
  /** 作業を読み、計画と書き込みの束を作る。 */
  async function prepare(over: (task: DisclosureTask) => Partial<DisclosureResult> = () => ({})) {
    const [task] = (await loadDisclosureTasks(db, AS_OF)).tasks;
    const outcome = planDisclosureUpdate(task, makeResult(task, over(task)), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    const genreIds = new Map(YUTAI_GENRES.map((g, i) => [g.slug, i + 1]));
    const preimage = snapshotStockPreimages(await fetchYieldInputs(db, [task.stockId]), [task.stockId]).get(task.stockId)!;
    return { plan: outcome.plan, statements: buildDisclosureBatch(db, outcome.plan, preimage, genreIds) };
  }
  const read = () => loadBenefits(db, [1]);

  it("行・優待の有無・読んだ記録を1回で書き、同じ開示を2度読まない", async () => {
    insertDisclosure(1, 1, "1299", "株主優待制度の変更に関するお知らせ", TEXT);
    const before = await read(), { plan, statements } = await prepare();
    await sendAtomically(statements);
    const after = await read();
    assertDisclosurePost([plan], before, after);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ stockId: 1, minShares: 200, recordMonth: 3, recordDate: null, estimatedValue: 3000, estimateValueSource: "company", shortSummary: "半年以上の継続保有でQUOカード3,000円分" });
    expect(parsePublicBenefitFacts(after[0].publicFacts, "1299")?.version).toBe(8);
    expect(() => parseListingBenefitFacts(after[0].publicFacts, "1299")).toThrow("会社の公表資料を出典とする行です");
    expect(await db.select().from(yutaiDisclosureReviews)).toMatchObject([{ tdnetId: "9000001", stockId: 1, outcome: "reflected", recheckOn: null, contractVersion: DISCLOSURE_CONTRACT_VERSION }]);
    expect((await loadDisclosureTasks(db, AS_OF)).tasks).toEqual([]);
    expect(() => assertDisclosurePost([plan], before, before)).toThrow("足した行が計画と一致しません");
  });

  it("優待が無くなった会社は優待の一覧から外れ、最後の基準日がある行は日付つきで残る", async () => {
    insertDisclosure(1, 1, "1299", "株主優待制度の廃止に関するお知らせ", TEXT);
    const before = await read();
    const last = await prepare(() => ({ remove: [], add: [], finish: [{ id: 11, lastRecordDate: "2027-03-31", tdnetId: "9000001", quote: "2027年3月末日現在の株主名簿" }],
      reviews: [{ tdnetId: "9000001", outcome: "reflected", reason: "2027年3月末で廃止", recheckOn: "2027-04-01" }] }));
    await sendAtomically(last.statements);
    assertDisclosurePost([last.plan], before, await read());
    expect((await read()).map((r) => [r.id, r.recordDate, r.description])).toEqual([[11, "2027-03-31", OLD_DESCRIPTION]]);
    const [task] = (await loadDisclosureTasks(db, "2027-04-01")).tasks;
    const removal = planDisclosureUpdate(task, makeResult(task, { add: [], remove: [{ id: 11, tdnetId: "9000001", quote: "2027年3月末日現在の株主名簿" }] }), "2027-04-01");
    if (!removal.ok) throw new Error(removal.errors.join("\n"));
    const preimage = snapshotStockPreimages(await fetchYieldInputs(db, [1]), [1]).get(1)!;
    await sendAtomically(buildDisclosureBatch(db, removal.plan, preimage, new Map()));
    expect(await read()).toEqual([]);
    expect(sqlite.prepare("SELECT is_yutai FROM core_stocks WHERE id = 1").get()).toEqual({ is_yutai: 0 });
  });

  it("読んだ後に行が変わっていたら、何も書かない", async () => {
    insertDisclosure(1, 1, "1299", "株主優待制度の変更に関するお知らせ", TEXT);
    const { statements } = await prepare();
    sqlite.exec("UPDATE yutai_benefits SET short_summary = '別の要約' WHERE id = 11");
    const before = await read();
    await expect(sendAtomically(statements)).rejects.toThrow();
    expect(await read()).toEqual(before);
    expect(await db.select().from(yutaiDisclosureReviews)).toEqual([]);
  });

  it("分割の読み替えは株数だけを書き、ほかの列は1つも変えない", async () => {
    insertDisclosure(1, 1, "1299", "株主優待制度の変更に関するお知らせ", SPLIT_TEXT);
    const before = await read(), { plan, statements } = await prepare(() => ({ remove: [], add: [], rescale: [{ ids: [11], tdnetId: "9000001", ...SPLIT }] }));
    await sendAtomically(statements);
    const after = await read();
    assertDisclosurePost([plan], before, after);
    expect(after).toEqual([{ ...before[0], minShares: 300, updatedAt: after[0].updatedAt }]);
    expect(() => assertDisclosurePost([plan], before, before)).toThrow("残すはずの行 11");
    expect((await loadDisclosureTasks(db, AS_OF)).tasks).toEqual([]);
  });

  it("残す行が勝手に変わった・分野が無いときは止める", async () => {
    insertDisclosure(1, 1, "1299", "記念株主優待の実施に関するお知らせ", TEXT);
    const before = await read();
    const { plan } = await prepare(() => ({ keep: [11], remove: [] }));
    const added = { ...before[0], id: 12, ...plan.inserts[0] };
    expect(() => assertDisclosurePost([plan], before, [before[0], added])).not.toThrow();
    expect(() => assertDisclosurePost([plan], before, [{ ...before[0], minShares: 200 }, added])).toThrow("残すはずの行 11");
    const preimage = snapshotStockPreimages(await fetchYieldInputs(db, [1]), [1]).get(1)!;
    expect(() => buildDisclosureBatch(db, plan, preimage, new Map())).toThrow("分野 quo-card が D1 にありません");
  });
});

describe("作業場所の読み取り", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "yutai-disclosure-")); mkdirSync(join(dir, "results")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("結果が無い会社は未処理として残し、壊れた結果は理由を出す", () => {
    const tasks = ["1299", "1298", "1297", "1296"].map((stockCode) => makeTask({ stockCode, disclosures: [{ ...makeTask().disclosures[0], documentUrl: `https://www2.jpx.co.jp/disc/${stockCode}0/140120261207000001.pdf` }] }));
    writeFileSync(join(dir, "tasks.jsonl"), tasks.map((t) => `${JSON.stringify(t)}\n`).join(""));
    writeFileSync(join(dir, "results", "1299.json"), JSON.stringify(makeResult(tasks[0])));
    writeFileSync(join(dir, "results", "1298.json"), "{");
    writeFileSync(join(dir, "results", "1297.json"), JSON.stringify({ ...makeResult(tasks[2]), note: "余計な項目" }));
    const all = planAll(dir, AS_OF);
    expect(all.plans.map((p) => p.plan.stockCode)).toEqual(["1299"]);
    expect(all.rejected.map((r) => r.stockCode)).toEqual(["1298", "1297"]);
    expect(all.unanswered).toEqual(["1296"]);
    expect(planAll(dir, AS_OF, ["1296"])).toMatchObject({ plans: [], rejected: [], unanswered: ["1296"] });
  });
});

describe("画面", () => {
  // 財務の表は取得パイプライン側の DDL で作られ、drizzle/d1 には無い。締め日を引く列だけを用意する。
  beforeEach(() => sqlite.exec("CREATE TABLE jss_financials (code text NOT NULL, fiscal_period_end text NOT NULL, disclosure_type text NOT NULL, consolidated text NOT NULL, accounting_standard text, net_sales real, license_tag text NOT NULL, PRIMARY KEY (code, fiscal_period_end, disclosure_type, consolidated))"));

  /** D1 バインディングの最小の形。 */
  const binding = () => ({ prepare: (query: string) => {
    const make = (params: unknown[]) => {
      const bind = params as (null | number | string)[];
      return {
        bind: (...next: unknown[]) => make(next),
        all: async () => ({ results: sqlite.prepare(query).all(...bind), success: true, meta: {} }),
        raw: async () => (sqlite.prepare(query).all(...bind) as Record<string, unknown>[]).map((row) => Object.values(row)),
        first: async () => sqlite.prepare(query).get(...bind) ?? null,
        run: async () => ({ results: [], success: true, meta: sqlite.prepare(query).run(...bind) }),
      };
    };
    return make([]);
  } });
  const page = async () => {
    const res = await otakaraYutaiApp.request("/stocks/1299", {}, { DB: binding() });
    expect(res.status).toBe(200);
    return await res.text();
  };

  it("適時開示を読んだ行は会社の発表を出典として示し、未反映の開示をそう書く", async () => {
    insertDisclosure(1, 1, "1299", "株主優待制度の変更に関するお知らせ", TEXT);
    const [task] = (await loadDisclosureTasks(db, AS_OF)).tasks, outcome = planDisclosureUpdate(task, makeResult(task), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    expect(await page()).toContain("まだ反映していません");
    const preimage = snapshotStockPreimages(await fetchYieldInputs(db, [1]), [1]).get(1)!;
    await sendAtomically(buildDisclosureBatch(db, outcome.plan, preimage, new Map(YUTAI_GENRES.map((g, i) => [g.slug, i + 1]))));
    const html = await page();
    expect(html).toContain("優待についての会社の発表");
    expect(html).toContain("2026年12月7日公表");
    expect(html).toContain('href="https://www2.jpx.co.jp/disc/12990/140120261207000001.pdf"');
    expect(html).toContain("反映済み");
    expect(html).not.toContain("まだ反映していません");
    expect(html).not.toContain("みんかぶ");
    expect(html).not.toContain("半年以上継続保有");
  });

  it("優待が無くなった銘柄は、見つからない扱いにせず会社の発表を示す", async () => {
    sqlite.exec("DELETE FROM yutai_benefits; UPDATE core_stocks SET is_yutai = 0 WHERE id = 1");
    expect((await otakaraYutaiApp.request("/stocks/1299", {}, { DB: binding() })).status).toBe(404);
    insertDisclosure(1, 1, "1299", "株主優待制度の廃止に関するお知らせ", TEXT);
    insertDisclosure(2, 4, "1296", "株主優待制度の廃止に関するお知らせ", TEXT);
    const html = await page();
    expect(html).toContain("架空商事");
    expect(html).toContain("いま受けられる優待の登録はありません");
    expect(html).toContain("株主優待制度の廃止に関するお知らせ");
    // 上場廃止した銘柄は対象外のまま。
    expect((await otakaraYutaiApp.request("/stocks/1296", {}, { DB: binding() })).status).toBe(404);
  });

  it("起点より前の発表は、読んだ記録があるものだけを出す", async () => {
    const september = Date.parse("2026-09-24T06:00:00.000Z") / 1000;
    insertDisclosure(1, 1, "1299", "9月の株主優待制度の変更に関するお知らせ", TEXT, september);
    insertDisclosure(2, 1, "1299", "4月の株主優待制度の変更に関するお知らせ", TEXT, september - 86_400 * 150);
    sqlite.exec("INSERT INTO yutai_disclosure_reviews (tdnet_id, stock_id, text_sha256, outcome, reason, recheck_on, contract_version) VALUES ('9000001', 1, 'x', 'held', '1月1日の分割後', '2027-01-01', 'v')");
    const html = await page();
    expect(html).toContain("9月の株主優待制度の変更に関するお知らせ");
    expect(html).toContain("2027年1月1日以降に確認し直します");
    expect(html).not.toContain("4月の株主優待制度の変更に関するお知らせ");
  });

  it("題名に「優待」が無い発表は、読んで優待に関わると分かったものだけを出す", async () => {
    insertDisclosure(1, 1, "1299", "架空株主プレミアムの導入に関するお知らせ", TEXT);
    insertDisclosure(2, 1, "1299", "期末配当予想の修正に関するお知らせ", TEXT);
    insertDisclosure(3, 1, "1299", "株式分割に関するお知らせ", TEXT);
    const review = sqlite.prepare("INSERT INTO yutai_disclosure_reviews (tdnet_id, stock_id, text_sha256, outcome, reason, recheck_on, contract_version) VALUES (?, 1, 'x', ?, '理由', NULL, 'v')");
    review.run("9000001", "reflected");
    review.run("9000002", "no_change");
    const html = await page();
    expect(html).toContain("架空株主プレミアムの導入に関するお知らせ");
    expect(html).toContain("反映済み");
    expect(html).not.toContain("期末配当予想の修正に関するお知らせ");
    expect(html).not.toContain("株式分割に関するお知らせ");
  });

  it("優待の開示が無い銘柄には欄を出さない", async () => {
    insertDisclosure(1, 1, "1299", "業績予想の修正に関するお知らせ", TEXT);
    expect(await page()).not.toContain("優待についての会社の発表");
    expect(renderYutaiDisclosures([])).toBe("");
  });

  it("原本の場所が確かでない開示は題名だけを出し、題名の記号を無害にする", () => {
    const html = renderYutaiDisclosures([{ title: "<b>優待</b>のお知らせ", companyCode: "12990", pubdate: new Date("2026-12-31T15:00:00Z"), documentUrl: "https://example.com/x.pdf", outcome: "held", recheckOn: "2027-04-01" }]);
    expect(html).toContain("2027年1月1日 &lt;b&gt;優待&lt;/b&gt;のお知らせ");
    expect(html).not.toContain("example.com");
    expect(html).toContain("2027年4月1日以降に確認し直します");
  });

  it("金額が決まらない理由と条件を、会社の発表の言葉で示す", async () => {
    const task = makeTask(), result = makeResult(task, { add: [makeAdd({ lines: ["200株以上 QUOカード 3,000円分 1,000株以上 QUOカード 11,000円分"], shortSummary: "QUOカード3,000円分、11,000円分" })] });
    const outcome = planDisclosureUpdate(task, result, AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    const facts = outcome.plan.inserts[0].publicFacts;
    expect(outcome.plan.inserts[0].estimatedValue).toBeNull();
    const html = renderBenefitFacts(facts, null);
    expect(html).toContain("会社の");
    expect(html).not.toContain("掲載");
    expect(renderBenefitFacts({ ...facts, valueStatus: "source_amount_qualified", qualifiedAmount: 3000, valueReasons: ["qualified_company_per_grant"], holding: true, holdingPeriods: [] }, null)).toContain("金額の反映は未確認");
    expect(renderBenefitFacts({ ...facts, holding: true, holdingPeriods: ["1年以上"] }, null)).toContain("1年以上の記載あり");
  });

  it("有価証券報告書を読んだ行は、報告書を出典として示す", () => {
    const task = makeTask({ disclosures: [REPORT_SOURCE] }), outcome = planDisclosureUpdate(task, fromReport(task), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    const html = renderBenefitFacts(outcome.plan.inserts[0].publicFacts, 3000);
    expect(html).toContain('href="https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?S1000001,,"');
    expect(html).toContain("有価証券報告書");
    expect(html).toContain("2026年6月25日提出");
    expect(html).not.toContain("適時開示");
  });

  it("状態と日付の書き方", () => {
    expect(disclosureReviewLabel(null)).toBe("まだ反映していません");
    expect(disclosureReviewLabel({ outcome: "reflected", recheckOn: null })).toBe("反映済み");
    expect(disclosureReviewLabel({ outcome: "reflected", recheckOn: "2027-04-01" })).toBe("反映済み（2027年4月1日以降に確認し直します）");
    expect(disclosureReviewLabel({ outcome: "no_change", recheckOn: null })).toBe("優待の内容は変わりません");
    expect(japanDate(new Date("2026-12-24T15:00:00Z"))).toBe("2026-12-25");
    expect(() => formatJapaneseDate("2026/12/25")).toThrow("YYYY-MM-DD");
  });
});

describe("適時開示を出典とする公開条件", () => {
  it("出典の番号・会社・日時・本文の指紋が揃わなければ読まない", () => {
    const task = makeTask(), outcome = planDisclosureUpdate(task, makeResult(task), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    const facts = outcome.plan.inserts[0].publicFacts;
    expect(parsePublicBenefitFacts(JSON.stringify(facts), "1299")).toEqual(facts);
    expect(() => parsePublicBenefitFacts(facts, "1298")).toThrow();
    for (const source of [{ ...facts.source, kind: "listing" }, { ...facts.source, tdnetId: "x" }, { ...facts.source, publishedAt: null }, { ...facts.source, textSha256: "a" },
      { ...facts.source, documentUrl: "https://example.com/1.pdf" }, { ...facts.source, extra: 1 }]) {
      expect(() => parsePublicBenefitFacts({ ...facts, source })).toThrow();
    }
    expect(() => parsePublicBenefitFacts({ ...facts, holding: "yes" })).toThrow();
  });

  it("有価証券報告書は、書類管理番号と閲覧ページが組になっていなければ読まない", () => {
    const task = makeTask({ disclosures: [REPORT_SOURCE] }), outcome = planDisclosureUpdate(task, fromReport(task), AS_OF);
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    const facts = outcome.plan.inserts[0].publicFacts;
    expect(parsePublicBenefitFacts(JSON.stringify(facts), "1299")).toEqual(facts);
    for (const source of [{ ...facts.source, kind: "tdnet_disclosure" }, { ...facts.source, docId: "9000001" }, { ...facts.source, docId: "S1000002" },
      { ...facts.source, publishedAt: null }, { ...facts.source, textSha256: "a" }, { ...facts.source, extra: 1 }]) {
      expect(() => parsePublicBenefitFacts({ ...facts, source })).toThrow();
    }
    expect(() => edinetDocumentUrl("9000001")).toThrow("書類管理番号ではありません");
  });
});

it("作業の番号は、開示・本文・いまの行のどれが変わっても変わる", () => {
  const task = makeTask();
  const ids = [task, makeTask({ stockCode: "1298" }), makeTask({ disclosures: [{ ...task.disclosures[0], textSha256: "b".repeat(64) }] }), makeTask({ rows: [] }), makeTask({ rows: [{ ...task.rows[0], shortSummary: null }] })].map((t) => t.taskId);
  expect(new Set(ids).size).toBe(ids.length);
});

it("台帳の表は開示の番号で一意", async () => {
  sqlite.prepare("INSERT INTO yutai_disclosure_reviews (tdnet_id, stock_id, text_sha256, outcome, reason, contract_version) VALUES ('1', 1, 'x', 'held', '理由', 'v')").run();
  expect(await db.select().from(yutaiDisclosureReviews).where(eq(yutaiDisclosureReviews.tdnetId, "1"))).toHaveLength(1);
  expect(() => sqlite.prepare("INSERT INTO yutai_disclosure_reviews (tdnet_id, stock_id, text_sha256, outcome, reason, contract_version) VALUES ('1', 1, 'x', 'held', '理由', 'v')").run()).toThrow();
});
