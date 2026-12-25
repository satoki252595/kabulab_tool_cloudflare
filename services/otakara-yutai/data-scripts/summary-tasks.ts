/**
 * 優待要約タスクの選定とファイル形式 (提供元に依存しない部分)。
 *
 * 要約 (`yutai_benefits.short_summary`) と推定金額は通常の決定的compiler、または
 * 明示された保存済みreviewed入力を共有契約で検証して採用する。ここからモデルは起動しない。
 * このモジュールは
 *   1. D1 の現行行から「要約が要る (銘柄, 掲載文)」を選び、
 *   2. 外部エージェントへ渡すタスク行の形を決める。
 * D1 / ファイル I/O は CLI (`export-summary-tasks.ts`) 側に置き、ここは純関数に
 * してテストで固定する。
 *
 * タスクの単位は行ではなく `(銘柄コード, 掲載文)`。同じ文言が権利月違いで複数行
 * あり、解釈は文言で決まるため (`benefit-key.ts`)。
 *
 * 「掲載文が変わった行」を別の条件で拾わないのは、`fetch-yutai-full.ts` が
 * 再取得時に解釈を `(銘柄, 掲載文)` の内容キーで戻すので、文言が変わった行は
 * `short_summary` が NULL のまま入り、`missing` で拾えるから。
 */
import { isRecordDate } from "../src/record-date.js";
import { z } from "../../../src/shared/zod-mini.js";
import { benefitKey } from "./benefit-key.js";
import {
  SUMMARY_CONTRACT_VERSION,
  checkSummary,
  missingSummaryConditions,
  isSummaryNumbersGrounded,
  type SummaryViolation,
} from "./summary-contract.js";
import { summaryItemIssues } from "./summary-items.js";

/** D1 から読む 1 行 (yutai_benefits × core_stocks。タスク化 + preimage 用)。 */
export type BenefitRow = {
  id: number;
  stockId: number;
  stockCode: string;
  stockName: string;
  description: string;
  shortSummary: string | null;
  estimatedValue: number | null;
  /** `estimate_value_source`。同値判定 (再送の省略) に使う。 */
  estimateValueSource: string | null;
  minShares: number;
  recordMonth: number;
  recordDate: string | null;
  /** 更新時刻 (unix 秒)。 */
  updatedAt: number;
};

const VIOLATION_RULES = ["annotation", "too_long", "prose", "empty", "internal"] as const satisfies readonly SummaryViolation["rule"][];

/** `taskId` の形式 (`benefitKey` の出力形式)。結果ファイル側のスキーマ検証にも使う。 */
export const TASK_ID_PATTERN = /^[0-9a-f]{16}$/;

const RecipientContext = z.strictObject({
  minShares: z.number().check(z.int(), z.positive()),
  // 0 は公式「随時」専用。暦の 0 月という意味ではない。
  recordMonth: z.number().check(z.int(), z.minimum(0), z.maximum(12)),
  recordDate: z.nullable(z.string()).check(z.refine(isRecordDate, { error: "不正な単発基準日" })),
}).check(z.refine(r => r.recordMonth !== 0 || r.recordDate === null, { error: "随時と単発基準日の混在" }));

/** 同じ掲載文を受け取る実際の株数・権利月。重複を除き順序を固定する。 */
export function recipientContexts(
  rows: readonly Pick<BenefitRow, "minShares" | "recordMonth" | "recordDate">[],
): z.infer<typeof RecipientContext>[] {
  const contexts = new Map<string, z.infer<typeof RecipientContext>>();
  for (const { minShares, recordMonth, recordDate } of rows) {
    const context = RecipientContext.parse({ minShares, recordMonth, recordDate });
    contexts.set(JSON.stringify([minShares, recordMonth, recordDate]), context);
  }
  return [...contexts.values()].sort((a, b) =>
    a.minShares - b.minShares || a.recordMonth - b.recordMonth || String(a.recordDate).localeCompare(String(b.recordDate)),
  );
}

/** タスクファイル 1 行。外部エージェントへの入力。 */
export const SummaryTask = z.strictObject({
    /** `benefitKey(stockCode, description)`。結果の突き合わせキー。 */
    taskId: z.string().check(z.regex(TASK_ID_PATTERN)),
    contractVersion: z.string().check(z.minLength(1)),
    /**
     * missing = 要約が無い / contract_violation = 今の要約が契約違反 /
     * rework = 契約上有効だが内容が誤り (別群の要約・tier 違い・品名や量の抜け) の作り直し。
     */
    reason: z.enum(["missing", "contract_violation", "rework"]),
    violations: z.array(z.enum(VIOLATION_RULES)),
    stockCode: z.string().check(z.minLength(1)),
    stockName: z.string(),
    description: z.string(),
    /** この文言を持つ D1 の行数 (権利月違い等)。作業量の目安。 */
    rowCount: z.number().check(z.int(), z.positive()),
    recipients: z.array(RecipientContext).check(z.minLength(1)),
});
export type SummaryTask = z.infer<typeof SummaryTask>;

export type SelectOptions = {
  /** 契約違反の既存要約だけに絞る (要約が無い行は含めない)。 */
  violationsOnly?: boolean;
  /** 先頭から n 件 (試走用)。 */
  limit?: number;
  /**
   * 指定した内容キー (taskId) の群を理由 `rework` で task 化する。
   * 契約上は有効だが内容が別群のもの・ tier を取り違えた要約 (idx 時代の
   * 貼り付け破損の残存) の作り直し用。キー自体は掲載文を含まないので、
   * 修復計画に列挙して運用者が指定できる。
   */
  retaskKeys?: ReadonlySet<string>;
};

/** 現行行から要約タスクを選ぶ。順序は (銘柄コード, 掲載文) で決定的。 */
export function selectSummaryTasks(
  rows: readonly BenefitRow[],
  opts: SelectOptions = {},
): SummaryTask[] {
  const groups = new Map<
    string,
    { stockCode: string; stockName: string; description: string; summaries: (string | null)[]; values: (number | null)[];
      recipients: Pick<BenefitRow, "minShares" | "recordMonth" | "recordDate">[] }
  >();
  for (const r of rows) {
    const key = benefitKey(r.stockCode, r.description);
    let g = groups.get(key);
    if (!g) {
      g = { stockCode: r.stockCode, stockName: r.stockName, description: r.description, summaries: [], values: [], recipients: [] };
      groups.set(key, g);
    }
    g.summaries.push(r.shortSummary);
    g.values.push(r.estimateValueSource === "company" ? r.estimatedValue : null);
    g.recipients.push({ minShares: r.minShares, recordMonth: r.recordMonth, recordDate: r.recordDate });
  }

  const tasks: SummaryTask[] = [];
  for (const [taskId, g] of groups) {
    const hasMissing = g.summaries.some((s) => s === null);
    let reason: SummaryTask["reason"] | null = null;
    const rules = new Set<SummaryViolation["rule"]>();
    if (hasMissing) {
      reason = "missing";
    } else {
      for (const s of new Set(g.summaries)) {
        for (const v of checkSummary(s as string)) rules.add(v.rule);
      }
      if (rules.size > 0) reason = "contract_violation";
    }
    if (reason === null && g.summaries.some(s => missingSummaryConditions(g.description, s as string).length > 0)) reason = "rework";
    // 既存要約は行ごとの実recipientで照合する。株数・月の異なる別行を
    // まとめた新規生成のcontextに読み替えて、正しい旧要約を誤拒否しない。
    if (reason === null && g.summaries.some((summary, index) =>
      !isSummaryNumbersGrounded(g.description, summary as string, {
        minShares: [g.recipients[index].minShares],
        recordMonths: [g.recipients[index].recordMonth],
        recordDates: [g.recipients[index].recordDate],
      }))) reason = "rework";
    // 数字と条件が合っていても、何がもらえるかが抜けた・取り違えた説明と、隣に出る額と合わない説明は作り直す。
    if (reason === null && g.summaries.some((summary, index) =>
      summaryItemIssues(g.description, summary as string, g.stockName, g.values[index]).length > 0)) reason = "rework";
    if (reason === null && opts.retaskKeys?.has(taskId)) reason = "rework";
    if (reason === null) continue;
    if (opts.violationsOnly && reason !== "contract_violation") continue;
    tasks.push({
      taskId,
      contractVersion: SUMMARY_CONTRACT_VERSION,
      reason,
      violations: VIOLATION_RULES.filter((r) => rules.has(r)),
      stockCode: g.stockCode,
      stockName: g.stockName,
      description: g.description,
      rowCount: g.summaries.length,
      recipients: recipientContexts(g.recipients),
    });
  }

  tasks.sort((a, b) =>
    a.stockCode !== b.stockCode
      ? a.stockCode < b.stockCode ? -1 : 1
      : a.description < b.description ? -1 : a.description > b.description ? 1 : 0,
  );
  return opts.limit !== undefined ? tasks.slice(0, opts.limit) : tasks;
}

/** タスク列を JSONL にする。 */
export function serializeTasks(tasks: readonly SummaryTask[]): string {
  return tasks.map((t) => JSON.stringify(t)).join("\n") + (tasks.length > 0 ? "\n" : "");
}

/**
 * タスクファイルを読む。自分で書き出したファイルなので、形が崩れていたら
 * 行単位ではじかずに全体を止める (ルール2)。`taskId` が掲載文と合わない行は
 * 手で書き換えられたものとして止める (別銘柄へ要約を貼る事故を防ぐ)。
 */
export function parseTaskFile(text: string): SummaryTask[] {
  const out: SummaryTask[] = [];
  const seen = new Set<string>();
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      // Node の JSON.parse エラー文には入力の先頭がそのまま乗る (例: Node 22 の
      // `Unexpected token '架', "架空の掲載文がそのま"... is not valid JSON`)。
      // タスクファイルは自分で書き出したものだが、手で壊れた場合に掲載文の断片が
      // 端末 (message) にも `console.error` の `[cause]` にも出ないよう、
      // 元のエラーは message にも cause にも埋め込まない。
      throw new Error(`タスクファイル ${i + 1} 行目が JSON ではありません`);
    }
    const parsed = SummaryTask.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`タスクファイル ${i + 1} 行目の形が不正です: ${parsed.error.message.slice(0, 300)}`);
    }
    const t = parsed.data;
    if (benefitKey(t.stockCode, t.description) !== t.taskId) {
      throw new Error(`タスクファイル ${i + 1} 行目の taskId が銘柄コードと掲載文に一致しません (手で編集された可能性)`);
    }
    if (seen.has(t.taskId)) {
      throw new Error(`タスクファイル ${i + 1} 行目の taskId ${t.taskId} が重複しています`);
    }
    seen.add(t.taskId);
    out.push(t);
  });
  return out;
}
