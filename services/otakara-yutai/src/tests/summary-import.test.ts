/**
 * クラウド LLM 要約の書き出し・取り込みのテスト。
 *
 * LLM の出力は信用しない前提なので、「はじくべきものをはじく」「dry-run で書かない」
 * を固定する。既存テストの掲載文はすべて架空 (出典サイトの文面は使わない)。
 * 共有厳密判定のテストは raw34 の原文抜粋 (`./raw34-excerpts.ts`) を使う。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ROOT } from "../../../../src/shared/db/tests/source-scan.js";
import { benefitKey } from "../../data-scripts/benefit-key.js";
import { headedDescription, sanitizeEstimatedValue } from "../../data-scripts/estimated-value-guard.js";
import { assertNotCommittable } from "../../data-scripts/private-path.js";
import { SUMMARY_CONTRACT_VERSION, SUMMARY_MAX_CHARS } from "../../data-scripts/summary-contract.js";
import {
  MAX_IDS_PER_UPDATE,
  applySummaryImport,
  buildDescriptionUpdateStatements,
  classifyDescriptionRepair,
  formatPlanReport,
  planSummaryImport,
  type SummaryResult,
  type SummaryWriter,
} from "../../data-scripts/summary-import.js";
import {
  parseTaskFile,
  selectSummaryTasks,
  serializeTasks,
  type BenefitRow,
} from "../../data-scripts/summary-tasks.js";
import { RAW34TEXT } from "./raw34-excerpts.js";

const SERVICE_DIR = fileURLToPath(new URL("../..", import.meta.url));

const DESC_CATALOG = "架空ギフトカタログ 3,000円相当\n■贈呈時期\n毎年7月下旬";
const DESC_DISCOUNT = "架空レストラン全店 お食事代20%割引券 2枚";
const DESC_NEW = "架空農園の新米 5kg";

const row = (over: Partial<BenefitRow>): BenefitRow => ({
  id: 1,
  stockId: 9001,
  stockCode: "9990",
  stockName: "架空ホールディングス",
  description: DESC_CATALOG,
  shortSummary: "カタログギフト 3,000円相当",
  estimatedValue: 3000,
  estimateValueSource: null,
  minShares: 100,
  recordMonth: 3, recordDate: null,
  updatedAt: 1,
  ...over,
});

const ROWS: BenefitRow[] = [
  // 契約違反の既存要約 (注記記号 + 説明文調)。権利月違いで 2 行。
  row({ id: 11, shortSummary: "※カタログから選べます。" }),
  row({ id: 12, shortSummary: "※カタログから選べます。" }),
  // 要約が無い
  row({ id: 21, stockCode: "9991", description: DESC_NEW, shortSummary: null, estimatedValue: null }),
  // 契約を満たす既存要約 (対象外)
  row({ id: 31, stockCode: "9992", description: DESC_DISCOUNT, shortSummary: "食事代 20%割引券 2枚", estimatedValue: null }),
];

const keyOf = (code: string, desc: string) => benefitKey(code, desc);
const K_CATALOG = keyOf("9990", DESC_CATALOG);
const K_NEW = keyOf("9991", DESC_NEW);
const K_DISCOUNT = keyOf("9992", DESC_DISCOUNT);

const result = (over: Record<string, unknown>) =>
  JSON.stringify({ taskId: K_CATALOG, contractVersion: SUMMARY_CONTRACT_VERSION, shortSummary: "カタログギフト 3,000円相当", estimatedValue: 3000, ...over });

const namedProductActual = join(ROOT, "tmp/yutai-named-product-number-proof-v1");
it.skipIf(!existsSync(join(namedProductActual, "SAVED-ROWS.private.json")))("保存実4661は新版の通常planで2行受理し、旧結果・製品数字変更を拒否する（CIは私有fixture不在skip）", () => {
  const read = (name: string, expected: string) => {
    const bytes = readFileSync(join(namedProductActual, name));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(expected);
    return bytes.toString("utf8");
  };
  const current = JSON.parse(read("SAVED-ROWS.private.json", "5558fb69a7a0d5f35db388a6c9b68f2b00872749338a238543f6ee0f39249c57")) as BenefitRow[];
  const original = parseTaskFile(read("ORIGINAL-TASK.private.jsonl", "c7baab1f72cdae5546a283447792ee30dfdca2ee6046537b842fe5bb7ad34d84"));
  const oldResult = JSON.parse(read("ORIGINAL-RESULT.private.jsonl", "65dfc4cdbf859dd785cd8271381e9412e16516d9d1740b932f90d3ef30b04526")) as SummaryResult;
  const tasks = selectSummaryTasks(current);
  expect(tasks).toHaveLength(1); expect(tasks[0]).toMatchObject({ taskId: original[0].taskId, rowCount: 2, stockCode: "4661" });
  const plan = (saved: unknown) => planSummaryImport({ tasks, currentRows: current, resultsText: JSON.stringify(saved) });
  expect(plan(oldResult).rejections[0].reason).toBe("contract_version");
  // 新版候補のoffline検証だけ。私有の旧版結果を書き換えたり、本番へ採用したりしない。
  const trial = { ...oldResult, contractVersion: SUMMARY_CONTRACT_VERSION };
  expect(plan(trial)).toMatchObject({ rejections: [], unansweredTaskIds: [], updates: [{ ids: current.map(row => row.id).sort((a, b) => a - b),
    estimatedValue: null, estimateValueSource: null }] });
  expect(plan({ ...trial, shortSummary: trial.shortSummary.replace("1デー", "11デー") }).rejections[0].reason).toBe("summary_ungrounded");
});

describe("selectSummaryTasks", () => {
  it.each([
    ["合成優待券2枚", "優待券3枚"],
    ["合成施設20%割引", "施設10%割引"],
    ["合成優待券2枚", "200株:優待券2枚"],
  ])("既存の単位付き数値の不一致を自動再作成へ回す: %s", (description, shortSummary) => {
    const current = row({ description, shortSummary, estimatedValue: null });
    const tasks = selectSummaryTasks([current]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].reason).toBe("rework");
    expect(tasks[0].violations).toEqual([]);
    expect(selectSummaryTasks([current], { violationsOnly: true })).toEqual([]);
    const plan = planSummaryImport({ tasks, currentRows: [current], resultsText: result({ taskId: tasks[0].taskId, shortSummary, estimatedValue: null }) });
    expect(plan.updates).toEqual([]);
    expect(plan.rejections[0].reason).toBe("summary_ungrounded");
  });
  it("既存の株数別・権利月別の要約は各実recipientに照合し、正しい別行を誤拒否しない", () => {
    const description = "合成優待券2枚";
    const current = [
      row({ id: 1, description, shortSummary: "100株:3月の優待券2枚", estimatedValue: null }),
      row({ id: 2, description, shortSummary: "300株:9月の優待券2枚", minShares: 300, recordMonth: 9, estimatedValue: null }),
    ];
    expect(selectSummaryTasks(current)).toEqual([]);
    expect(selectSummaryTasks([{ ...current[0], shortSummary: "300株:3月の優待券2枚" }, current[1]])[0].reason).toBe("rework");
    expect(selectSummaryTasks([{ ...current[0], shortSummary: "100株:9月の優待券2枚" }, current[1]])[0].reason).toBe("rework");
  });
  it("原文と同じ3D住宅の結果を共通取込で受理し、旧版や数字・保有条件の変更は止める", () => {
    const description = "合成優待:3Dプリンター住宅の1%割引券2枚、100株以上、1年以上保有";
    const current = row({ description, shortSummary: null, estimatedValue: null, recordMonth: 6 });
    const tasks = selectSummaryTasks([current]);
    const summary = "3Dプリンター住宅1%割引券2枚、100株以上、1年以上保有";
    const plan = (shortSummary: string, contractVersion = SUMMARY_CONTRACT_VERSION) => planSummaryImport({
      tasks, currentRows: [current], resultsText: result({ taskId: tasks[0].taskId, shortSummary, estimatedValue: null, contractVersion }),
    });
    expect(plan(summary).updates).toHaveLength(1);
    expect(plan(summary, "2026-10-04.7").rejections[0].reason).toBe("contract_version");
    for (const changed of ["33D", "13D"]) {
      expect(plan(summary.replace("3D", changed)).rejections[0].reason).toBe("summary_ungrounded");
    }
    for (const [before, after] of [["1%", "2%"], ["2枚", "3枚"], ["100株", "200株"], ["1年以上", "2年以上"]]) {
      expect(plan(summary.replace(before, after)).rejections[0].reason).toBe("summary_ungrounded");
    }
    expect(plan(summary.replace("、1年以上保有", "")).rejections[0].reason).toBe("summary_conditions");
  });
  it("形式上有効でも保有条件を落とした既存要約を自動的に再作成へ回す", () => {
    const current = row({ description: "5年以上継続保有で合成商品3万円相当", shortSummary: "合成商品3万円相当" });
    const tasks = selectSummaryTasks([current]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].reason).toBe("rework");
    const plan = planSummaryImport({ tasks, currentRows: [current], resultsText: result({ taskId: tasks[0].taskId, shortSummary: "合成商品3万円相当", estimatedValue: null }) });
    expect(plan.updates).toEqual([]);
    expect(plan.rejections[0].reason).toBe("summary_conditions");
  });
  it("抽選だけの旧要約では応募要件を満たしたことにせず再作成・取込保留する", () => {
    const current = row({ description: "応募株主から抽選で合成商品を贈呈", shortSummary: "抽選で合成商品", estimatedValue: null });
    const tasks = selectSummaryTasks([current]);
    expect(tasks[0].reason).toBe("rework");
    const plan = planSummaryImport({ tasks, currentRows: [current], resultsText: result({ taskId: tasks[0].taskId, shortSummary: current.shortSummary, estimatedValue: null }) });
    expect(plan.updates).toEqual([]);
    expect(plan.rejections[0]).toMatchObject({ reason: "summary_conditions", detail: "application_condition_missing" });
  });
  it("随時のrecipient0を同じ条件のまま書出し・読戻しし、未知月は止める", () => {
    const tasks = selectSummaryTasks([row({ recordMonth: 0, shortSummary: null })]);
    expect(tasks[0].recipients).toEqual([{ minShares: 100, recordMonth: 0, recordDate: null }]);
    expect(parseTaskFile(serializeTasks(tasks))).toEqual(tasks);
    expect(() => selectSummaryTasks([row({ recordMonth: 13, shortSummary: null })])).toThrow();
    expect(() => selectSummaryTasks([row({ recordMonth: 0, recordDate: "2026-09-02", shortSummary: null })])).toThrow();
  });

  it("要約が無い文言と契約違反の文言だけを、(銘柄, 掲載文) 単位で選ぶ", () => {
    const tasks = selectSummaryTasks(ROWS);
    expect(tasks.map((t) => [t.taskId, t.reason, t.rowCount])).toEqual([
      [K_CATALOG, "contract_violation", 2],
      [K_NEW, "missing", 1],
    ]);
    expect(tasks[0].violations).toEqual(["annotation", "prose"]);
    expect(tasks[0].contractVersion).toBe(SUMMARY_CONTRACT_VERSION);
  });

  it("--violations-only は契約違反だけに絞る", () => {
    const tasks = selectSummaryTasks(ROWS, { violationsOnly: true });
    expect(tasks.map((t) => t.taskId)).toEqual([K_CATALOG]);
  });

  it("受取条件をタスクへ渡し、文言が同じでも発行後の株数・月変更をはじく", () => {
    const rows = [ROWS[0], { ...ROWS[1], recordMonth: 9 }, { ...ROWS[0], id: 13 }];
    const tasks = selectSummaryTasks(rows);
    expect(tasks[0].recipients).toEqual([
      { minShares: 100, recordMonth: 3, recordDate: null }, { minShares: 100, recordMonth: 9, recordDate: null },
    ]);
    expect(planSummaryImport({ tasks, currentRows: [...rows].reverse(), resultsText: result({}) }).updates).toHaveLength(1);
    for (const changed of [{ minShares: 200 }, { recordMonth: 6 }, { recordDate: "2026-09-02" }]) {
      const currentRows = rows.map((r, i) => i === 0 ? { ...r, ...changed } : r);
      const plan = planSummaryImport({ tasks, currentRows, resultsText: result({}) });
      expect(plan.updates).toEqual([]);
      expect(plan.rejections.map((r) => r.reason)).toEqual(["stale"]);
    }
  });

  it("--limit は決定的な順序の先頭から切る", () => {
    expect(selectSummaryTasks(ROWS, { limit: 1 }).map((t) => t.taskId)).toEqual([K_CATALOG]);
  });

  it("書き出したファイルを読み戻せる / taskId を書き換えたファイルは止める", () => {
    const tasks = selectSummaryTasks(ROWS);
    const text = serializeTasks(tasks);
    expect(parseTaskFile(text)).toEqual(tasks);
    const tampered = text.replace(K_CATALOG, K_DISCOUNT);
    expect(() => parseTaskFile(tampered)).toThrow(/taskId が銘柄コードと掲載文に一致しません/);
    expect(() => parseTaskFile("{not json")).toThrow(/JSON ではありません/);
  });

  it("retaskKeys で指定した有効な群だけ理由 rework で選ぶ", () => {
    // K_DISCOUNT (9992) は契約上有効で通常は選ばれない群
    const tasks = selectSummaryTasks(ROWS, { retaskKeys: new Set([K_DISCOUNT]) });
    expect(tasks.map((t) => [t.taskId, t.reason, t.rowCount])).toEqual([
      [K_CATALOG, "contract_violation", 2],
      [K_NEW, "missing", 1],
      [K_DISCOUNT, "rework", 1],
    ]);
    expect(tasks[2].violations).toEqual([]);
  });

  it("rework 指定でも missing / contract_violation が優先し、violations-only では出ない", () => {
    const tasks = selectSummaryTasks(ROWS, { retaskKeys: new Set([K_CATALOG, K_DISCOUNT]) });
    expect(tasks.map((t) => [t.taskId, t.reason])).toEqual([
      [K_CATALOG, "contract_violation"],
      [K_NEW, "missing"],
      [K_DISCOUNT, "rework"],
    ]);
    const only = selectSummaryTasks(ROWS, {
      violationsOnly: true,
      retaskKeys: new Set([K_DISCOUNT]),
    });
    expect(only.map((t) => t.taskId)).toEqual([K_CATALOG]);
  });

  it("非 JSON 行の内容は例外の message にも cause にも出ない", () => {
    // タスクファイルは自分で書き出したものだが、手で壊れて掲載文がそのまま
    // 1 行になったケースを想定 (Node の JSON.parse エラー文は入力の先頭を含む)。
    const bogus = "架空の掲載文をそのままここに書いてしまった行";
    let caught: unknown;
    try {
      parseTaskFile(bogus);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    const err = caught as Error;
    expect(err.message).toMatch(/JSON ではありません/);
    expect(err.message).not.toContain(bogus);
    expect(err.message).not.toContain("架空の掲載文");
    expect(err.cause).toBeUndefined();
  });
});

describe("planSummaryImport", () => {
  const tasks = selectSummaryTasks(ROWS);
  const plan = (resultsText: string, currentRows: BenefitRow[] = ROWS) =>
    planSummaryImport({ tasks, resultsText, currentRows });

  it("契約と金額ガードを満たす結果は、今の D1 の行 ID へ書く計画になる", () => {
    const p = plan(
      [
        result({}),
        result({ taskId: K_NEW, shortSummary: "新米 5kg", estimatedValue: null }),
      ].join("\n"),
    );
    expect(p.rejections).toEqual([]);
    expect(p.updates).toEqual([
      { taskId: K_CATALOG, ids: [11, 12], shortSummary: "カタログギフト 3,000円相当", estimatedValue: 3000, estimateValueSource: "company" },
      { taskId: K_NEW, ids: [21], shortSummary: "新米 5kg", estimatedValue: null, estimateValueSource: null },
    ]);
    expect(p.unansweredTaskIds).toEqual([]);
  });

  it("全角英数字は NFKC で揃えてから検査する", () => {
    const p = plan(result({ shortSummary: " カタログギフト ３,０００円相当 " }));
    expect(p.updates[0].shortSummary).toBe("カタログギフト 3,000円相当");
  });

  it.each([
    ["too_long", "あ".repeat(SUMMARY_MAX_CHARS + 1)],
    ["annotation", "カタログギフト 3,000円相当 ※毎年7月"],
    ["prose", "カタログから好きな商品を選べます。"],
    ["empty", "   "],
  ])("契約違反 (%s) の要約ははじく", (rule, shortSummary) => {
    const p = plan(result({ shortSummary }));
    expect(p.updates).toEqual([]);
    expect(p.rejections).toHaveLength(1);
    expect(p.rejections[0]).toMatchObject({ line: 1, taskId: K_CATALOG, reason: "contract" });
    expect(p.rejections[0].detail).toContain(rule);
  });

  it("発行していない taskId ははじく (ID 不一致)", () => {
    const p = plan(result({ taskId: K_DISCOUNT, shortSummary: "食事代 20%割引券 2枚", estimatedValue: null }));
    expect(p.updates).toEqual([]);
    expect(p.rejections.map((r) => r.reason)).toEqual(["unknown_task"]);
  });

  it("タスク発行後に掲載文が変わった (今の D1 に内容キーが無い) 結果ははじく", () => {
    const refetched = ROWS.map((r) => (r.stockCode === "9990" ? { ...r, id: r.id + 1000, description: DESC_CATALOG + "(改訂)" } : r));
    const p = plan(result({}), refetched);
    expect(p.updates).toEqual([]);
    expect(p.rejections.map((r) => r.reason)).toEqual(["stale"]);
  });

  it("再取得で行 ID だけ振り直された場合は、今の ID へ書く", () => {
    const renumbered = ROWS.map((r) => ({ ...r, id: r.id + 1000 }));
    const p = plan(result({}), renumbered);
    expect(p.updates[0].ids).toEqual([1011, 1012]);
  });

  it.each(["2026-10-04.3", "2026-10-05.10", "2026-10-25.3", "2026-10-25.4"])("旧%sの結果・タスクを現行契約として取り込まない", (contractVersion) => {
    const p = plan(result({ contractVersion }));
    expect(p.updates).toEqual([]);
    expect(p.rejections.map((r) => r.reason)).toEqual(["contract_version"]);
    const oldTasks = selectSummaryTasks(ROWS).map((task) => ({ ...task, contractVersion }));
    const oldTaskPlan = planSummaryImport({ tasks: oldTasks, resultsText: result({}), currentRows: ROWS });
    expect(oldTaskPlan.updates).toEqual([]);
    expect(oldTaskPlan.rejections.map((r) => r.reason)).toEqual(["contract_version"]);
  });

  it("同じ taskId への複数回答は両方はじく", () => {
    const p = plan([result({}), result({ shortSummary: "カタログギフト" })].join("\n"));
    expect(p.updates).toEqual([]);
    expect(p.rejections.map((r) => [r.line, r.reason])).toEqual([
      [1, "duplicate"],
      [2, "duplicate"],
    ]);
  });

  it("JSON でない行・余計なキー (掲載文の書き戻し等)・0 円ははじく", () => {
    const p = plan(
      [
        "{broken",
        result({ description: DESC_CATALOG }),
        result({ taskId: K_NEW, shortSummary: "新米 5kg", estimatedValue: 0 }),
      ].join("\n"),
    );
    expect(p.updates).toEqual([]);
    expect(p.rejections.map((r) => [r.line, r.reason])).toEqual([
      [1, "parse"],
      [2, "schema"],
      [3, "schema"],
    ]);
  });

  it("金額ガードに掛かる推定金額ははじく (割引の金額化 / 本文と桁が合わない高額)", () => {
    const discountTasks = selectSummaryTasks(
      [row({ id: 41, stockCode: "9993", description: DESC_DISCOUNT, shortSummary: null, estimatedValue: null })],
    );
    const kd = keyOf("9993", DESC_DISCOUNT);
    const rows = [row({ id: 41, stockCode: "9993", description: DESC_DISCOUNT, shortSummary: null })];
    const p1 = planSummaryImport({
      tasks: discountTasks,
      resultsText: result({ taskId: kd, shortSummary: "食事代 20%割引券 2枚", estimatedValue: 2000 }),
      currentRows: rows,
    });
    expect(p1.rejections.map((r) => r.reason)).toEqual(["value_guard"]);

    const p2 = plan(result({ estimatedValue: 300000 }));
    expect(p2.rejections.map((r) => r.reason)).toEqual(["value_guard"]);
  });

  it("抽選賞品の推定金額ははじく (当選人数つきの賞品表記・総額)", () => {
    const lottery = "80,000円相当:40名\n30,000円相当:90名\n抽選で付与。";
    const rows = [row({ id: 61, stockCode: "9995", description: lottery, shortSummary: null })];
    const kl = keyOf("9995", lottery);
    const p1 = planSummaryImport({
      tasks: selectSummaryTasks(rows),
      resultsText: result({ taskId: kl, shortSummary: "抽選で賞品", estimatedValue: 80000 }),
      currentRows: rows,
    });
    expect(p1.rejections.map((r) => r.reason)).toEqual(["value_guard"]);

    const total = "◇抽選で総額900万円相当の架空ポイントを進呈。\n1、8万円相当 各10名";
    const rows2 = [row({ id: 62, stockCode: "9996", description: total, shortSummary: null })];
    const kt = keyOf("9996", total);
    const p2 = planSummaryImport({
      tasks: selectSummaryTasks(rows2),
      resultsText: result({ taskId: kt, shortSummary: "抽選で総額進呈", estimatedValue: 9000000 }),
      currentRows: rows2,
    });
    expect(p2.rejections.map((r) => r.reason)).toEqual(["value_guard"]);
  });

  it("固定分と抽選の併記は固定分の金額を通す (誤遮断しない)", () => {
    const mixed = "架空電子マネー 2,000円相当、体験チケット (抽選で各店舗につき1名)";
    const rows = [row({ id: 63, stockCode: "9997", description: mixed, shortSummary: null })];
    const km = keyOf("9997", mixed);
    const p = planSummaryImport({
      tasks: selectSummaryTasks(rows),
      resultsText: result({ taskId: km, shortSummary: "電子マネー 2,000円相当、抽選で体験チケット", estimatedValue: 2000 }),
      currentRows: rows,
    });
    expect(p.rejections).toEqual([]);
    expect(p.updates).toHaveLength(1);
  });

  it("要約の % が掲載文に無い結果ははじく (別群の割引要約の貼り付け)", () => {
    // 8508 型: 抽選の掲載文に割引率の要約。% の根拠が掲載文に無い
    const lottery = "応募口数で抽選招待。5年未満1口、5年以上5口。";
    const rows = [row({ id: 64, stockCode: "9998", description: lottery, shortSummary: null })];
    const kl = keyOf("9998", lottery);
    const p1 = planSummaryImport({
      tasks: selectSummaryTasks(rows),
      resultsText: result({ taskId: kl, shortSummary: "美容施設の20%割引", estimatedValue: null }),
      currentRows: rows,
    });
    expect(p1.rejections.map((r) => r.reason)).toEqual(["summary_ungrounded"]);

    // 掲載文に % があれば通す
    const discount = "系列店で使える20%割引券 2枚。";
    const rows2 = [row({ id: 65, stockCode: "9999", description: discount, shortSummary: null })];
    const kd = keyOf("9999", discount);
    const p2 = planSummaryImport({
      tasks: selectSummaryTasks(rows2),
      resultsText: result({ taskId: kd, shortSummary: "系列店の20%割引券 2枚", estimatedValue: null }),
      currentRows: rows2,
    });
    expect(p2.rejections).toEqual([]);
    expect(p2.updates).toHaveLength(1);
  });

  it("要約の % の数値が掲載文と違えばはじく (単位つき数値の一致)", () => {
    // 掲載文 10% に対する 20% の要約。% の有無だけでは通ってしまう形
    const discount = "系列店で使える10%割引券 2枚。";
    const rows = [row({ id: 66, stockCode: "9997", description: discount, shortSummary: null })];
    const kd = keyOf("9997", discount);
    const p = planSummaryImport({
      tasks: selectSummaryTasks(rows),
      resultsText: result({ taskId: kd, shortSummary: "系列店の20%割引券 2枚", estimatedValue: null }),
      currentRows: rows,
    });
    expect(p.rejections.map((r) => r.reason)).toEqual(["summary_ungrounded"]);
  });

  it("掲載文の 40 字以上の逐語コピーははじく", () => {
    const sentence = "架空テーマパークの一日入場券と園内レストランで使える食事券のセット、年に二回まで家族全員で利用可能";
    expect(sentence.length).toBeGreaterThanOrEqual(40);
    const desc = `${sentence}\n■有効期限\n翌年6月末`;
    const rows = [row({ id: 51, stockCode: "9994", description: desc, shortSummary: null })];
    const p = planSummaryImport({
      tasks: selectSummaryTasks(rows),
      resultsText: result({ taskId: keyOf("9994", desc), shortSummary: sentence, estimatedValue: null }),
      currentRows: rows,
    });
    expect(p.rejections.map((r) => r.reason)).toEqual(["verbatim"]);
  });

  it("形の崩れた行と正しい行が同じ taskId に並んだら、正しい方も duplicate ではじく", () => {
    const p = plan([result({ description: DESC_CATALOG }), result({})].join("\n"));
    expect(p.updates).toEqual([]);
    expect(p.rejections.map((r) => [r.line, r.reason])).toEqual([
      [1, "schema"],
      [2, "duplicate"],
    ]);
  });

  it("掲載文に金額表現が無いのに推定金額を入れた結果ははじく (企業公表額として出るため)", () => {
    const p = plan(result({ taskId: K_NEW, shortSummary: "新米 5kg", estimatedValue: 3000 }));
    expect(p.updates).toEqual([]);
    expect(p.rejections.map((r) => r.reason)).toEqual(["value_ungrounded"]);
  });

  it("書き手が額を空欄にしても、共有判定が1つに決めた額は消さない", () => {
    const p = plan(result({ estimatedValue: null }));
    expect(p.rejections).toEqual([]);
    expect(p.updates.map((u) => [u.ids, u.estimatedValue, u.estimateValueSource])).toEqual([[[11, 12], 3000, "company"]]);
    expect(p.valueChanges).toEqual({ toNull: 0, fromNull: 0, changed: 0 });
    // 額が入っていなかった行には、判定の額が入る。
    const blank = plan(result({ estimatedValue: null }), ROWS.map((r) => r.stockCode === "9990" ? { ...r, estimatedValue: null } : r));
    expect(blank.valueChanges).toEqual({ toNull: 0, fromNull: 2, changed: 0 });
  });

  it("既存の推定金額が消える / 変わる行数を dry-run の報告に出す", () => {
    // 判定が額を認めない掲載文 (割引率だけ) に、昔の額が残っている 2 行。
    const legacy = [41, 42].map((id) => row({ id, stockCode: "9992", description: DESC_DISCOUNT, shortSummary: null, estimatedValue: 2000 }));
    const p = planSummaryImport({ tasks: selectSummaryTasks(legacy), currentRows: legacy,
      resultsText: result({ taskId: K_DISCOUNT, shortSummary: "食事代 20%割引券 2枚", estimatedValue: null }) });
    expect(p.valueChanges).toEqual({ toNull: 2, fromNull: 0, changed: 0 });
    expect(formatPlanReport(p).join("\n")).toContain("消える 2 行");
    const same = plan(result({}));
    expect(same.valueChanges).toEqual({ toNull: 0, fromNull: 0, changed: 0 });
  });

  it("結果に現れないタスクは未回答として数える", () => {
    const p = plan(result({}));
    expect(p.unansweredTaskIds).toEqual([K_NEW]);
    expect(formatPlanReport(p).join("\n")).toContain("未回答のタスク: 1");
  });

  it("今の D1 と 3 値が全行同値の結果は書き込み対象から外す (再実行で書く予定 0)", () => {
    const applied = ROWS.map((r) =>
      r.stockCode === "9990"
        ? { ...r, shortSummary: "カタログギフト 3,000円相当", estimatedValue: 3000, estimateValueSource: "company" }
        : r
    );
    const p = plan(result({}), applied);
    expect(p.updates).toEqual([]);
    expect(p.rejections).toEqual([]);
    expect(p.skippedEquivalent).toBe(1);
    expect(p.unansweredTaskIds).toEqual([K_NEW]);
    expect(formatPlanReport(p).join("\n")).toContain("同値のため省略: 1 タスク");
  });

  it("群の一部の行だけ同値なら群全体を書く (置き去りにしない)", () => {
    const partial = ROWS.map((r) =>
      r.id === 11
        ? { ...r, shortSummary: "カタログギフト 3,000円相当", estimatedValue: 3000, estimateValueSource: "company" }
        : r
    );
    const p = plan(result({}), partial);
    expect(p.updates).toEqual([
      { taskId: K_CATALOG, ids: [11, 12], shortSummary: "カタログギフト 3,000円相当", estimatedValue: 3000, estimateValueSource: "company" },
    ]);
    expect(p.skippedEquivalent).toBe(0);
  });
});

describe("planSummaryImport の共有厳密判定 (原文抜粋)", () => {
  // RAW34TEXT は raw34 の原文抜粋 (pointer は raw34-excerpts.ts に cited)。
  const planWith = (rows: BenefitRow[], resultsText: string) =>
    planSummaryImport({ tasks: selectSummaryTasks(rows), resultsText, currentRows: rows });

  it("原文の単一額面は company で通す (5929/7075)", () => {
    const desc = RAW34TEXT["5929"];
    const rows = [
      row({ id: 71, stockCode: "9101", description: desc, shortSummary: null, estimatedValue: null }),
    ];
    const taskId = keyOf("9101", desc);
    const p = planWith(
      rows,
      result({ taskId, shortSummary: "2年未満保有で優待品 500円相当", estimatedValue: 500 })
    );
    expect(p.rejections).toEqual([]);
    expect(p.updates).toEqual([
      { taskId, ids: [71], shortSummary: "2年未満保有で優待品 500円相当", estimatedValue: 500, estimateValueSource: "company" },
    ]);

    const desc7075 = RAW34TEXT["7075"];
    const rows7075 = [
      row({
        id: 72,
        stockCode: "9102",
        description: desc7075,
        minShares: 500,
        shortSummary: null,
        estimatedValue: null,
      }),
    ];
    const taskId7075 = keyOf("9102", desc7075);
    const p2 = planWith(
      rows7075,
      result({ taskId: taskId7075, shortSummary: "半年以上保有で優待品 6,500円相当", estimatedValue: 6500 })
    );
    expect(p2.rejections).toEqual([]);
    expect(p2.updates).toEqual([
      {
        taskId: taskId7075,
        ids: [72],
        shortSummary: "半年以上保有で優待品 6,500円相当",
        estimatedValue: 6500,
        estimateValueSource: "company",
      },
    ]);
  });

  it("tier-pick は要約のラベルの有無によらず落とす (3512。監査 QUALIFIED からの転換)", () => {
    const desc = RAW34TEXT["3512"];
    const rows = [
      row({ id: 73, stockCode: "9103", description: desc, minShares: 300, shortSummary: null, estimatedValue: null }),
    ];
    const taskId = keyOf("9103", desc);
    // 要約に tier ラベルが無い (摘み隠し) 場合も落とす
    const p1 = planWith(rows, result({ taskId, shortSummary: "優待品 2,000円相当", estimatedValue: 2000 }));
    expect(p1.updates).toEqual([]);
    expect(p1.rejections.map((r) => r.reason)).toEqual(["value_ungrounded"]);
    expect(p1.rejections[0].detail).toContain("ambiguous_condition_tiers");
    // ラベルがあっても同じ
    const p2 = planWith(
      rows,
      result({ taskId, shortSummary: "【3年以上】優待品 2,000円相当", estimatedValue: 2000 })
    );
    expect(p2.updates).toEqual([]);
    expect(p2.rejections.map((r) => r.reason)).toEqual(["value_ungrounded"]);
  });

  it("単価・陳腐値は落として現行行を温存する (8153/7075)", () => {
    // 8153: 500 は notes の単価 (監査 QUALIFIED 6 件からの転換)
    const desc8153 = RAW34TEXT["8153"];
    const rows8153 = [
      row({ id: 74, stockCode: "9104", description: desc8153, shortSummary: null, estimatedValue: null }),
    ];
    const p1 = planWith(
      rows8153,
      result({ taskId: keyOf("9104", desc8153), shortSummary: "優待券 3枚", estimatedValue: 500 })
    );
    expect(p1.updates).toEqual([]);
    expect(p1.rejections.map((r) => r.reason)).toEqual(["value_ungrounded"]);

    // 7075: 5,000 は原文に無い DB の陳腐値 (raw 6,500)。現行行は温存 (updates 0)。
    const desc7075 = RAW34TEXT["7075"];
    const rows7075 = [
      row({
        id: 75,
        stockCode: "9105",
        description: desc7075,
        minShares: 500,
        shortSummary: null,
        estimatedValue: 5000,
      }),
    ];
    const p2 = planWith(
      rows7075,
      result({ taskId: keyOf("9105", desc7075), shortSummary: "優待品", estimatedValue: 5000 })
    );
    expect(p2.updates).toEqual([]);
    expect(p2.rejections.map((r) => r.reason)).toEqual(["value_ungrounded"]);

    // 金額列をNULLにしても、要約に原文に無い額を書く抜け道は許さない。
    const p3 = planWith(rows7075,
      result({ taskId: keyOf("9105", desc7075), shortSummary: "優待品 5,000円相当", estimatedValue: null }));
    expect(p3.updates).toEqual([]);
    expect(p3.rejections.map((r) => r.reason)).toEqual(["summary_ungrounded"]);
  });

  it("同一文言で株数条件が混ざる group は全体を落とす (5929)", () => {
    const desc = RAW34TEXT["5929"];
    const rows = [
      row({ id: 76, stockCode: "9106", description: desc, minShares: 100, shortSummary: null, estimatedValue: null }),
      row({ id: 77, stockCode: "9106", description: desc, minShares: 1000, shortSummary: null, estimatedValue: null }),
    ];
    const p = planWith(
      rows,
      result({ taskId: keyOf("9106", desc), shortSummary: "2年未満保有で優待品 500円相当", estimatedValue: 500 })
    );
    expect(p.updates).toEqual([]);
    expect(p.rejections.map((r) => r.reason)).toEqual(["value_ungrounded"]);
    expect(p.rejections[0].detail).toContain("mixed_share_context");
  });

  it("利用条件額は落とし、総額は通す (7512)", () => {
    const desc = RAW34TEXT["7512"];
    const rows = [
      row({ id: 78, stockCode: "9107", description: desc, shortSummary: null, estimatedValue: null }),
    ];
    const taskId = keyOf("9107", desc);
    const p1 = planWith(rows, result({ taskId, shortSummary: "優待券 1,000円相当", estimatedValue: 1000 }));
    expect(p1.updates).toEqual([]);
    expect(p1.rejections.map((r) => r.reason)).toEqual(["value_ungrounded"]);
    const p2 = planWith(rows, result({ taskId, shortSummary: "優待券 2,500円相当", estimatedValue: 2500 }));
    expect(p2.rejections).toEqual([]);
    expect(p2.updates).toEqual([
      { taskId, ids: [78], shortSummary: "優待券 2,500円相当", estimatedValue: 2500, estimateValueSource: "company" },
    ]);
  });
});

describe("dry-run の出力に掲載文の断片を出さない (既定)", () => {
  const tasks = selectSummaryTasks(ROWS);
  const plan = (resultsText: string, currentRows: BenefitRow[] = ROWS, includeText?: boolean) =>
    planSummaryImport({ tasks, resultsText, currentRows, includeText });

  it("formatPlanReport の出力に task.description と拒否した shortSummary が含まれない", () => {
    // 注記記号を含む = 掲載文の注記ブロックをそのまま写した要約、という契約違反の典型例。
    const rejectedSummary = "※争奪ギフトは抽選になります";
    const p = plan(result({ shortSummary: rejectedSummary }));
    expect(p.rejections).toHaveLength(1);
    expect(p.rejections[0]).toMatchObject({ reason: "contract", taskId: K_CATALOG });
    // detail は規則名と字数だけの完全一致で固定する。`not.toContain(rejectedSummary)`
    // だけだと、旧実装より短い断片 (例: summary.slice(0, 10)) を detail に足しても
    // 通ってしまい「断片が出ない」という不変条件を固定し切れない。
    expect(p.rejections[0].detail).toBe("annotation: 掲載文の注記記号 ※ を含む");
    expect(p.rejections[0].detail).not.toContain(rejectedSummary);
    expect(p.rejections[0].text).toBeUndefined();
    const report = formatPlanReport(p).join("\n");
    expect(report).not.toContain(rejectedSummary);
    expect(report).not.toContain(DESC_CATALOG);
  });

  it("headed 掲載文の内部 marker を写した要約は実経路ではじき、読みやすい条件文言は通す", () => {
    const desc = headedDescription("500円割引券", "1枚");
    const rows = [row({ id: 41, stockCode: "9993", description: desc, shortSummary: null, estimatedValue: null })];
    const htasks = selectSummaryTasks(rows);
    expect(htasks).toHaveLength(1);
    const key = htasks[0].taskId;
    const echo = JSON.stringify({ taskId: key, contractVersion: SUMMARY_CONTRACT_VERSION, shortSummary: "【種別：\"500円割引券\"】 1枚", estimatedValue: null });
    const p1 = planSummaryImport({ tasks: htasks, resultsText: echo, currentRows: rows });
    expect(p1.updates).toHaveLength(0);
    expect(p1.rejections).toHaveLength(1);
    expect(p1.rejections[0]).toMatchObject({ reason: "contract", taskId: key });
    expect(p1.rejections[0].detail).toBe("internal: 内部 headed marker を含む");
    const clean = JSON.stringify({ taskId: key, contractVersion: SUMMARY_CONTRACT_VERSION, shortSummary: "割引券 500円 1枚", estimatedValue: null });
    const p2 = planSummaryImport({ tasks: htasks, resultsText: clean, currentRows: rows });
    expect(p2.rejections).toHaveLength(0);
    expect(p2.updates).toHaveLength(1);
  });

  it("JSON として読めない行は固定文になり、Node のエラー文 (入力の先頭を含む) を出さない", () => {
    // ```json フェンス混入や、掲載文をそのまま書き戻した行を想定した壊れた入力。
    const brokenLine = "架空の掲載文をそのままここに書いてしまった行";
    const p = plan(brokenLine);
    expect(p.rejections).toEqual([{ line: 1, taskId: null, reason: "parse", detail: "JSON として読めない" }]);
    const report = formatPlanReport(p).join("\n");
    expect(report).not.toContain(brokenLine);
    expect(report).not.toContain("架空の掲載文");
  });

  it("includeText: true を明示したときだけ Rejection.text が付き、showText: true のときだけ出力に出る", () => {
    const rejectedSummary = "※争奪ギフトは抽選になります";
    const p = plan(result({ shortSummary: rejectedSummary }), ROWS, true);
    expect(p.rejections[0].text).toBe(rejectedSummary);
    expect(formatPlanReport(p, 30, true).join("\n")).toContain(rejectedSummary);
    // showText を渡さなければ、text を保持していても出力には出さない。
    expect(formatPlanReport(p).join("\n")).not.toContain(rejectedSummary);
  });

  it("結果行のフィールドを取り違えて掲載文が taskId / contractVersion に入っても既定出力に出ない", () => {
    const bogus = "架空の掲載文がそのままここに紛れ込んだ場合";
    const p = plan(
      [
        JSON.stringify({ taskId: bogus, contractVersion: SUMMARY_CONTRACT_VERSION, shortSummary: "x", estimatedValue: null }),
        JSON.stringify({ taskId: K_CATALOG, contractVersion: bogus, shortSummary: "x", estimatedValue: null }),
      ].join("\n"),
    );
    expect(p.rejections).toHaveLength(2);
    // taskId 自体が形式外 (16 桁 hex でない) の行は taskId を null にする — その
    // 文字列 (掲載文) を Rejection.taskId として持ち回らない。
    expect(p.rejections[0].taskId).toBeNull();
    expect(p.rejections[1].reason).toBe("schema");
    const report = formatPlanReport(p).join("\n");
    expect(report).not.toContain(bogus);
  });

  it("本文をキー名にした行 (JSON の形が崩れた別パターン) も既定出力に出ない", () => {
    const bogus = "架空の掲載文をキー名にしてしまった行";
    const p = plan(JSON.stringify({ [bogus]: true, taskId: K_CATALOG, contractVersion: SUMMARY_CONTRACT_VERSION, shortSummary: "x", estimatedValue: null }));
    expect(p.rejections).toHaveLength(1);
    expect(p.rejections[0].reason).toBe("schema");
    // 余計なキーは件数に畳み、キー名 (掲載文) は出さない。
    expect(p.rejections[0].detail).toBe("(root): 余計なキー 1 個");
    const report = formatPlanReport(p).join("\n");
    expect(report).not.toContain(bogus);
  });
});

describe("applySummaryImport", () => {
  const tasks = selectSummaryTasks(ROWS);
  const p = planSummaryImport({ tasks, resultsText: result({}), currentRows: ROWS });

  it("dry-run (既定) では writer を一度も呼ばない", async () => {
    const update = vi.fn<SummaryWriter["update"]>();
    const res = await applySummaryImport(p, { update }, { apply: false });
    expect(update).not.toHaveBeenCalled();
    expect(res).toEqual({ rows: 2, groups: 1, written: false });
  });

  it("--apply では計画どおりに書く", async () => {
    const update = vi.fn<SummaryWriter["update"]>().mockResolvedValue(undefined);
    const res = await applySummaryImport(p, { update }, { apply: true });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith([11, 12], {
      shortSummary: "カタログギフト 3,000円相当",
      estimatedValue: 3000,
      estimateValueSource: "company",
    });
    expect(res.written).toBe(true);
  });

  it("行 ID が多いときは D1 の bind 上限に収まるよう分割する", async () => {
    const many = Array.from({ length: MAX_IDS_PER_UPDATE * 2 + 1 }, (_, i) => row({ id: i + 1, shortSummary: null }));
    const bigPlan = planSummaryImport({ tasks: selectSummaryTasks(many), resultsText: result({}), currentRows: many });
    const update = vi.fn<SummaryWriter["update"]>().mockResolvedValue(undefined);
    await applySummaryImport(bigPlan, { update }, { apply: true });
    expect(update.mock.calls.map((c) => c[0].length)).toEqual([MAX_IDS_PER_UPDATE, MAX_IDS_PER_UPDATE, 1]);
  });
});

describe("buildDescriptionUpdateStatements (全文修復の description 書き換え)", () => {
  it("1 行 1 文で旧文と更新時刻を CAS する (IN 束めしない)", () => {
    const stmts = buildDescriptionUpdateStatements(
      [
        { id: 11, oldDescription: "旧文A", updatedAt: 100 },
        { id: 12, oldDescription: "旧文B", updatedAt: 200 },
      ],
      "新全文"
    );
    expect(stmts).toHaveLength(2);
    expect(stmts[0].sql).toBe(
      "UPDATE yutai_benefits SET description = ?, public_facts = NULL, updated_at = (unixepoch()) WHERE id = ? AND description = ? AND updated_at = ?"
    );
    expect(stmts[0].params).toEqual(["新全文", 11, "旧文A", 100]);
    expect(stmts[1].params).toEqual(["新全文", 12, "旧文B", 200]);
  });

  it("空なら文を作らない", () => {
    expect(buildDescriptionUpdateStatements([], "新全文")).toEqual([]);
  });

  it("旧文と新文が同一の行は飛ばす (no-op 再送防止)", () => {
    const stmts = buildDescriptionUpdateStatements(
      [
        { id: 11, oldDescription: "同一文", updatedAt: 100 },
        { id: 12, oldDescription: "旧文B", updatedAt: 200 },
      ],
      "同一文"
    );
    expect(stmts).toHaveLength(1);
    expect(stmts[0].params).toEqual(["同一文", 12, "旧文B", 200]);
  });
});

describe("classifyDescriptionRepair (全文再入の行分類)", () => {
  it.each([
    ["現文=新全文→適用済み", "新全文", "旧文", "新全文", "ALREADY_APPLIED"],
    ["現文=旧文→候補", "旧文", "旧文", "新全文", "CANDIDATE"],
    ["どちらでもない→STOP", "第三文", "旧文", "新全文", "STOP"],
    ["旧文=新文で現文一致→適用済み", "同一文", "同一文", "同一文", "ALREADY_APPLIED"],
  ])("%s", (_name, current, oldDescription, newFull, want) => {
    expect(classifyDescriptionRepair({ current, oldDescription, newFull })).toBe(want);
  });
});

describe("sanitizeEstimatedValue (ローカル LLM 経路から移設。挙動は不変)", () => {
  it("割引系で金券表現が無ければ null", () => {
    expect(sanitizeEstimatedValue("全品10%割引", 1000)).toBeNull();
  });
  it("5 万円未満はそのまま通す", () => {
    expect(sanitizeEstimatedValue("QUOカード 1,000円分", 1000)).toBe(1000);
  });
  it("高額は本文の金額 × 数量に一致するときだけ通す", () => {
    expect(sanitizeEstimatedValue("旅行券 20万円相当", 200000)).toBe(200000);
    expect(sanitizeEstimatedValue("旅行券 20万円相当", 2000000)).toBeNull();
    expect(sanitizeEstimatedValue("宿泊券 30,000円 2枚", 60000)).toBe(60000);
  });
});

describe("assertNotCommittable (掲載文を含むファイルの置き場所)", () => {
  it("gitignore 済みの data-scripts/data/ 配下は通す (未作成のディレクトリでも)", () => {
    expect(() =>
      assertNotCommittable(join(SERVICE_DIR, "data-scripts/data/summary-tasks/not-yet/tasks.jsonl")),
    ).not.toThrow();
  });

  it("リポジトリ内でコミットされ得る場所は止める", () => {
    expect(() => assertNotCommittable(join(SERVICE_DIR, "docs/tasks.jsonl"))).toThrow(/gitignore の対象外/);
  });

  it("追跡中のファイルは止める", () => {
    expect(() => assertNotCommittable(join(SERVICE_DIR, "app.ts"))).toThrow(/追跡されています/);
  });

  it("リポジトリ外は通す", () => {
    const dir = mkdtempSync(join(tmpdir(), "yutai-summary-"));
    try {
      expect(() => assertNotCommittable(join(dir, "results.jsonl"))).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
