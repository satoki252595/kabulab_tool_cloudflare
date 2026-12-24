/**
 * moneyflow (「お金の流れ」ダッシュボード) の Notion 保管
 * (計画: notion-velvet-goose.md「構成」節)。
 *
 * 他サービスと同じく「株式情報」ページ (`NOTION_STOCK_INFO_PAGE_ID`) の直下に
 * 3 つの単一 DB を置く (CLAUDE.md ルール6: 銘柄/業種ごとの子ページ・子DBは量産しない):
 *
 *   1. 「資金フロー｜指標定義」 … 指標ごとの定義 (何を測るか・出典・利用条件・
 *      頻度・限界)。1 指標 1 行。取込の起動時にカタログを upsert する。
 *   2. 「資金フロー｜観測ログ」 … 縦長の事実テーブル。冪等キーは
 *      `期間|指標|区分`。「指標」は 1. への relation。
 *   3. 「資金フロー｜取込ログ」 … 1 回の取込実行につき 1 行 (`price-sync-log.ts`
 *      と同じ「1 実行 1 行」の形。upsert キーを持たず常に新規作成する)。
 *
 * 一次データ (取得した原ファイル) は本モジュールではなく、他サービスと同じ
 * `recordPrimaryData({ service: "moneyflow", ... })` で「一次データ保管」
 * (`NOTION_ARCHIVE_PAGE_ID`) 配下の「一次データ｜moneyflow」へ記録する。
 * 「観測ログ」の「一次データ」列はその記録済みページへの relation で、
 * `ensureObservationsDb()` は **「一次データ｜moneyflow」DB が既に存在する
 * こと** を前提にする。無ければ throw する (推測で relation 先を作らない — ルール2)。
 *
 * (2026-09-27: 当初は専用ページ「資金フロー」(`NOTION_MONEYFLOW_PAGE_ID`)
 * の直下に置く設計だったが、ユーザー決定で既存サービスと同じ配置に変更した。)
 *
 * select 列の選択肢は既存を消さず追加のみ・累積 100 件で throw する
 * (`stock-supplement.ts` の `buildMissingPatch`/`SELECT_OPTIONS_CUMULATIVE_MAX`
 * と同じ設計)。
 *
 * 観測ログの「区分」列は select ではなく rich_text にする (Phase 2〜5 統合時に
 * 変更)。33業種・投資部門・通貨・デリバティブ商品・国地域 (IMF CPIS / BIS /
 * World Bank は数十〜百数十か国) を合わせると区分値は 100 種を確実に超え、
 * select の累積上限に当たって取込が止まるため。区分の大分類は「区分種別」
 * (select・値は固定の少数) で絞り込む。
 */
import {
  createDatabaseOrAdopt,
  findBackupChildByTitle,
  findUniqueBackupChildByTitle,
  queryUniqueRow,
} from "./archive.js";
import { NotionUnknownResultError, assertCursorProgress, notionRequest } from "./client.js";
import type { NotionSelectColor } from "./dataset.js";
import { NotionConfigError, notionEnv } from "./env.js";
import { splitRichText } from "./rich-text.js";

export const MONEYFLOW_DEFS_DB_TITLE = "資金フロー｜指標定義";
export const MONEYFLOW_OBS_DB_TITLE = "資金フロー｜観測ログ";
export const MONEYFLOW_RUNLOG_DB_TITLE = "資金フロー｜取込ログ";
/** `recordPrimaryData({ service: "moneyflow", ... })` が作る一次データ DB のタイトル (archive.ts の命名規約と同一)。 */
export const MONEYFLOW_PRIMARY_DB_TITLE = "一次データ｜moneyflow";

// ---------------------------------------------------------------------------
// 共通: select/multi_select の「足りない列・選択肢だけ足す」パッチ
// (stock-supplement.ts の buildMissingPatch と同じ設計。既存の選択肢は
// 運用者が Notion 上で使っている値なので絶対に消さない)。
// ---------------------------------------------------------------------------

interface NotionPropertyDef {
  id: string;
  type: string;
  select?: { options?: Array<{ name: string }> };
  multi_select?: { options?: Array<{ name: string }> };
}
interface DbSchemaResponse {
  id: string;
  properties: Record<string, NotionPropertyDef>;
}

function optionKindOf(def: unknown): "select" | "multi_select" | undefined {
  const d = def as Record<string, unknown>;
  if (d && typeof d === "object" && "select" in d) return "select";
  if (d && typeof d === "object" && "multi_select" in d) return "multi_select";
  return undefined;
}
function optionsOf(def: unknown, kind: "select" | "multi_select"): Array<{ name: string }> {
  const d = def as Record<string, { options?: Array<{ name: string }> }>;
  return d[kind]?.options ?? [];
}

/** select/multi_select 列に累積してよい選択肢数の安全上限 (stock-supplement.ts と同値)。 */
const SELECT_OPTIONS_CUMULATIVE_MAX = 100;

/**
 * 「足りない列だけ足す」差分パッチを作る (stock-supplement.ts の
 * `buildMissingPatch` と同じロジック)。列自体が無ければ丸ごと追加。
 * select/multi_select は既存の選択肢を保ったまま無い選択肢だけ追加し、
 * 累積数が上限を超えるパッチは送らず throw する。
 */
function buildMissingPatch(
  current: Record<string, NotionPropertyDef>,
  want: Record<string, unknown>
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [name, wantDef] of Object.entries(want)) {
    const cur = current[name];
    if (!cur) {
      patch[name] = wantDef;
      continue;
    }
    const wantType = Object.keys(wantDef as Record<string, unknown>)[0];
    if (cur.type !== wantType) {
      // 既存列の型が期待と違う (例: 旧スキーマで select だった「区分」) まま
      // 書き込むと Notion が 400 を返すか値が黙って欠落する。型変更は既存値の
      // 変換を伴うため自動ではやらず、運用者に判断を委ねる (ルール2)。
      throw new Error(
        `moneyflow buildMissingPatch: 列「${name}」の型が ${cur.type} ですが ${wantType} を期待しています。` +
          `Notion 上で列の型を ${wantType} に変更するか、列を削除してから再実行してください。`
      );
    }
    const kind = optionKindOf(wantDef);
    if (kind && cur.type === kind) {
      const curOptions = optionsOf(cur, kind);
      const wantOptions = optionsOf(wantDef, kind);
      const curNames = new Set(curOptions.map((o) => o.name));
      const missingOptions = wantOptions.filter((o) => !curNames.has(o.name));
      if (missingOptions.length > 0) {
        const cumulative = curOptions.length + missingOptions.length;
        if (cumulative > SELECT_OPTIONS_CUMULATIVE_MAX) {
          throw new Error(
            `moneyflow buildMissingPatch: 列「${name}」の累積選択肢数が上限 ${SELECT_OPTIONS_CUMULATIVE_MAX} を超えます ` +
              `(既存 ${curOptions.length} 件 + 追加 ${missingOptions.length} 件 = ${cumulative} 件)。` +
              `運営判断で Notion 側の不要な選択肢を手動整理するか、区分の追加方針を見直してください。`
          );
        }
        patch[name] = { [kind]: { options: [...curOptions, ...missingOptions] } };
      }
    }
  }
  return patch;
}

// ---------------------------------------------------------------------------
// 共通: query 応答のページプロパティを「書こうとしている値」と比べる
// (同値なら PATCH を省き、再実行時の Notion 書込を減らす)
// ---------------------------------------------------------------------------

/** Notion の query 応答に載るページプロパティ (行の比較に必要な型だけ)。 */
type NotionPagePropertyValue = {
  type?: string;
  title?: Array<{ plain_text?: string }>;
  rich_text?: Array<{ plain_text?: string }>;
  relation?: Array<{ id: string }>;
  date?: { start?: string | null } | null;
  select?: { name?: string } | null;
  number?: number | null;
  checkbox?: boolean;
  url?: string | null;
};

const normalizeId = (id: string): string => id.replace(/-/g, "").toLowerCase();
const plainOf = (parts: Array<{ plain_text?: string }> | undefined): string | undefined =>
  parts === undefined ? undefined : parts.map((p) => p.plain_text ?? "").join("");

// ---------------------------------------------------------------------------
// 1. 資金フロー｜指標定義
// ---------------------------------------------------------------------------

/** 何を測るか (フロー/ストックの種別)。誤解を招かないよう指標定義の説明文と対で使う。 */
/**
 * 「何を測るか」(フロー/ストック等の種別)。
 *   - 純買い越し: 買い-売り (ネット)。資金の向きを表す
 *   - 売買代金: 売り+買いのグロス。注目度であって資金の向きではない
 *   - 残高 / 建玉: ある時点のストック (期間の流れではない)
 *   - 設定解約: 投信・REIT の設定額-解約額 (純流入に近いフロー)
 *   - 損益: 取引の損益 (例: 店頭FXの預託証拠金の増減のうち損益要因)。資金流入ではない
 *   - 価格: 価格・指数の水準や騰落。取引額そのものではない
 *   - 推定: 他の統計から推計した値
 */
export type MoneyflowFlowType =
  | "純買い越し"
  | "売買代金"
  | "シェア"
  | "残高"
  | "建玉"
  | "設定解約"
  | "比率"
  | "損益"
  | "価格"
  | "推定";
export type MoneyflowFrequency = "日次" | "週次" | "月次" | "四半期" | "半期" | "年次" | "不定期";
/**
 * 利用条件。「要確認」は利用規約・商用可否が取得元で明示されておらず未確認のもの
 * (本機能は非公開のため取り込むが、公開面へは出さない)。personal-only に
 * 丸めず未確認であることをそのまま残す (ルール1: 由来を曖昧にしない)。
 */
export type MoneyflowLicense = "personal-only" | "attribution-required" | "public-domain" | "要確認";
export type MoneyflowRequirement = "R1" | "R2" | "R3" | "R4";

const FLOW_TYPE_VALUES: readonly MoneyflowFlowType[] = [
  "純買い越し",
  "売買代金",
  "シェア",
  "残高",
  "建玉",
  "設定解約",
  "比率",
  "損益",
  "価格",
  "推定",
];
const FREQUENCY_VALUES: readonly MoneyflowFrequency[] = ["日次", "週次", "月次", "四半期", "半期", "年次", "不定期"];
const LICENSE_VALUES: readonly MoneyflowLicense[] = [
  "personal-only",
  "attribution-required",
  "public-domain",
  "要確認",
];
const REQUIREMENT_VALUES: readonly MoneyflowRequirement[] = ["R1", "R2", "R3", "R4"];

const FLOW_TYPE_OPTIONS: Array<{ name: MoneyflowFlowType; color: NotionSelectColor }> = [
  { name: "純買い越し", color: "blue" },
  { name: "売買代金", color: "default" },
  { name: "シェア", color: "default" },
  { name: "残高", color: "gray" },
  { name: "建玉", color: "gray" },
  { name: "設定解約", color: "purple" },
  { name: "比率", color: "default" },
  { name: "損益", color: "red" },
  { name: "価格", color: "brown" },
  { name: "推定", color: "orange" },
];
const FREQUENCY_OPTIONS: Array<{ name: MoneyflowFrequency; color: NotionSelectColor }> = [
  { name: "日次", color: "green" },
  { name: "週次", color: "blue" },
  { name: "月次", color: "purple" },
  { name: "四半期", color: "pink" },
  { name: "半期", color: "orange" },
  { name: "年次", color: "brown" },
  { name: "不定期", color: "gray" },
];
const LICENSE_OPTIONS: Array<{ name: MoneyflowLicense; color: NotionSelectColor }> = [
  { name: "personal-only", color: "red" },
  { name: "attribution-required", color: "orange" },
  { name: "public-domain", color: "green" },
  { name: "要確認", color: "gray" },
];
const REQUIREMENT_OPTIONS: Array<{ name: MoneyflowRequirement; color: NotionSelectColor }> = [
  { name: "R1", color: "blue" },
  { name: "R2", color: "purple" },
  { name: "R3", color: "pink" },
  { name: "R4", color: "yellow" },
];

export function isMoneyflowFlowType(v: string): v is MoneyflowFlowType {
  return (FLOW_TYPE_VALUES as readonly string[]).includes(v);
}
export function isMoneyflowFrequency(v: string): v is MoneyflowFrequency {
  return (FREQUENCY_VALUES as readonly string[]).includes(v);
}
export function isMoneyflowLicense(v: string): v is MoneyflowLicense {
  return (LICENSE_VALUES as readonly string[]).includes(v);
}
export function isMoneyflowRequirement(v: string): v is MoneyflowRequirement {
  return (REQUIREMENT_VALUES as readonly string[]).includes(v);
}

export const MONEYFLOW_DEFS_PROPS = {
  key: "指標キー",
  displayName: "表示名",
  requirement: "要件",
  flowType: "何を測るか",
  description: "説明",
  sourceUrl: "出典URL",
  license: "利用条件",
  frequency: "頻度",
  limitations: "限界",
} as const;

function buildDefsDbProperties(): Record<string, unknown> {
  return {
    [MONEYFLOW_DEFS_PROPS.key]: { title: {} },
    [MONEYFLOW_DEFS_PROPS.displayName]: { rich_text: {} },
    [MONEYFLOW_DEFS_PROPS.requirement]: { select: { options: REQUIREMENT_OPTIONS } },
    [MONEYFLOW_DEFS_PROPS.flowType]: { select: { options: FLOW_TYPE_OPTIONS } },
    [MONEYFLOW_DEFS_PROPS.description]: { rich_text: {} },
    [MONEYFLOW_DEFS_PROPS.sourceUrl]: { url: {} },
    [MONEYFLOW_DEFS_PROPS.license]: { select: { options: LICENSE_OPTIONS } },
    [MONEYFLOW_DEFS_PROPS.frequency]: { select: { options: FREQUENCY_OPTIONS } },
    [MONEYFLOW_DEFS_PROPS.limitations]: { rich_text: {} },
  };
}

let cachedDefsDbId: string | null = null;

/**
 * 「資金フロー｜指標定義」DB を確保する (無ければ作成、あれば不足列/選択肢だけ足す)。
 * 発見順: `NOTION_MONEYFLOW_DEFS_DB_ID` (固定) → Search 完全一致 → 新規作成
 * (`stock-supplement.ts` の `ensureSupplementDb` と同じ流儀)。
 */
export async function ensureIndicatorDefsDb(): Promise<{ dbId: string }> {
  if (cachedDefsDbId) return { dbId: cachedDefsDbId };
  const want = buildDefsDbProperties();

  let dbId = notionEnv.NOTION_MONEYFLOW_DEFS_DB_ID() ?? null;
  if (!dbId) {
    dbId = await findBackupChildByTitle({
      parentPageId: notionEnv.NOTION_STOCK_INFO_PAGE_ID(),
      title: MONEYFLOW_DEFS_DB_TITLE,
      kind: "database",
    });
  }

  if (!dbId) {
    const res = await createDatabaseOrAdopt<DbSchemaResponse>(
      {
        parent: { type: "page_id", page_id: notionEnv.NOTION_STOCK_INFO_PAGE_ID() },
        title: [{ type: "text", text: { content: MONEYFLOW_DEFS_DB_TITLE } }],
        properties: want,
      },
      () =>
        findUniqueBackupChildByTitle({
          parentPageId: notionEnv.NOTION_STOCK_INFO_PAGE_ID(),
          title: MONEYFLOW_DEFS_DB_TITLE,
          kind: "database",
        })
    );
    if (res.created) {
      cachedDefsDbId = res.id;
      return { dbId: res.id };
    }
    // adopted → 下の schema 検証へ進む (同名の古い DB かもしれないため)。
    dbId = res.id;
  }

  const schema = await notionRequest<DbSchemaResponse>("GET", `/databases/${dbId}`);
  const patch = buildMissingPatch(schema.properties, want);
  if (Object.keys(patch).length > 0) {
    await notionRequest("PATCH", `/databases/${dbId}`, { properties: patch });
  }
  cachedDefsDbId = dbId;
  return { dbId };
}

export interface IndicatorDefInput {
  key: string;
  displayName: string;
  requirement: MoneyflowRequirement;
  flowType: MoneyflowFlowType;
  /** 平易な説明 + 正確な定義 (誤解しやすい点は明示的に否定する)。長文は自動分割。 */
  description: string;
  sourceUrl: string;
  license: MoneyflowLicense;
  frequency: MoneyflowFrequency;
  /** 何が測れないか・近似の限界。 */
  limitations: string;
}

interface DefRowHit {
  id: string;
  properties?: Record<string, NotionPagePropertyValue>;
}

async function findDefRowByKey(dbId: string, key: string): Promise<DefRowHit | null> {
  return queryUniqueRow<DefRowHit>(
    dbId,
    { property: MONEYFLOW_DEFS_PROPS.key, title: { equals: key } },
    `moneyflow 指標定義の重複 key=${key} を選ばず保全停止`
  );
}

/**
 * 既存の指標定義行が今回の定義と完全一致するか (純関数)。読めない・形が違う
 * ときは不一致扱いで上書きへ倒す (古い定義文を黙って残さない)。
 */
export function indicatorDefRowMatches(
  existing: Record<string, NotionPagePropertyValue> | undefined,
  input: IndicatorDefInput
): boolean {
  if (!existing) return false;
  const p = MONEYFLOW_DEFS_PROPS;
  return [
    plainOf(existing[p.key]?.title) === input.key,
    plainOf(existing[p.displayName]?.rich_text) === input.displayName,
    existing[p.requirement]?.select?.name === input.requirement,
    existing[p.flowType]?.select?.name === input.flowType,
    plainOf(existing[p.description]?.rich_text) === input.description,
    existing[p.sourceUrl]?.url === input.sourceUrl,
    existing[p.license]?.select?.name === input.license,
    existing[p.frequency]?.select?.name === input.frequency,
    plainOf(existing[p.limitations]?.rich_text) === input.limitations,
  ].every(Boolean);
}

function buildDefRowProperties(input: IndicatorDefInput): Record<string, unknown> {
  return {
    [MONEYFLOW_DEFS_PROPS.key]: { title: [{ text: { content: input.key } }] },
    [MONEYFLOW_DEFS_PROPS.displayName]: { rich_text: splitRichText(input.displayName) },
    [MONEYFLOW_DEFS_PROPS.requirement]: { select: { name: input.requirement } },
    [MONEYFLOW_DEFS_PROPS.flowType]: { select: { name: input.flowType } },
    [MONEYFLOW_DEFS_PROPS.description]: { rich_text: splitRichText(input.description) },
    [MONEYFLOW_DEFS_PROPS.sourceUrl]: { url: input.sourceUrl },
    [MONEYFLOW_DEFS_PROPS.license]: { select: { name: input.license } },
    [MONEYFLOW_DEFS_PROPS.frequency]: { select: { name: input.frequency } },
    [MONEYFLOW_DEFS_PROPS.limitations]: { rich_text: splitRichText(input.limitations) },
  };
}

export interface UpsertIndicatorDefResult {
  pageId: string;
  outcome: "created" | "updated" | "unchanged";
}

/** 指標キーで upsert する (取込の起動時にカタログを同期する用。同一定義なら書き込まない)。 */
export async function upsertIndicatorDef(
  dbId: string,
  input: IndicatorDefInput
): Promise<UpsertIndicatorDefResult> {
  const props = buildDefRowProperties(input);
  const existing = await findDefRowByKey(dbId, input.key);
  if (existing) {
    if (indicatorDefRowMatches(existing.properties, input)) {
      return { pageId: existing.id, outcome: "unchanged" };
    }
    await notionRequest("PATCH", `/pages/${existing.id}`, { properties: props });
    return { pageId: existing.id, outcome: "updated" };
  }
  const created = await notionRequest<{ id?: unknown } | null>("POST", "/pages", {
    parent: { database_id: dbId },
    properties: props,
  });
  if (typeof created?.id !== "string" || created.id.trim().length === 0) {
    throw new NotionUnknownResultError(`moneyflow 指標定義の作成応答に有効なIDがないため保全停止 (再送しない): key=${input.key}`);
  }
  return { pageId: created.id, outcome: "created" };
}

// ---------------------------------------------------------------------------
// 2. 資金フロー｜観測ログ
// ---------------------------------------------------------------------------

/**
 * 区分の大分類。「区分」列 (rich_text) の値がどの軸の値かを表す。
 *   - 市場: 取引所の市場区分・商品市場 (例: プライム、ETF市場)
 *   - 通貨: 通貨・通貨ペア
 *   - 商品: 個別の金融商品・契約 (例: 日経225先物、ビットコイン)
 *   - 全体: 区分を持たない合計値 (例: 暗号資産市場全体の時価総額)
 */
export type MoneyflowCategoryKind = "業種" | "投資部門" | "資産クラス" | "国地域" | "市場" | "通貨" | "商品" | "全体";
/**
 * 観測値の単位。金額は取得元の単位 (千円・百万円・億円) から **円** に換算して
 * 保存する (取得元をまたいだ比較で桁を取り違えないため)。米ドル建ては米ドルの
 * まま (為替換算は推定を混ぜるためしない)。比率は 0〜1 の小数 (0.123 = 12.3%)、
 * 「%ポイント」は金利等の差 (0.05 = 0.05%ポイント) をそのままの数で持つ。
 */
export type MoneyflowUnit =
  | "円"
  | "米ドル"
  | "株"
  | "枚"
  | "口座"
  | "比率"
  | "%ポイント"
  | "ポイント"
  | "件"
  | "社";
export type MoneyflowMeasureKind = "実測" | "推定";

const CATEGORY_KIND_VALUES: readonly MoneyflowCategoryKind[] = [
  "業種",
  "投資部門",
  "資産クラス",
  "国地域",
  "市場",
  "通貨",
  "商品",
  "全体",
];
const UNIT_VALUES: readonly MoneyflowUnit[] = ["円", "米ドル", "株", "枚", "口座", "比率", "%ポイント", "ポイント", "件", "社"];
const MEASURE_KIND_VALUES: readonly MoneyflowMeasureKind[] = ["実測", "推定"];

const CATEGORY_KIND_OPTIONS: Array<{ name: MoneyflowCategoryKind; color: NotionSelectColor }> = [
  { name: "業種", color: "blue" },
  { name: "投資部門", color: "purple" },
  { name: "資産クラス", color: "pink" },
  { name: "国地域", color: "yellow" },
  { name: "市場", color: "green" },
  { name: "通貨", color: "orange" },
  { name: "商品", color: "brown" },
  { name: "全体", color: "gray" },
];
const UNIT_OPTIONS: Array<{ name: MoneyflowUnit; color: NotionSelectColor }> = UNIT_VALUES.map((name) => ({
  name,
  color: "default",
}));
const MEASURE_KIND_OPTIONS: Array<{ name: MoneyflowMeasureKind; color: NotionSelectColor }> = [
  { name: "実測", color: "green" },
  { name: "推定", color: "orange" },
];

export function isMoneyflowCategoryKind(v: string): v is MoneyflowCategoryKind {
  return (CATEGORY_KIND_VALUES as readonly string[]).includes(v);
}
export function isMoneyflowUnit(v: string): v is MoneyflowUnit {
  return (UNIT_VALUES as readonly string[]).includes(v);
}
export function isMoneyflowMeasureKind(v: string): v is MoneyflowMeasureKind {
  return (MEASURE_KIND_VALUES as readonly string[]).includes(v);
}

export const MONEYFLOW_OBS_PROPS = {
  /** title。冪等キー (従来 `期間|指標キー|区分` / 新様式は内訳7セグメント。observationKey 参照) */
  key: "キー",
  indicator: "指標",
  period: "対象期間",
  periodStart: "期間開始",
  periodEnd: "期間終了",
  category: "区分",
  categoryKind: "区分種別",
  marketSegment: "市場区分",
  investorCategory: "投資部門",
  tradeType: "取引種別",
  parentCategory: "親区分",
  categoryLevel: "区分階層",
  publicationDate: "公表日",
  value: "値",
  unit: "単位",
  changeFromPrev: "前期比",
  approximate: "近似フラグ",
  measureKind: "実測推定",
  primaryData: "一次データ",
} as const;

function buildObsDbProperties(args: { defsDbId: string; primaryDataDbId: string }): Record<string, unknown> {
  return {
    [MONEYFLOW_OBS_PROPS.key]: { title: {} },
    [MONEYFLOW_OBS_PROPS.indicator]: {
      relation: { database_id: args.defsDbId, type: "single_property", single_property: {} },
    },
    [MONEYFLOW_OBS_PROPS.period]: { rich_text: {} },
    [MONEYFLOW_OBS_PROPS.periodStart]: { date: {} },
    [MONEYFLOW_OBS_PROPS.periodEnd]: { date: {} },
    [MONEYFLOW_OBS_PROPS.category]: { rich_text: {} },
    [MONEYFLOW_OBS_PROPS.categoryKind]: { select: { options: CATEGORY_KIND_OPTIONS } },
    [MONEYFLOW_OBS_PROPS.marketSegment]: { rich_text: {} },
    [MONEYFLOW_OBS_PROPS.investorCategory]: { rich_text: {} },
    [MONEYFLOW_OBS_PROPS.tradeType]: { rich_text: {} },
    [MONEYFLOW_OBS_PROPS.parentCategory]: { rich_text: {} },
    [MONEYFLOW_OBS_PROPS.categoryLevel]: { number: {} },
    [MONEYFLOW_OBS_PROPS.publicationDate]: { date: {} },
    [MONEYFLOW_OBS_PROPS.value]: { number: {} },
    [MONEYFLOW_OBS_PROPS.unit]: { select: { options: UNIT_OPTIONS } },
    [MONEYFLOW_OBS_PROPS.changeFromPrev]: { number: {} },
    [MONEYFLOW_OBS_PROPS.approximate]: { checkbox: {} },
    [MONEYFLOW_OBS_PROPS.measureKind]: { select: { options: MEASURE_KIND_OPTIONS } },
    [MONEYFLOW_OBS_PROPS.primaryData]: {
      relation: { database_id: args.primaryDataDbId, type: "single_property", single_property: {} },
    },
  };
}

let cachedObsDbId: string | null = null;

/**
 * 「資金フロー｜観測ログ」DB を確保する。
 *
 * @throws 「一次データ｜moneyflow」DB がまだ存在しない場合 (この DB の
 *   「一次データ」relation 列の作成に必要。呼び出し順序として、その回の
 *   取込で `recordPrimaryData({ service: "moneyflow", ... })` を先に
 *   呼んでいることが前提 — 推測で relation 先を作らない、ルール2)。
 */
export async function ensureObservationsDb(): Promise<{ dbId: string }> {
  const { dbId: defsDbId } = await ensureIndicatorDefsDb();

  const primaryDataDbId = await findBackupChildByTitle({
    parentPageId: notionEnv.NOTION_ARCHIVE_PAGE_ID(),
    title: MONEYFLOW_PRIMARY_DB_TITLE,
    kind: "database",
  });
  if (!primaryDataDbId) {
    throw new Error(
      `ensureObservationsDb: 「${MONEYFLOW_PRIMARY_DB_TITLE}」DB がまだ存在しません。` +
        `recordPrimaryData({ service: "moneyflow", ... }) を` +
        `先に呼んで一次データを記録してください (観測ログの「一次データ」列は relation のため、` +
        `関連先 DB が実在しないと作成できません)。`
    );
  }

  if (cachedObsDbId) return { dbId: cachedObsDbId };

  const want = buildObsDbProperties({ defsDbId, primaryDataDbId });

  let dbId = notionEnv.NOTION_MONEYFLOW_OBS_DB_ID() ?? null;
  if (!dbId) {
    dbId = await findBackupChildByTitle({
      parentPageId: notionEnv.NOTION_STOCK_INFO_PAGE_ID(),
      title: MONEYFLOW_OBS_DB_TITLE,
      kind: "database",
    });
  }

  if (!dbId) {
    const res = await createDatabaseOrAdopt<DbSchemaResponse>(
      {
        parent: { type: "page_id", page_id: notionEnv.NOTION_STOCK_INFO_PAGE_ID() },
        title: [{ type: "text", text: { content: MONEYFLOW_OBS_DB_TITLE } }],
        properties: want,
      },
      () =>
        findUniqueBackupChildByTitle({
          parentPageId: notionEnv.NOTION_STOCK_INFO_PAGE_ID(),
          title: MONEYFLOW_OBS_DB_TITLE,
          kind: "database",
        })
    );
    if (res.created) {
      cachedObsDbId = res.id;
      return { dbId: res.id };
    }
    // adopted → 下の schema 検証へ進む (同名の古い DB かもしれないため)。
    dbId = res.id;
  }

  const schema = await notionRequest<DbSchemaResponse>("GET", `/databases/${dbId}`);
  const patch = buildMissingPatch(schema.properties, want);
  if (Object.keys(patch).length > 0) {
    await notionRequest("PATCH", `/databases/${dbId}`, { properties: patch });
  }
  cachedObsDbId = dbId;
  return { dbId };
}

export interface ObservationInput {
  /** 対象期間の表示ラベル (例: "2026-W38"、月次なら "2026-08" 等)。 */
  period: string;
  /** 月次原本が年月のみを示す場合は両端を null で保持する。 */
  periodStart: string | null;
  periodEnd: string | null;
  /** 冪等キーの一部として使う指標キー (`IndicatorDefInput.key` と同じ値)。 */
  indicatorKey: string;
  /** upsertIndicatorDef の結果 pageId (「指標」relation の値)。 */
  indicatorPageId: string;
  category: string;
  categoryKind: MoneyflowCategoryKind;
  /**
   * 新様式 JPX (投資部門・信用) 用の名前付き内訳。既存 27 取得元は未設定のまま
   * (optional + nullable) で従来キー `期間|指標|区分` の境界を維持する。
   * 設定時は冪等キーが `期間|指標|市場|投資部門|取引種別|親区分|階層` になり、
   * `category` は表示ラベルのみ (キーから外れる)。tradeType/parent/level/
   * publication 等を `category` 文字列へ詰めない (新標準)。
   */
  marketSegment?: string | null;
  investorCategory?: string | null;
  tradeType?: string | null;
  parentCategory?: string | null;
  categoryLevel?: number | null;
  /**
   * 公式の公表日 (YYYY-MM-DD)。取得日での代用は禁止し、未確認は null。
   * 冪等キーには含めない (保存比較の対象)。
   */
  publicationDate?: string | null;
  value: number;
  unit: MoneyflowUnit;
  /** 前期比。求まらない (初回等) 場合は null (捏造しない)。 */
  changeFromPrev: number | null;
  approximate: boolean;
  measureKind: MoneyflowMeasureKind;
  /** この観測が由来する一次データの Notion ページ ID。単一ファイルに紐付かない
   *  (例: D1 集計から直接算出した観測) 場合は null。 */
  primaryDataPageId: string | null;
}

/**
 * 冪等キーを組み立てる。新内訳 5 項目 (市場/投資部門/取引種別/親区分/階層) が
 * すべて未設定なら従来の `期間|指標キー|区分` (既存取得元の再取込不要の境界)。
 * 1 つでも設定されていれば新様式キー
 * `期間|指標|市場|投資部門|取引種別|親区分|階層` (固定7セグメント。未設定欄は空)。
 * `publicationDate` はどちらのキーにも含めない (保存比較のみ)。
 */
export function observationKey(
  input: Pick<
    ObservationInput,
    | "period"
    | "indicatorKey"
    | "category"
    | "marketSegment"
    | "investorCategory"
    | "tradeType"
    | "parentCategory"
    | "categoryLevel"
    | "publicationDate"
  >
): string {
  const dims = [
    input.marketSegment ?? null,
    input.investorCategory ?? null,
    input.tradeType ?? null,
    input.parentCategory ?? null,
    input.categoryLevel ?? null,
  ];
  if (dims.every((d) => d === null)) {
    return `${input.period}|${input.indicatorKey}|${input.category}`;
  }
  const seg = (v: string | number | null | undefined): string => (v === null || v === undefined ? "" : String(v));
  return `${input.period}|${input.indicatorKey}|${seg(input.marketSegment)}|${seg(input.investorCategory)}|${seg(input.tradeType)}|${seg(input.parentCategory)}|${seg(input.categoryLevel)}`;
}

function buildObsRowProperties(input: ObservationInput): Record<string, unknown> {
  if ((input.periodStart === null || input.periodEnd === null) &&
      !(input.periodStart === null && input.periodEnd === null && /^\d{4}-(0[1-9]|1[0-2])$/.test(input.period))) {
    throw new Error("moneyflow 観測: 期間日付の欠損は年月が確定した月次の両端nullのみ許可します");
  }
  return {
    [MONEYFLOW_OBS_PROPS.key]: { title: [{ text: { content: observationKey(input) } }] },
    [MONEYFLOW_OBS_PROPS.indicator]: { relation: [{ id: input.indicatorPageId }] },
    [MONEYFLOW_OBS_PROPS.period]: { rich_text: splitRichText(input.period) },
    [MONEYFLOW_OBS_PROPS.periodStart]: { date: input.periodStart === null ? null : { start: input.periodStart } },
    [MONEYFLOW_OBS_PROPS.periodEnd]: { date: input.periodEnd === null ? null : { start: input.periodEnd } },
    [MONEYFLOW_OBS_PROPS.category]: { rich_text: splitRichText(input.category) },
    [MONEYFLOW_OBS_PROPS.categoryKind]: { select: { name: input.categoryKind } },
    [MONEYFLOW_OBS_PROPS.marketSegment]: { rich_text: splitRichText(input.marketSegment ?? "") },
    [MONEYFLOW_OBS_PROPS.investorCategory]: { rich_text: splitRichText(input.investorCategory ?? "") },
    [MONEYFLOW_OBS_PROPS.tradeType]: { rich_text: splitRichText(input.tradeType ?? "") },
    [MONEYFLOW_OBS_PROPS.parentCategory]: { rich_text: splitRichText(input.parentCategory ?? "") },
    [MONEYFLOW_OBS_PROPS.categoryLevel]: { number: input.categoryLevel ?? null },
    [MONEYFLOW_OBS_PROPS.publicationDate]:
      input.publicationDate ? { date: { start: input.publicationDate } } : { date: null },
    [MONEYFLOW_OBS_PROPS.value]: { number: input.value },
    [MONEYFLOW_OBS_PROPS.unit]: { select: { name: input.unit } },
    [MONEYFLOW_OBS_PROPS.changeFromPrev]: { number: input.changeFromPrev },
    [MONEYFLOW_OBS_PROPS.approximate]: { checkbox: input.approximate },
    [MONEYFLOW_OBS_PROPS.measureKind]: { select: { name: input.measureKind } },
    [MONEYFLOW_OBS_PROPS.primaryData]: {
      relation: input.primaryDataPageId ? [{ id: input.primaryDataPageId }] : [],
    },
  };
}

interface ObsRowHit {
  id: string;
  properties?: Record<string, NotionPagePropertyValue>;
}

async function findObsRowByKey(dbId: string, key: string): Promise<ObsRowHit | null> {
  return queryUniqueRow<ObsRowHit>(
    dbId,
    { property: MONEYFLOW_OBS_PROPS.key, title: { equals: key } },
    `moneyflow 観測ログの重複 key=${key} を選ばず保全停止`
  );
}

/** 冪等キー (observationKey) の行が観測ログに既にあるか (取込完了判定に使う)。 */
export async function observationExists(dbId: string, key: string): Promise<boolean> {
  return (await findObsRowByKey(dbId, key)) !== null;
}

/**
 * 既存行のプロパティが今回書こうとしている値と完全に一致するか (純関数)。
 * 一致すれば PATCH を省く (再実行時の Notion 書込を 2 req→1 req/行に減らす。
 * 値が 1 つでも違えば従来どおり上書きする)。照合前に 19 プロパティ全ての
 * 存在・型を検査し、欠落は null/空の既定値で誤一致させず「一致しない」扱いに
 * して上書きへ倒す (黙って古い値を残さない。present-null は受理する)。
 */
type ObsPropShape = "title" | "rich_text" | "relation" | "date" | "number" | "checkbox" | "select";

/**
 * `buildObsRowProperties` が必ず書く 19 プロパティと期待する形。
 * 照合前に type 判別子・存在・要素型まで検査し、欠落・型違い・
 * 不正要素を null/空の既定値で誤一致させない (present-null・空配列は
 * 受理・absent/不正形は拒否を区別する)。
 */
function obsRowShapeTable(): ReadonlyArray<readonly [string, ObsPropShape]> {
  const p = MONEYFLOW_OBS_PROPS;
  return [
    [p.key, "title"],
    [p.indicator, "relation"],
    [p.period, "rich_text"],
    [p.periodStart, "date"],
    [p.periodEnd, "date"],
    [p.category, "rich_text"],
    [p.categoryKind, "select"],
    [p.marketSegment, "rich_text"],
    [p.investorCategory, "rich_text"],
    [p.tradeType, "rich_text"],
    [p.parentCategory, "rich_text"],
    [p.categoryLevel, "number"],
    [p.publicationDate, "date"],
    [p.value, "number"],
    [p.unit, "select"],
    [p.changeFromPrev, "number"],
    [p.approximate, "checkbox"],
    [p.measureKind, "select"],
    [p.primaryData, "relation"],
  ];
}

function obsPropHasShape(value: unknown, shape: ObsPropShape): boolean {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.type !== shape) return false;
  const textElements = (arr: unknown): boolean =>
    Array.isArray(arr) &&
    arr.every(
      (el) => typeof el === "object" && el !== null && typeof (el as Record<string, unknown>).plain_text === "string"
    );
  switch (shape) {
    case "title":
      return textElements(v.title);
    case "rich_text":
      return textElements(v.rich_text);
    case "relation":
      return (
        (!Object.hasOwn(v, "has_more") || v.has_more === false) &&
        Array.isArray(v.relation) &&
        v.relation.every(
          (el) =>
            typeof el === "object" &&
            el !== null &&
            typeof (el as Record<string, unknown>).id === "string" &&
            ((el as Record<string, unknown>).id as string) !== ""
        )
      );
    case "number":
      return (typeof v.number === "number" && Number.isFinite(v.number)) || v.number === null;
    case "checkbox":
      return typeof v.checkbox === "boolean";
    case "date":
      return (
        v.date === null ||
        (typeof v.date === "object" &&
          v.date !== null &&
          typeof (v.date as Record<string, unknown>).start === "string")
      );
    case "select":
      return (
        typeof v.select === "object" &&
        v.select !== null &&
        typeof (v.select as Record<string, unknown>).name === "string"
      );
  }
}

export function observationRowMatches(
  existing: Record<string, NotionPagePropertyValue> | undefined,
  input: ObservationInput
): boolean {
  if (!existing) return false;
  for (const [name, shape] of obsRowShapeTable()) {
    if (!obsPropHasShape(existing[name], shape)) return false;
  }
  const p = MONEYFLOW_OBS_PROPS;
  const rel = (name: string): string[] | undefined => existing[name]?.relation?.map((r) => normalizeId(r.id));
  const wantPrimary = input.primaryDataPageId ? [normalizeId(input.primaryDataPageId)] : [];
  const checks: boolean[] = [
    plainOf(existing[p.key]?.title) === observationKey(input),
    JSON.stringify(rel(p.indicator)) === JSON.stringify([normalizeId(input.indicatorPageId)]),
    plainOf(existing[p.period]?.rich_text) === input.period,
    input.periodStart === null ? existing[p.periodStart]?.date === null : existing[p.periodStart]?.date?.start === input.periodStart,
    input.periodEnd === null ? existing[p.periodEnd]?.date === null : existing[p.periodEnd]?.date?.start === input.periodEnd,
    plainOf(existing[p.category]?.rich_text) === input.category,
    existing[p.categoryKind]?.select?.name === input.categoryKind,
    (plainOf(existing[p.marketSegment]?.rich_text) ?? "") === (input.marketSegment ?? ""),
    (plainOf(existing[p.investorCategory]?.rich_text) ?? "") === (input.investorCategory ?? ""),
    (plainOf(existing[p.tradeType]?.rich_text) ?? "") === (input.tradeType ?? ""),
    (plainOf(existing[p.parentCategory]?.rich_text) ?? "") === (input.parentCategory ?? ""),
    (existing[p.categoryLevel]?.number ?? null) === (input.categoryLevel ?? null),
    (existing[p.publicationDate]?.date?.start ?? null) === (input.publicationDate ?? null),
    existing[p.value]?.number === input.value,
    existing[p.unit]?.select?.name === input.unit,
    existing[p.changeFromPrev]?.number === input.changeFromPrev,
    existing[p.approximate]?.checkbox === input.approximate,
    existing[p.measureKind]?.select?.name === input.measureKind,
    JSON.stringify(rel(p.primaryData)) === JSON.stringify(wantPrimary),
  ];
  return checks.every(Boolean);
}

export interface UpsertObservationResult {
  pageId: string;
  outcome: "created" | "updated" | "unchanged";
}

const OBSERVATION_PRECHECK_BATCH_SIZE = 50;

/** 完全な保存page群にも使う純比較。欠落/変更はmap不在で、fresh upsertへ渡す。 */
export function matchUnchangedObservationRows(
  dbId: string,
  inputs: readonly ObservationInput[],
  nativeRows: readonly unknown[]
): Map<string, string> {
  const fail = (why: string): never => { throw new NotionConfigError(`moneyflow 観測の一括同値照合を保全停止: ${why}`); };
  if (inputs.length > OBSERVATION_PRECHECK_BATCH_SIZE || nativeRows.length > 100) return fail("件数上限超過");
  const expected = new Map<string, ObservationInput>();
  for (const input of inputs) {
    const key = observationKey(input);
    if (expected.has(key)) return fail("入力キー重複");
    expected.set(key, input);
  }
  const seenKeys = new Set<string>(), seenIds = new Set<string>(), unchanged = new Map<string, string>();
  for (const value of nativeRows) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return fail("page形状不正");
    const row = value as Record<string, unknown>, parent = row.parent as Record<string, unknown> | undefined;
    if (row.object !== "page" || typeof row.id !== "string" || row.id.trim() === "" ||
        row.archived !== false || row.in_trash !== false || parent?.type !== "database_id" ||
        typeof parent.database_id !== "string" || normalizeId(parent.database_id) !== normalizeId(dbId)) return fail("非active/別DB/不正page");
    const properties = row.properties as Record<string, NotionPagePropertyValue> | undefined;
    if (!properties || !obsPropHasShape(properties[MONEYFLOW_OBS_PROPS.key], "title")) return fail("キー形状不正");
    const key = plainOf(properties[MONEYFLOW_OBS_PROPS.key]?.title);
    if (typeof key !== "string" || !expected.has(key) || seenKeys.has(key) || seenIds.has(normalizeId(row.id))) return fail("未知/重複行");
    seenKeys.add(key); seenIds.add(normalizeId(row.id));
    if (observationRowMatches(properties, expected.get(key)!)) unchanged.set(key, row.id);
  }
  return unchanged;
}

/**
 * 通常取得/保存原本の共通upsert。50自然キーずつ19全値を比較し、同値だけqueryを省く。
 * 変更/欠落は古いquery結果でPATCH/POSTせず既存のfresh per-key upsertへ渡す。
 */
export async function upsertObservationBatch(
  dbId: string,
  inputs: readonly ObservationInput[]
): Promise<UpsertObservationResult[]> {
  const keys = new Set<string>();
  for (const input of inputs) {
    const key = observationKey(input);
    if (keys.has(key)) throw new NotionConfigError("moneyflow 観測の一括同値照合を保全停止: 入力キー重複");
    keys.add(key);
    buildObsRowProperties(input); // 同値でも既存upsertの入力検査を省かない。
  }
  const results: UpsertObservationResult[] = [];
  for (let offset = 0; offset < inputs.length; offset += OBSERVATION_PRECHECK_BATCH_SIZE) {
    const batch = inputs.slice(offset, offset + OBSERVATION_PRECHECK_BATCH_SIZE);
    const response = await notionRequest<ObsBatchQueryResponse>("POST", `/databases/${dbId}/query`, {
      filter: { or: batch.map((input) => ({ property: MONEYFLOW_OBS_PROPS.key, title: { equals: observationKey(input) } })) },
      page_size: 100,
    });
    // 50一意キーの完全一致だけ採用する。未完ページを無視して同値にしない。
    if (response.has_more !== false) throw new NotionConfigError("moneyflow 観測の一括同値照合を保全停止: query未完");
    const unchanged = matchUnchangedObservationRows(dbId, batch, response.results);
    for (const input of batch) {
      const pageId = unchanged.get(observationKey(input));
      results.push(pageId === undefined ? await upsertObservation(dbId, input) : { pageId, outcome: "unchanged" });
    }
  }
  return results;
}

/**
 * キーが前方一致する行の「区分 → 期間終了」を返す (読むだけ)。1 つの期間・指標の行が
 * 揃っているかを見るためのもの。100 行に収まらない範囲・同じ区分の重複は選ばず停止する。
 */
export async function observationPeriodEnds(dbId: string, keyPrefix: string): Promise<Map<string, string | null>> {
  const response = await notionRequest<ObsBatchQueryResponse>("POST", `/databases/${dbId}/query`, {
    filter: { property: MONEYFLOW_OBS_PROPS.key, title: { starts_with: keyPrefix } },
    page_size: 100,
  });
  if (response.has_more !== false) throw new NotionConfigError(`moneyflow 観測の期間照合を保全停止: query未完 ${keyPrefix}`);
  const ends = new Map<string, string | null>();
  for (const row of response.results) {
    const category = plainOf(row.properties?.[MONEYFLOW_OBS_PROPS.category]?.rich_text);
    if (!category || ends.has(category)) {
      throw new NotionConfigError(`moneyflow 観測の期間照合を保全停止: 区分が空か重複 ${keyPrefix}`);
    }
    ends.set(category, row.properties?.[MONEYFLOW_OBS_PROPS.periodEnd]?.date?.start ?? null);
  }
  return ends;
}

/** POST/PATCH 応答 (Notion page) の ack 検証に使う最小面。 */
interface ObsWriteAck {
  object?: unknown;
  id?: unknown;
  archived?: unknown;
  in_trash?: unknown;
  properties?: Record<string, NotionPagePropertyValue>;
}

/**
 * 書込応答の ack を検証する。不正・不完全なら unknown として throw
 * (再送しない・成功数に加えない。呼出側の counts は戻り後の加算のみ)。
 * エラー文に ID は含めない (公開キー・context のみ。ルール2)。
 */
function assertObservationAck(
  ack: ObsWriteAck | null | undefined,
  input: ObservationInput,
  context: { op: "作成" | "更新"; wantPageId?: string }
): string {
  const key = observationKey(input);
  const bad = (why: string): never => {
    throw new NotionUnknownResultError(
      `moneyflow 観測ログの${context.op}応答が不正のため保全停止 (再送しない・成功数に加えない): ${why} key=${key}`
    );
  };
  const page: ObsWriteAck = ack && typeof ack === "object" ? ack : bad("応答なし");
  const pageId: string = typeof page.id === "string" && page.id !== "" ? page.id : bad("応答idなし");
  if (context.wantPageId && normalizeId(pageId) !== normalizeId(context.wantPageId)) {
    bad("別ページの応答");
  }
  if (page.archived !== false || page.in_trash !== false) bad("非active行への応答");
  const props: Record<string, NotionPagePropertyValue> =
    page.properties && typeof page.properties === "object" ? page.properties : bad("propertiesなし");
  if (page.object !== "page") bad("応答object不一致");
  if (plainOf(props[MONEYFLOW_OBS_PROPS.key]?.title) !== key) bad("キー不一致");
  if (!observationRowMatches(props, input)) bad("書込値不一致");
  return pageId;
}

/** 冪等キー (observationKey) で upsert する (既存行と値が同一なら書き込まない)。 */
export async function upsertObservation(
  dbId: string,
  input: ObservationInput
): Promise<UpsertObservationResult> {
  const key = observationKey(input);
  const props = buildObsRowProperties(input);
  const existing = await findObsRowByKey(dbId, key);
  if (existing) {
    if (observationRowMatches(existing.properties, input)) {
      return { pageId: existing.id, outcome: "unchanged" };
    }
    const acked = await notionRequest<ObsWriteAck>("PATCH", `/pages/${existing.id}`, {
      properties: props,
    });
    const pageId = assertObservationAck(acked, input, { op: "更新", wantPageId: existing.id });
    return { pageId, outcome: "updated" };
  }
  let created: ObsWriteAck;
  try {
    created = await notionRequest<ObsWriteAck>("POST", "/pages", {
      parent: { database_id: dbId },
      properties: props,
    });
  } catch (e) {
    // Unknown のときだけ同じ型で key context を先頭に付けて再throw
    // (再送しない・Unknown型と cause を維持。DB UUID は出さない)。
    if (e instanceof NotionUnknownResultError) {
      throw new NotionUnknownResultError(
        `moneyflow 観測の作成 (${MONEYFLOW_OBS_DB_TITLE} obsKey=${key}) の結果不明のため再送しません: ${(e as Error).message}`,
        { cause: e }
      );
    }
    throw e;
  }
  const pageId = assertObservationAck(created, input, { op: "作成" });
  return { pageId, outcome: "created" };
}

/** 書込後検証の期待行 (upsert 時の入力 + 書込応答で ack 済みのページ ID)。 */
export interface VerifiedObservationRow {
  input: ObservationInput;
  pageId: string;
}

interface ObsBatchQueryResponse {
  results: ObsRowHit[];
  has_more?: boolean;
  next_cursor?: string | null;
}

const OBS_VERIFY_PAGE_SIZE = 100;

/**
 * 観測ログの書込後検証 (read-only)。書込バッチの全期待キーを、指標×期間の
 * 分割 (一括または小分割。462 件の個別再読はしない) で新規読取し直し、
 * ページ ID と `observationRowMatches` 全項目照合で確認する。
 * 重複・欠落・不一致・不正カーソルは保全停止する。ページ走査は有限 bound
 * (必要ページ数 + 余裕 2) を持ち、超過も停止する。全行 unchanged の再実行は
 * upsert 時に各行を照合済みのため、呼び出し側で呼ばない運用。
 */
export async function verifyObservedBatch(
  dbId: string,
  context: string,
  expected: readonly VerifiedObservationRow[]
): Promise<void> {
  const fail = (why: string): never => {
    throw new Error(`${context}: 観測ログの書込後検証に失敗したため保全停止: ${why}`);
  };
  const wantByKey = new Map<string, VerifiedObservationRow>();
  for (const row of expected) {
    const k = observationKey(row.input);
    if (wantByKey.has(k)) fail(`期待キー重複 key=${k}`);
    wantByKey.set(k, row);
  }
  const partitions = new Map<string, { indicatorPageId: string; period: string; keys: string[] }>();
  for (const row of expected) {
    const pkey = `${row.input.indicatorPageId}\n${row.input.period}`;
    let p = partitions.get(pkey);
    if (!p) {
      p = { indicatorPageId: row.input.indicatorPageId, period: row.input.period, keys: [] };
      partitions.set(pkey, p);
    }
    p.keys.push(observationKey(row.input));
  }
  const seen = new Map<string, ObsRowHit[]>();
  for (const p of partitions.values()) {
    const filter = {
      and: [
        { property: MONEYFLOW_OBS_PROPS.indicator, relation: { contains: p.indicatorPageId } },
        { property: MONEYFLOW_OBS_PROPS.period, rich_text: { equals: p.period } },
      ],
    };
    const maxPages = Math.ceil(p.keys.length / OBS_VERIFY_PAGE_SIZE) + 2;
    let cursor: string | null = null;
    let pages = 0;
    const seenCursors = new Set<string>();
    for (;;) {
      pages += 1;
      if (pages > maxPages) fail(`検証読取のページ数が上限超過 (期待キー ${p.keys.length} 件の分割)`);
      const body: Record<string, unknown> = { filter, page_size: OBS_VERIFY_PAGE_SIZE };
      if (cursor) body.start_cursor = cursor;
      const res = await notionRequest<ObsBatchQueryResponse>("POST", `/databases/${dbId}/query`, body);
      if (res.has_more === true) {
        assertCursorProgress(seenCursors, res.next_cursor as string);
      }
      for (const r of res.results ?? []) {
        const props = r.properties ? r.properties : fail("検証読取の行に properties なし");
        const k = plainOf(props[MONEYFLOW_OBS_PROPS.key]?.title) ?? fail("検証読取の行にキーなし");
        const arr = seen.get(k) ?? [];
        arr.push(r);
        seen.set(k, arr);
      }
      if (res.has_more === false) break;
      cursor = res.next_cursor as string;
    }
  }
  const missing = [...wantByKey].filter(([key]) => !seen.has(key));
  if (missing.length > 1) fail(`検証読取に行なし ${missing.length} 件。ACK個別再読の上限1件を超過`);
  if (missing.length === 1) {
    const [key, want] = missing[0];
    // query索引の欠落と書込欠落を区別する。同じACK pageIdの原行だけを最大1GETで検証。
    const native = await notionRequest<ObsRowHit & { archived: boolean; in_trash: boolean; parent: { type: string; database_id: string } }>("GET", `/pages/${want.pageId}`);
    if (native.properties === undefined || native.archived !== false || native.in_trash !== false || native.parent?.type !== "database_id" ||
        normalizeId(native.parent.database_id) !== normalizeId(dbId) || normalizeId(native.id) !== normalizeId(want.pageId) ||
        plainOf(native.properties[MONEYFLOW_OBS_PROPS.key]?.title) !== key || !observationRowMatches(native.properties, want.input))
      fail(`ACK原行の所属/状態/全値が不一致 key=${key}`);
    console.warn(`${context}: queryにACK行が含まれず、同一pageIdのnative GET全項目照合で確認 key=${key}`);
    seen.set(key, [native]);
  }
  for (const [k, want] of wantByKey) {
    const hits = seen.get(k) ?? [];
    if (hits.length === 0) fail(`検証読取に行なし key=${k}`);
    if (hits.length > 1) fail(`検証読取に行重複 key=${k}`);
    const hit = hits[0];
    if (normalizeId(hit.id) !== normalizeId(want.pageId)) fail(`ページID不一致 key=${k}`);
    if (!observationRowMatches(hit.properties, want.input)) fail(`書込値不一致 key=${k}`);
  }
}

// ---------------------------------------------------------------------------
// 3. 資金フロー｜取込ログ
// ---------------------------------------------------------------------------

export type MoneyflowRunStatus = "完了" | "一部失敗" | "失敗";
const RUN_STATUS_VALUES: readonly MoneyflowRunStatus[] = ["完了", "一部失敗", "失敗"];
const RUN_STATUS_OPTIONS: Array<{ name: MoneyflowRunStatus; color: NotionSelectColor }> = [
  { name: "完了", color: "green" },
  { name: "一部失敗", color: "orange" },
  { name: "失敗", color: "red" },
];

export function isMoneyflowRunStatus(v: string): v is MoneyflowRunStatus {
  return (RUN_STATUS_VALUES as readonly string[]).includes(v);
}

export const MONEYFLOW_RUNLOG_PROPS = {
  /** title。実行のたびに新規作成するので ISO 8601 の実行時刻を使う。 */
  runAt: "実行日時",
  status: "状態",
  sources: "対象取得元",
  successCount: "成功件数",
  failedCount: "失敗件数",
  runUrl: "実行URL",
  reason: "失敗理由",
} as const;

function buildRunLogDbProperties(): Record<string, unknown> {
  return {
    [MONEYFLOW_RUNLOG_PROPS.runAt]: { title: {} },
    [MONEYFLOW_RUNLOG_PROPS.status]: { select: { options: RUN_STATUS_OPTIONS } },
    [MONEYFLOW_RUNLOG_PROPS.sources]: { rich_text: {} },
    [MONEYFLOW_RUNLOG_PROPS.successCount]: { number: {} },
    [MONEYFLOW_RUNLOG_PROPS.failedCount]: { number: {} },
    [MONEYFLOW_RUNLOG_PROPS.runUrl]: { url: {} },
    [MONEYFLOW_RUNLOG_PROPS.reason]: { rich_text: {} },
  };
}

let cachedRunLogDbId: string | null = null;

/**
 * 「資金フロー｜取込ログ」DB を確保する。発見順は他の 2 DB と同じ
 * (固定 ID → Search 完全一致 → 新規作成)。
 */
export async function ensureRunLogDb(): Promise<{ dbId: string }> {
  if (cachedRunLogDbId) return { dbId: cachedRunLogDbId };
  const want = buildRunLogDbProperties();

  let dbId = notionEnv.NOTION_MONEYFLOW_RUNLOG_DB_ID() ?? null;
  if (!dbId) {
    dbId = await findBackupChildByTitle({
      parentPageId: notionEnv.NOTION_STOCK_INFO_PAGE_ID(),
      title: MONEYFLOW_RUNLOG_DB_TITLE,
      kind: "database",
    });
  }

  if (!dbId) {
    const res = await createDatabaseOrAdopt<DbSchemaResponse>(
      {
        parent: { type: "page_id", page_id: notionEnv.NOTION_STOCK_INFO_PAGE_ID() },
        title: [{ type: "text", text: { content: MONEYFLOW_RUNLOG_DB_TITLE } }],
        properties: want,
      },
      () =>
        findUniqueBackupChildByTitle({
          parentPageId: notionEnv.NOTION_STOCK_INFO_PAGE_ID(),
          title: MONEYFLOW_RUNLOG_DB_TITLE,
          kind: "database",
        })
    );
    if (res.created) {
      cachedRunLogDbId = res.id;
      return { dbId: res.id };
    }
    // adopted → 下の schema 検証へ進む (同名の古い DB かもしれないため)。
    dbId = res.id;
  }

  const schema = await notionRequest<DbSchemaResponse>("GET", `/databases/${dbId}`);
  const patch = buildMissingPatch(schema.properties, want);
  if (Object.keys(patch).length > 0) {
    await notionRequest("PATCH", `/databases/${dbId}`, { properties: patch });
  }
  cachedRunLogDbId = dbId;
  return { dbId };
}

export interface RunLogInput {
  runAt: string;
  status: MoneyflowRunStatus;
  /** 今回実行した取得元 (カンマ区切り。例 "jpx-sector-marketcap,jpx-short-selling")。 */
  sources: string;
  successCount: number;
  failedCount: number;
  runUrl: string | null;
  /** 失敗理由 (成功時は null)。 */
  reason: string | null;
}

function richTextValue(value: string | null): { rich_text: unknown[] } {
  if (value === null || value === "") return { rich_text: [] };
  return { rich_text: splitRichText(value) };
}

/**
 * 1 回の取込実行結果を「資金フロー｜取込ログ」DB へ新規 1 行として記録する。
 * upsert キーを持たない (`price-sync-log.ts` の「取引日不明」行と同じ設計:
 * 実行のたびに新しい行を作り、運営が個別に実行を追えるようにする)。
 */
export async function recordRunLog(
  dbId: string,
  input: RunLogInput
): Promise<{ pageId: string }> {
  const created = await notionRequest<{ id: string }>("POST", "/pages", {
    parent: { database_id: dbId },
    properties: {
      [MONEYFLOW_RUNLOG_PROPS.runAt]: { title: [{ text: { content: input.runAt } }] },
      [MONEYFLOW_RUNLOG_PROPS.status]: { select: { name: input.status } },
      [MONEYFLOW_RUNLOG_PROPS.sources]: { rich_text: splitRichText(input.sources) },
      [MONEYFLOW_RUNLOG_PROPS.successCount]: { number: input.successCount },
      [MONEYFLOW_RUNLOG_PROPS.failedCount]: { number: input.failedCount },
      [MONEYFLOW_RUNLOG_PROPS.runUrl]: { url: input.runUrl },
      [MONEYFLOW_RUNLOG_PROPS.reason]: richTextValue(input.reason),
    },
  });
  return { pageId: created.id };
}
