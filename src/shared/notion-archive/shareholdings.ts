/** 保有明細の唯一のNotion入口。旧推定値は残し、原表で確定した列だけを公開する。 */
import assert from "node:assert/strict";
import { assertReportedDocumentUsable, ReportedDocumentHoldError, type ReportedSourceDb } from "../../../services/yuho-quant/src/services/edinet/reported-changes.js";
import { AssertionError } from "node:assert";
import { createHash } from "node:crypto";
import { parseShareholdingsData, verifySavedHoldingsSource, verifyHoldingsSourceEntries, type Shareholding, type ShareholdingsSource, type ShareholdingsExtraction, type ShareholdingsNotApplicable } from "../../../services/yuho-quant/src/services/edinet/shareholdings.js";
import { observeIssuedShares, unobservedIssuedShares, type IssuedShareObservation } from "../../../services/yuho-quant/src/services/edinet/issued-shares.js";
import type { OfficialIssuerNames } from "../../../services/yuho-quant/src/services/edinet/shareholdings-issuer-names.js";
import type { HoldingNameChange } from "../../../services/yuho-quant/src/services/edinet/shareholdings-name-change.js";
import { HoldingPriceIssuerMismatch, HoldingPriceShareBasisMismatch, HoldingsPriceIndex, parseHoldingsCodeList, qualifyHoldingValuation, type ArchivedSource, type HoldingValuation } from "../../../services/yuho-quant/src/services/edinet/shareholdings-valuation.js";
import { edinetArchiveFilename } from "../../../services/yuho-quant/src/services/edinet/archive.js";
import { edinetArchiveNativeMetadata } from "../../../services/yuho-quant/src/services/edinet/archive-metadata.js";
import { findUniqueBackupChildByTitle, queryUniqueRow, recordPrimaryData } from "./archive.js";
import { assertCursorProgress, notionRequest } from "./client.js";
import { notionEnv } from "./env.js";
import { splitRichText } from "./rich-text.js";
import { verifyArchivedAttachments } from "./readback.js";
import { listPageFiles } from "./page-file.js";
import { normalizeFilePropForCompare } from "./file-property.js";
import { downloadArchivedFile } from "./archived-download.js";

export const HOLDINGS_ZIP_MAX_BYTES = 20 * 1024 * 1024;

export interface HoldingsSchema {
  id: string;
  description: Array<{ plain_text: string }>;
  properties: Record<string, { id: string; type: string; formula?: { expression: string }; select?: { options: Array<{ id: string; name: string; color: string }> } }>;
}

export const HOLDINGS_DESCRIPTION = "有報の保有株式明細。原本照合済の列だけ確定値として扱い、旧取込の値は未検証列に保持する。期末参考時価は期末株数×採用終値で、価格時点と株数時点を根拠・理由に明示し、価格・通貨・単位・分割を照合できない場合は欠測理由を示す。";

export const LEGACY_HOLDINGS_COLUMNS = [
  ["区分", "旧分類（未検証）", "select"],
  ["保有株数", "旧抽出株数（単位未確認）", "number"],
  ["株価", "旧株価（通貨・観測日未確認）", "number"],
  ["保有時価", "旧試算時価（未検証）", "number"],
  ["基準日", "旧処理基準日（観測日未確認）", "date"],
] as const;

const canonical: Record<string, Record<string, unknown>> = {
  "保有株数": { number: { format: "number" } },
  "株数単位": { rich_text: {} },
  "帳簿価額（円）": { number: { format: "number" } },
  "株価": { number: { format: "number" } },
  "保有時価": { number: { format: "number" } },
  "通貨": { rich_text: {} },
  "基準日": { date: {} },
  "区分": { select: { options: [{ name: "未確認", color: "gray" }, { name: "上場（コードリスト基準日）", color: "blue" }] } },
  "保有種別": { select: { options: [{ name: "特定投資株式", color: "blue" }, { name: "みなし保有株式", color: "purple" }] } },
  "出典文書ID": { rich_text: {} },
  "出典要素ID": { rich_text: {} },
  "出典明細行": { rich_text: {} },
  "出典ファイル": { rich_text: {} },
  "出典Context": { rich_text: {} },
  "出典原本SHA256": { rich_text: {} },
  "欠測理由": { rich_text: {} },
  "確定銘柄コード": { rich_text: {} },
  "銘柄照合根拠": { rich_text: {} },
  "価格照合根拠": { rich_text: {} },
  "価格照合済": { checkbox: {} },
  "原本照合済": { checkbox: {} },
  "検証状態": { formula: { expression: 'if(prop("原本照合済"), "明細原本照合済", "未検証（旧取込）")' } },
  "価格状態": { formula: { expression: 'if(prop("価格照合済"), "期末参考時価（期末株数×採用終値）", "未取得（価格・通貨・株数単位の照合未成立）")' } },
};

/** 既存property/option IDを維持するので、27587行の数値を書き換えない。 */
/**
 * 毎日の保有明細の経路と、途中から再実行できる出典SHAの付け替えで使う単発要求。
 * 未実行が確定した 429 だけは待って送り直し、結果不明は従来どおり再送しない。混雑の
 * 1 回で有報の取込全体が止まり、checkpoint が未確定のまま翌日以降も止まり続けるのを防ぐ。
 * 明示の置換・隔離は単発のまま使わない。
 */
const DAILY_ONCE = { singleAttempt: true, resendRejected: true } as const;

export function buildHoldingsSchemaPatch(schema: HoldingsSchema): { properties: Record<string, unknown> } {
  const properties: Record<string, unknown> = {};
  const renamed = new Set<string>();
  for (const [name, legacy, type] of LEGACY_HOLDINGS_COLUMNS) {
    if (schema.properties[legacy]) {
      assert.equal(schema.properties[legacy].type, type);
      continue;
    }
    const old = schema.properties[name];
    assert.ok(old?.id);
    assert.equal(old.type, type);
    // Legacy option IDs/names also remain unchanged. Notion API cannot rename options.
    properties[old.id] = { name: legacy };
    renamed.add(name);
  }
  for (const [name, definition] of Object.entries(canonical)) {
    const type = Object.keys(definition)[0];
    if (!renamed.has(name) && schema.properties[name]) {
      assert.equal(schema.properties[name].type, type);
      if (type === "formula" && schema.properties[name].formula?.expression !== (definition.formula as { expression: string }).expression) properties[name] = definition;
      if (type === "select") {
        const actual = schema.properties[name].select; assert.ok(actual);
        const required = (definition.select as { options: Array<{ name: string; color: string }> }).options;
        const missing = required.filter(option => !actual.options.some(existing => existing.name === option.name));
        if (missing.length > 0) properties[schema.properties[name].id] = { select: { options: [...actual.options, ...missing] } };
      }
    }
    else properties[name] = definition;
  }
  return { properties };
}

export async function readHoldingsSchema(): Promise<HoldingsSchema> {
  const { id, properties, description } = await notionRequest<HoldingsSchema>("GET", `/databases/${notionEnv.NOTION_STOCK_HOLDINGS_DB_ID()}`);
  // request_id等の応答envelopeはschemaの同一性に含めず、宣言した全schema値を保持する。
  return { id, properties, description };
}

/** rootが物理PRE保管を確認してから呼ぶ。未知のACKは後続読取/行更新へ進めない。 */
export async function applyHoldingsSchema(expected: HoldingsSchema): Promise<HoldingsSchema> {
  const current = await readHoldingsSchema();
  assert.equal(current.id.replaceAll("-", ""), expected.id.replaceAll("-", ""));
  assert.deepEqual(current.properties, expected.properties, "保有明細schemaが準備時から変化しています");
  assert.deepEqual(current.description, expected.description, "保有明細の説明が準備時から変化しています");
  let patch = buildHoldingsSchemaPatch(current);
  const renames = Object.fromEntries(Object.entries(patch.properties).filter(([, value]) =>
    typeof value === "object" && value !== null && "name" in value));
  if (Object.keys(renames).length > 0) {
    // Release the old property names before creating new columns with those names.
    await notionRequest("PATCH", `/databases/${notionEnv.NOTION_STOCK_HOLDINGS_DB_ID()}`, { properties: renames }, { singleAttempt: true });
    const renamed = await readHoldingsSchema();
    for (const [name, legacy] of LEGACY_HOLDINGS_COLUMNS) {
      assert.equal(renamed.properties[legacy].id, current.properties[name].id);
    }
    patch = buildHoldingsSchemaPatch(renamed);
  }
  if (Object.keys(patch.properties).length > 0 || current.description.map(p => p.plain_text).join("") !== HOLDINGS_DESCRIPTION) {
    await notionRequest("PATCH", `/databases/${notionEnv.NOTION_STOCK_HOLDINGS_DB_ID()}`, { ...patch, description: splitRichText(HOLDINGS_DESCRIPTION) }, { singleAttempt: true });
  }
  const actual = await readHoldingsSchema();
  assert.equal(actual.description.map(p => p.plain_text).join(""), HOLDINGS_DESCRIPTION);
  for (const [name, legacy, type] of LEGACY_HOLDINGS_COLUMNS) {
    const old = current.properties[legacy] ? current.properties[legacy] : current.properties[name];
    assert.equal(actual.properties[legacy].id, old.id);
    assert.equal(actual.properties[legacy].type, type);
    if (type === "select") {
      for (const option of old.select!.options) {
        const updated: { id: string; name: string; color: string } | undefined = actual.properties[legacy].select!.options.find(o => o.id === option.id);
        assert.ok(updated);
        assert.equal(updated.name, option.name);
      }
    }
  }
  for (const [name, definition] of Object.entries(canonical)) assert.equal(actual.properties[name].type, Object.keys(definition)[0]);
  assert.equal(Object.keys(buildHoldingsSchemaPatch(actual).properties).length, 0, "保有明細schemaのformula/選択肢の読戻しが未成立です");
  return actual;
}

const rt = (text: string) => ({ rich_text: splitRichText(text) });

interface HoldingProperty {
  id?: string;
  type?: string;
  formula?: { type: string; string?: string | null };
  rich_text?: Array<{ type?: string; plain_text?: string; text?: { content?: string } }>;
  title?: Array<{ type?: string; plain_text?: string; text?: { content?: string } }>;
  number?: number | null;
  select?: { name: string } | null;
  date?: { start: string; end?: null; time_zone?: null } | null;
  checkbox?: boolean;
}

interface HoldingPage {
  object: "page";
  id: string;
  parent: { type: string; database_id: string };
  archived: boolean;
  in_trash: boolean;
  created_time?: string;
  last_edited_time?: string;
  properties: Record<string, HoldingProperty>;
}

/** 同一issuer/期末だけを一度読む。各行で全DB検索せず、既存cursor/未完guardを使う。 */
async function readHoldingPeriodRows(databaseId: string, source: ShareholdingsSource): Promise<HoldingPage[]> {
  const rows: HoldingPage[] = [], ids = new Set<string>(), cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const response = await notionRequest<{ results: HoldingPage[]; has_more: boolean; next_cursor: string | null }>(
      "POST", `/databases/${databaseId}/query`, { filter: { and: [
        { property: "保有会社コード", rich_text: { equals: source.stockCode } },
        { property: "期末", date: { equals: source.fiscalYearEnd } },
      ] }, page_size: 100, ...(cursor === undefined ? {} : { start_cursor: cursor }) });
    for (const page of response.results) {
      assert.equal(page.object, "page"); assert.equal(page.parent.type, "database_id");
      assert.equal(page.parent.database_id.replaceAll("-", ""), databaseId.replaceAll("-", ""));
      assert.equal(page.archived, false); assert.equal(page.in_trash, false);
      assert.ok(!ids.has(page.id), "保有明細のページがcursor間で重複しています"); ids.add(page.id);
      assertProperties(page.properties, { "保有会社コード": rt(source.stockCode), "期末": { date: { start: source.fiscalYearEnd } } });
      rows.push(page);
      assert.ok(rows.length <= 1000, "同一issuer/期末の候補1000行の読取予算を超えました");
    }
    if (!response.has_more) { assert.equal(response.next_cursor, null); return rows; }
    assert.equal(typeof response.next_cursor, "string"); assertCursorProgress(cursors, response.next_cursor!); cursor = response.next_cursor!;
  }
}

/** 種別欠測を特定投資とみなさない。whole documentと旧行の一対一対応だけを明示移行する。 */
export function resolveHoldingRows(source: ShareholdingsSource, ownerName: string, allHoldings: readonly Shareholding[],
  selected: readonly Shareholding[], rows: readonly HoldingPage[]):
  { status: "ready"; selected: Array<{ existing: HoldingPage | null; migrateLegacy: boolean }> } | { status: "held"; reason: string } {
  const byName = new Map<string, HoldingPage[]>(), sourceNames = new Map<string, number>();
  for (const holding of allHoldings) { const count = sourceNames.get(holding.name); sourceNames.set(holding.name, count === undefined ? 1 : count + 1); }
  for (const page of rows) {
    const name = richValue(page.properties["銘柄名"]);
    assertProperties(page.properties, { "保有会社コード": rt(source.stockCode), "期末": { date: { start: source.fiscalYearEnd } } });
    const group = byName.get(name); if (group) group.push(page); else byName.set(name, [page]);
  }
  const resolved: Array<{ existing: HoldingPage | null; migrateLegacy: boolean }> = [];
  for (const holding of selected) {
    const named = byName.get(holding.name); if (named === undefined) { resolved.push({ existing: null, migrateLegacy: false }); continue; }
    const exact = named.filter(page => { assert.equal(page.properties["保有種別"].type, "select"); return page.properties["保有種別"].select?.name === holding.kind; });
    if (exact.length > 1) return { status: "held", reason: "同一issuer・銘柄名・期末・保有種別の既存行が複数あります" };
    if (exact.length === 1) { resolved.push({ existing: exact[0], migrateLegacy: false }); continue; }
    const legacy = named.filter(page => page.properties["保有種別"].select === null);
    if (legacy.length === 0) { resolved.push({ existing: null, migrateLegacy: false }); continue; }
    if (legacy.length !== 1 || named.length !== 1 || sourceNames.get(holding.name) !== 1) return { status: "held", reason: "種別未記録の旧行と原表全体の明細を一対一に対応できません" };
    const page = legacy[0];
    if (richValue(page.properties["保有会社"]) !== ownerName) return { status: "held", reason: "旧行の保有主体名が提出会社の明示名と完全一致しません" };
    for (const name of ["原本照合済", "価格照合済"]) { assert.equal(page.properties[name].type, "checkbox"); if (page.properties[name].checkbox !== false) return { status: "held", reason: "旧行に既照合フラグがあり種別欠測の移行を許可できません" }; }
    for (const name of ["出典文書ID", "出典原本SHA256", "出典明細行", "出典要素ID", "出典ファイル", "出典Context"]) {
      if (richValue(page.properties[name]) !== "") return { status: "held", reason: "種別未記録の旧行に出典情報があり黙って置換できません" };
    }
    assert.ok(typeof page.created_time === "string" && Number.isFinite(Date.parse(page.created_time)));
    assert.ok(typeof page.last_edited_time === "string" && Number.isFinite(Date.parse(page.last_edited_time)));
    resolved.push({ existing: page, migrateLegacy: true });
  }
  return { status: "ready", selected: resolved };
}

/** 完了markerだけで同値としない。全原表のfile/contextを含む通常出典列を再照合する。 */
export function verifyCompletedHoldingsSource(source: ShareholdingsSource, ownerName: string, parsed: ShareholdingsExtraction,
  zipSha256: string, rows: readonly HoldingPage[]): { status: "verified" } | { status: "held"; reason: string } {
  const found = resolveHoldingRows(source, ownerName, parsed.holdings, parsed.holdings, rows);
  if (found.status === "held") return found;
  for (const [index, choice] of found.selected.entries()) {
    if (choice.migrateLegacy || choice.existing?.properties["原本照合済"]?.checkbox !== true) return { status: "held", reason: "完了sourceの原本確定行を全明細で確認できません" };
    const holding = parsed.holdings[index];
    const expected = { ...holdingProperties(source, ownerName, holding), ...sourceProperties(parsed, holding, zipSha256) };
    try { assertProperties(choice.existing.properties, Object.fromEntries(Object.entries(expected).filter(([name]) => !VALUATION_COLUMNS.has(name)))); }
    catch (error) { if (!(error instanceof AssertionError)) throw error; return { status: "held", reason: "完了sourceの全出典・原本確定値が保存原表と不一致です" }; }
  }
  return { status: "verified" };
}

interface MigrationFile { key: string; filename: string; sha256: string; bytes: number; pageId?: string }
function migrationFile(source: ShareholdingsSource, offset: number, phase: "PRE" | "POST", bytes: Uint8Array): MigrationFile {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { key: `holdings-legacy/${source.docId}/${offset}/${phase}/${sha256}`, filename: `holdings-legacy-${phase}.json`, sha256, bytes: bytes.length };
}
async function archiveMigration(source: ShareholdingsSource, file: MigrationFile, bytes: Uint8Array): Promise<MigrationFile> {
  assert.ok(bytes.length <= 20 * 1024 * 1024, "移行証跡20MiBの予算を超えました");
  assert.equal(bytes.length, file.bytes); assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
  const stored = await recordPrimaryData({ service: "yuho-quant", key: file.key, source: "保有明細の旧未検証行を保存原表で置換する通常移行", metadata: {
    source, legacyValuesPreserved: true, unverifiedCanonicalValuesReplacedFromSavedSource: true, sha256: file.sha256,
  }, files: [{ filename: file.filename, contentType: "application/json", bytes }] });
  assert.equal(stored.fileTooLarge, false); assert.ok(stored.manifestMatch === "written" || stored.manifestMatch === "same");
  await verifyArchivedAttachments(stored.pageId, [{ filename: file.filename, bytes }], "保有明細の旧行移行証跡");
  return { ...file, pageId: stored.pageId };
}
function assertSameHoldingPage(actual: HoldingPage, expected: HoldingPage): void {
  for (const name of ["object", "id", "parent", "archived", "in_trash", "created_time", "last_edited_time"] as const) assert.deepEqual(actual[name], expected[name], "保有明細のfresh PRE/POSTが変更されています");
  assert.deepEqual(stableProperties(actual.properties), stableProperties(expected.properties), "保有明細のfresh全propsが変更されています");
}
function assertMigrationPost(actual: HoldingPage, before: HoldingPage, changed: Record<string, HoldingProperty>, schema: HoldingsSchema, sourceVerified = true): void {
  assert.equal(actual.object, "page"); assert.equal(actual.id, before.id); assert.deepEqual(actual.parent, before.parent);
  assert.equal(actual.archived, false); assert.equal(actual.in_trash, false); assert.equal(actual.created_time, before.created_time);
  assertProperties(actual.properties, changed);
  assert.equal(actual.properties["検証状態"].id, schema.properties["検証状態"].id);
  assert.equal(actual.properties["検証状態"].type, "formula");
  assert.equal(actual.properties["原本照合済"].checkbox, sourceVerified);
  assert.deepEqual(actual.properties["検証状態"].formula, { type: "string", string: sourceVerified ? "明細原本照合済" : "未検証（旧取込）" });
  assertPriceStatus(actual.properties, schema);
  assert.deepEqual(Object.keys(actual.properties).sort(), Object.keys(before.properties).sort());
  for (const [name, value] of Object.entries(before.properties)) {
    assert(!("has_more" in value) || value.has_more === false);
    assert.equal(actual.properties[name].id, value.id, "移行でproperty IDが変更されています");
    const expected = name === "検証状態" || name === "価格状態" ? { ...value, formula: actual.properties[name].formula } : value;
    if (!Object.hasOwn(changed, name)) assert.deepEqual(stableProperty(actual.properties[name]), stableProperty(expected), "移行でlegacy/他propsが変更されています");
  }
}

/** Unknown PATCHの読取観測だけ。PRE一致も遅延適用を否定せず、再送/完了/marker解除を許可しない。 */
export async function inspectHoldingPatch(args: { before: HoldingPage; changed: Record<string, HoldingProperty>; schema: HoldingsSchema }): Promise<{
  status: "observed_pre" | "observed_intended" | "unknown"; current: HoldingPage; replayAuthorized: false;
}> {
  const { before, changed, schema } = args, id = (value: string) => value.replaceAll("-", "").toLowerCase();
  assert.equal(id(schema.id), id(notionEnv.NOTION_STOCK_HOLDINGS_DB_ID()));
  assert.equal(before.object, "page"); assert.equal(before.parent.type, "database_id");
  assert.equal(id(before.parent.database_id), id(schema.id)); assert.match(id(before.id), /^[a-f0-9]{32}$/);
  assert.equal(before.archived, false); assert.equal(before.in_trash, false);
  assert.equal(before.properties["原本照合済"].checkbox, false); assert.equal(before.properties["価格照合済"].checkbox, false);
  assert.equal(changed["原本照合済"]?.checkbox, true); assert.equal(changed["価格照合済"]?.checkbox, false);
  for (const name of ["保有会社コード", "銘柄名", "期末"]) assertProperties(before.properties, { [name]: changed[name] });
  const current = await notionRequest<HoldingPage>("GET", `/pages/${before.id}`, undefined, { singleAttempt: true });
  for (const name of ["object", "id", "parent", "archived", "in_trash", "created_time"] as const) assert.deepEqual(current[name], before[name]);
  for (const page of [before, current]) {
    assert.ok(typeof page.last_edited_time === "string" && Number.isFinite(Date.parse(page.last_edited_time)));
    assert(Object.values(page.properties).every(property => !("has_more" in property) || property.has_more === false));
  }
  try { assertSameHoldingPage(current, before); return { status: "observed_pre", current, replayAuthorized: false }; }
  catch (error) { if (!(error instanceof AssertionError)) throw error; }
  try { assertMigrationPost(current, before, changed, schema); return { status: "observed_intended", current, replayAuthorized: false }; }
  catch (error) { if (!(error instanceof AssertionError)) throw error; }
  return { status: "unknown", current, replayAuthorized: false };
}

export interface HoldingPatchJournal {
  pending: string; journal: string; intent: string; request: string;
  before: HoldingPage; schema: HoldingsSchema; beforeRaw: string; schemaRaw: string;
}
/** 最後の未知PATCHだけを原journal/原要求へ束縛する。読取観測も明示置換も同じ資格を使う。 */
export function qualifyHoldingPatchJournal(input: HoldingPatchJournal): { attempt: number; changed: Record<string, HoldingProperty> } {
  assert.deepEqual(JSON.parse(input.beforeRaw), input.before); assert.deepEqual(JSON.parse(input.schemaRaw), input.schema);
  const hash = (value: string) => createHash("sha256").update(value).digest("hex"), pending = JSON.parse(input.pending);
  assert.equal(pending.version, 2); assert.equal(pending.noAutomaticReplay, true);
  assert(["latest-saved-holdings", "publish-saved"].includes(pending.mode));
  const events = input.journal.trim().split("\n").map(line => JSON.parse(line)), sends = events.filter(v => v.phase === "send-intent"), last = sends.at(-1), stopped = events.at(-1);
  assert(last); assert.equal(last.method, "PATCH"); assert.equal(last.attempt, sends.length);
  assert.deepEqual(sends.map(v => v.attempt), sends.map((_, i) => i + 1));
  const headers = events.filter(v => v.phase === "response-headers");
  assert.equal(events.length, sends.length + headers.length + 1);
  assert.deepEqual(headers.map(v => v.attempt), sends.slice(0, -1).map(v => v.attempt)); assert(headers.every(v => v.status === 200 || v.status === 429)); // 429 は未実行が確定した送信
  assert.equal(stopped.phase, "stopped-no-replay"); assert.equal(stopped.attempt, last.attempt); assert.equal(stopped.fullReadbackVerified, false);
  const intent = JSON.parse(input.intent), body = JSON.parse(input.request);
  assert.equal(intent.method, "PATCH"); assert.equal(intent.path, `/v1/pages/${input.before.id}`);
  assert.equal(intent.bodyBytes, Buffer.byteLength(input.request)); assert.equal(intent.bodySha256, hash(input.request));
  assert.equal(last.bodySha256, intent.bodySha256); assert.equal(last.urlSha256, intent.urlSha256);
  assert.equal(intent.urlSha256, hash(`https://api.notion.com${intent.path}`));
  for (const time of [last.time, intent.at, stopped.time]) assert(Number.isFinite(Date.parse(time)));
  assert(Date.parse(last.time) <= Date.parse(intent.at) && Date.parse(intent.at) <= Date.parse(stopped.time));
  assert.deepEqual(Object.keys(body), ["properties"], "旧PATCHは旧IDのproperties専用で、退役解除/移動要求を含んではいけません");
  assert(body.properties && typeof body.properties === "object");
  assert.equal(input.before.object, "page"); assert.equal(input.before.archived, false); assert.equal(input.before.in_trash, false);
  assert.match(input.before.id.replaceAll("-", ""), /^[a-f0-9]{32}$/);
  assert.equal(input.before.parent.type, "database_id");
  assert.equal(input.before.parent.database_id.replaceAll("-", ""), input.schema.id.replaceAll("-", ""));
  assert.equal(input.schema.id.replaceAll("-", ""), notionEnv.NOTION_STOCK_HOLDINGS_DB_ID().replaceAll("-", ""));
  return { attempt: last.attempt, changed: body.properties };
}

interface HoldingPatchResolution {
  version: 1; oldId: string; newId: string; pre: MigrationFile; post: MigrationFile; legacyPost?: MigrationFile;
}
interface HoldingPatchReplacementPost {
  version: 1; kind: "holding-patch-replacement"; source: ShareholdingsSource; ownerName: string;
  zipSha256: string; factsSha256: string; journal: HoldingPatchJournal;
  sourcePage: HoldingPage; periodRows: HoldingPage[]; legacyPre: MigrationFile; legacyPreUtf8: string;
  holdingIndex: number; extraRowIds: string[]; pre: MigrationFile;
  retired: HoldingPage; replacement: HoldingPage; periodAfter: HoldingPage[];
}
const holdingHash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/** 置換する既存行の全writable値を保持する。未対応propertyは推測変換しない。 */
function replacementProperties(before: HoldingPage, changed: Record<string, HoldingProperty>): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(before.properties)) {
    if (value.type === "formula") { assert(["検証状態", "価格状態"].includes(name)); continue; }
    if (value.type === "title" || value.type === "rich_text") {
      const parts = value[value.type]; assert(Array.isArray(parts));
      properties[name] = { [value.type]: parts.map(part => {
        assert.equal(part.type, "text"); assert.equal(part.plain_text, part.text?.content);
        const { plain_text: _plain, href: _href, ...write } = part as typeof part & { href?: unknown };
        void _plain; void _href; return write;
      }) };
    } else {
      assert(["number", "select", "date", "checkbox"].includes(value.type!), "未対応propertyは新IDへ変換しません");
      properties[name] = value.type === "select" ? { select: value.select === null ? null : { name: value.select!.name } }
        : { [value.type!]: value[value.type as "number" | "date" | "checkbox"] };
    }
  }
  return { ...properties, ...changed };
}
function assertReplacementPost(actual: HoldingPage, before: HoldingPage, changed: Record<string, HoldingProperty>, schema: HoldingsSchema): void {
  assert.notEqual(actual.id.replaceAll("-", ""), before.id.replaceAll("-", ""));
  assert.equal(actual.object, "page"); assert.deepEqual(actual.parent, before.parent);
  assert.equal(actual.archived, false); assert.equal(actual.in_trash, false);
  for (const time of [actual.created_time, actual.last_edited_time]) assert(typeof time === "string" && Number.isFinite(Date.parse(time)));
  // 新IDの作成時計は実応答のまま。元作成時計は物理PREに保存し、新ページへ偽装しない。
  assertMigrationPost({ ...actual, id: before.id, created_time: before.created_time }, before, changed, schema);
}
function assertRetiredHoldingPatch(actual: HoldingPage, journal: HoldingPatchJournal): void {
  assert.equal(actual.archived, true); assert.equal(actual.in_trash, true);
  assert(typeof actual.last_edited_time === "string" && Number.isFinite(Date.parse(actual.last_edited_time)));
  const { changed } = qualifyHoldingPatchJournal(journal);
  // 退役で変わる状態/編集時計だけを比較対象から外す。遅延PATCHの事実は再構成しない。
  const liveShape = { ...actual, archived: false, in_trash: false, last_edited_time: journal.before.last_edited_time };
  try { assertSameHoldingPage(liveShape, journal.before); }
  catch (error) { if (!(error instanceof AssertionError)) throw error; assertMigrationPost(liveShape, journal.before, changed, journal.schema); }
}
async function archivePatchProof(source: ShareholdingsSource, oldId: string, phase: "PRE" | "POST" | "LEGACY-POST", value: unknown): Promise<MigrationFile> {
  const bytes = Buffer.from(JSON.stringify(value) + "\n"), sha256 = holdingHash(bytes);
  return archiveMigration(source, { key: `holdings-patch/${source.docId}/${oldId}/${phase}/${sha256}`,
    filename: `holdings-patch-${phase}.json`, sha256, bytes: bytes.length }, bytes);
}
async function readPatchProof(file: MigrationFile): Promise<Buffer> {
  assert.match(file.sha256, /^[a-f0-9]{64}$/); assert(Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= 20 * 1024 * 1024);
  assert(typeof file.pageId === "string");
  const files = await listPageFiles(file.pageId, "Files"); assert.equal(files.length, 1); assert.equal(files[0].name, file.filename); assert.equal(files[0].kind, "file");
  const bytes = Buffer.from(await downloadArchivedFile(files[0], "保有明細の明示置換証拠", { maxBytes: file.bytes }));
  assert.equal(bytes.length, file.bytes); assert.equal(holdingHash(bytes), file.sha256); return bytes;
}
async function readHoldingPatchResolution(info: RecoveryInfo): Promise<HoldingPatchReplacementPost> {
  const resolution = info.patchResolution!; assert.equal(resolution.version, 1); assert.notEqual(resolution.oldId, resolution.newId);
  const proof = JSON.parse((await readPatchProof(resolution.post)).toString()) as HoldingPatchReplacementPost;
  assert.equal(proof.version, 1); assert.equal(proof.kind, "holding-patch-replacement");
  for (const name of ["source", "ownerName", "zipSha256", "factsSha256"] as const) assert.deepEqual(proof[name], info[name]);
  assert.deepEqual(proof.pre, resolution.pre); assert.equal(proof.journal.before.id, resolution.oldId); assert.equal(proof.replacement.id, resolution.newId);
  assert.equal(resolution.post.key, `holdings-patch/${info.source.docId}/${resolution.oldId}/POST/${resolution.post.sha256}`);
  const { changed } = qualifyHoldingPatchJournal(proof.journal);
  assert.equal(holdingHash(proof.legacyPreUtf8), proof.legacyPre.sha256);
  const legacy = JSON.parse(proof.legacyPreUtf8); assert.deepEqual(legacy.source, info.source); assert.equal(legacy.sourceZipSha256, info.zipSha256); assert.equal(legacy.factsSha256, info.factsSha256);
  assertSameHoldingPage(legacy.rows.find((page: HoldingPage) => page.id === resolution.oldId), proof.journal.before);
  assertReplacementPost(proof.replacement, proof.journal.before, changed, proof.journal.schema);
  assertRetiredHoldingPatch(await notionRequest<HoldingPage>("GET", `/pages/${resolution.oldId}`, undefined, { singleAttempt: true }), proof.journal);
  return proof;
}

/** 原40行のPREを後続windowの新10行PREで失わず、別ID対応を全原表の完了前に物理保存する。 */
async function finishHoldingPatchMigration(info: RecoveryInfo, proof: HoldingPatchReplacementPost,
  parsed: ShareholdingsExtraction, rows: HoldingPage[], schema: HoldingsSchema): Promise<MigrationFile> {
  const legacy = JSON.parse(proof.legacyPreUtf8) as { rows: HoldingPage[] };
  assert.equal(holdingHash(proof.legacyPreUtf8), proof.legacyPre.sha256);
  const resolved = resolveHoldingRows(info.source, info.ownerName, parsed.holdings, parsed.holdings, rows);
  assert.equal(resolved.status, "ready");
  const expected = parsed.holdings.map(holding => ({ ...holdingProperties(info.source, info.ownerName, holding),
    ...sourceProperties(parsed, holding, info.zipSha256), ...valuationProperties(holding, { status: "unavailable", identity: null, reason: "銘柄同定・個別価格・分割観測の保存原本が未指定です" }) }));
  const mapping = legacy.rows.map(before => {
    const indexes = parsed.holdings.flatMap((holding, i) => holding.name === richValue(before.properties["銘柄名"]) ? [i] : []);
    assert.equal(indexes.length, 1); const i = indexes[0], after = resolved.selected[i].existing; assert(after);
    if (before.id === info.patchResolution!.oldId) { assert.equal(after.id, info.patchResolution!.newId); assertReplacementPost(after, before, expected[i], schema); }
    else assertMigrationPost(after, before, expected[i], schema);
    return { oldId: before.id, newId: after.id, holdingIndex: i, row: after };
  });
  assert.equal(new Set(mapping.map(v => v.oldId)).size, legacy.rows.length); assert.equal(new Set(mapping.map(v => v.newId)).size, legacy.rows.length);
  assert.equal(rows.length, parsed.holdings.length + proof.extraRowIds.length);
  for (const id of proof.extraRowIds) assertSameHoldingPage(rows.find(page => page.id === id)!, proof.periodRows.find(page => page.id === id)!);
  assertRetiredHoldingPatch(await notionRequest<HoldingPage>("GET", `/pages/${info.patchResolution!.oldId}`, undefined, { singleAttempt: true }), proof.journal);
  return archivePatchProof(info.source, info.patchResolution!.oldId, "LEGACY-POST", { version: 1, source: info.source, zipSha256: info.zipSha256,
    factsSha256: info.factsSha256, originalLegacyPre: proof.legacyPre, replacementProof: info.patchResolution!.post, mapping, oldExtraRowsPreserved: proof.extraRowIds,
    unknownOriginalACKReconstructed: false, oldPendingCleared: false });
}

/** 明示CLIだけの構成的な置換。旧PATCHの再送/採用やgeneric publisherのunknown例外ではない。 */
export async function replaceUnknownHoldingPatch(args: {
  source: ShareholdingsSource; ownerName: string; archivePageId: string; zip: Buffer;
  journal: HoldingPatchJournal; legacyPre: ArchivedSource; assertLatestSource: () => Promise<void>;
}): Promise<{ oldId: string; newId: string; resolution: HoldingPatchResolution; sourceNextHoldingOffset: 0; sourceComplete: false }> {
  assert(args.zip.length <= HOLDINGS_ZIP_MAX_BYTES);
  const { changed } = qualifyHoldingPatchJournal(args.journal), parsed = parseShareholdingsData(args.zip, args.source, { qualifySource: entries => verifyHoldingsSourceEntries(entries, args.source) });
  assert.equal(parsed.status, "ok"); assert.equal(parsed.holderScope, "filer_only"); assert(parsed.holdings.length > 0 && parsed.holdings.length <= 100);
  const zipSha256 = holdingHash(args.zip), factsSha256 = holdingsFactsSha256(parsed.holdings), oldId = args.journal.before.id;
  const rowParts = changed["出典明細行"]?.rich_text; assert(Array.isArray(rowParts));
  const rowKey = rowParts.map(part => { assert.equal(typeof part.text?.content, "string"); return part.text!.content; }).join("");
  const index = parsed.holdings.findIndex(holding => rowKey === `${holding.tableIndex}:${holding.rowIndex}`);
  assert(index >= 0); const holding = parsed.holdings[index];
  const expected = { ...holdingProperties(args.source, args.ownerName, holding), ...sourceProperties(parsed, holding, zipSha256),
    ...valuationProperties(holding, { status: "unavailable", identity: null, reason: "銘柄同定・個別価格・分割観測の保存原本が未指定です" }) };
  assert.deepEqual(changed, expected, "元PATCH全値が保存原表の通常producerと一致しません");
  const writableReplacement = replacementProperties(args.journal.before, changed);
  const unknown = await readUnknownHoldingsSources(await recoveryDatabase()), target = unknown.filter(v => v.hold.archivePageId === args.archivePageId);
  assert.equal(target.length, 1); const sourcePage = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`, undefined, { singleAttempt: true });
  assertSameHoldingPage(sourcePage, target[0].page); assert.deepEqual(target[0].hold.source, args.source);
  const info = JSON.parse(richValue(sourcePage.properties["保有明細再開情報"])) as RecoveryInfo;
  assert.equal(info.ownerName, args.ownerName); assert.equal(info.zipSha256, zipSha256); assert.equal(info.factsSha256, factsSha256);
  assert.equal(info.parsed, parsed.holdings.length); assert.equal(info.sourceNextHoldingOffset, 0); assert.equal(info.patchResolution, undefined);
  assert(info.legacyMigration); assert.equal(info.legacyMigration.offset, 0); assert.equal(info.legacyMigration.post, undefined);
  const legacyPre = { ...info.legacyMigration.pre, pageId: args.legacyPre.archivePageId };
  assert.equal(legacyPre.filename, args.legacyPre.filename); assert.equal(legacyPre.sha256, args.legacyPre.sha256);
  assert.equal(holdingHash(args.legacyPre.bytes), legacyPre.sha256); assert.equal(args.legacyPre.bytes.length, legacyPre.bytes);
  const legacy = JSON.parse(Buffer.from(args.legacyPre.bytes).toString()) as { source: ShareholdingsSource; ownerName: string; sourceZipSha256: string; factsSha256: string; offset: number; rows: HoldingPage[] };
  assert.deepEqual(legacy.source, args.source); assert.equal(legacy.ownerName, args.ownerName); assert.equal(legacy.sourceZipSha256, zipSha256); assert.equal(legacy.factsSha256, factsSha256); assert.equal(legacy.offset, 0);
  assert.deepEqual(legacy.rows.map(page => page.id), info.legacyMigration.rowIds); assert(legacy.rows.length > 0 && legacy.rows.length <= 100);
  assertSameHoldingPage(legacy.rows.find(page => page.id === oldId)!, args.journal.before);
  const schema = await readHoldingsSchema(); assert.equal(schema.id, args.journal.schema.id); assert.deepEqual(schema.properties, args.journal.schema.properties); assert.deepEqual(schema.description, args.journal.schema.description); assert.equal(Object.keys(buildHoldingsSchemaPatch(schema).properties).length, 0);
  const periodRows = await readHoldingPeriodRows(schema.id, args.source), found = resolveHoldingRows(args.source, args.ownerName, parsed.holdings, parsed.holdings, periodRows);
  assert.equal(found.status, "ready");
  assert.equal(found.selected[index].existing?.id, oldId);
  const current = await inspectHoldingPatch({ before: args.journal.before, changed, schema }); assert.notEqual(current.status, "unknown");
  assertSameHoldingPage(current.current, found.selected[index].existing!);
  for (const [i, choice] of found.selected.entries()) {
    if (i < index) assert.equal(verifyCompletedHoldingsSource(args.source, args.ownerName, { ...parsed, holdings: [parsed.holdings[i]] }, zipSha256, periodRows).status, "verified");
    if (i > index && choice.existing) assertSameHoldingPage(choice.existing, legacy.rows.find(page => page.id === choice.existing!.id)!);
  }
  const boundIds = new Set(found.selected.flatMap(choice => choice.existing ? [choice.existing.id] : [])), extraRowIds = periodRows.filter(page => !boundIds.has(page.id)).map(page => page.id);
  await verifyArchivedAttachments(args.archivePageId, [{ filename: edinetArchiveFilename(args.source.docId, 1), bytes: args.zip }], "明示置換の同一提出者type1");
  await verifyArchivedAttachments(legacyPre.pageId, [{ filename: legacyPre.filename, bytes: args.legacyPre.bytes }], "明示置換の旧全移行PRE");
  const preValue = { version: 1 as const, kind: "holding-patch-replacement" as const, source: args.source, ownerName: args.ownerName,
    zipSha256, factsSha256, journal: args.journal, sourcePage, periodRows, legacyPre, legacyPreUtf8: Buffer.from(args.legacyPre.bytes).toString(), holdingIndex: index, extraRowIds };
  const pre = await archivePatchProof(args.source, oldId, "PRE", preValue);
  await args.assertLatestSource(); assertSameHoldingPage(await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`), sourcePage);
  const finalOld = await inspectHoldingPatch({ before: args.journal.before, changed, schema }); assert.notEqual(finalOld.status, "unknown"); assertSameHoldingPage(finalOld.current, current.current);
  const retiredAck = await notionRequest<HoldingPage>("PATCH", `/pages/${oldId}`, { archived: true }, { singleAttempt: true }); assertRetiredHoldingPatch(retiredAck, args.journal);
  const retired = await notionRequest<HoldingPage>("GET", `/pages/${oldId}`, undefined, { singleAttempt: true }); assertRetiredHoldingPatch(retired, args.journal);
  await args.assertLatestSource();
  const created = await notionRequest<HoldingPage>("POST", "/pages", { parent: { database_id: schema.id }, properties: writableReplacement }, { singleAttempt: true });
  assert.match(created.id.replaceAll("-", ""), /^[a-f0-9]{32}$/); assertReplacementPost(created, args.journal.before, changed, schema);
  const replacement = await notionRequest<HoldingPage>("GET", `/pages/${created.id}`, undefined, { singleAttempt: true }); assertReplacementPost(replacement, args.journal.before, changed, schema); assertSameHoldingPage(replacement, created);
  const periodAfter = await readHoldingPeriodRows(schema.id, args.source);
  assert.equal(periodAfter.length, periodRows.length); assert(!periodAfter.some(page => page.id === oldId));
  for (const before of periodRows.filter(page => page.id !== oldId)) assertSameHoldingPage(periodAfter.find(page => page.id === before.id)!, before);
  assertSameHoldingPage(periodAfter.find(page => page.id === replacement.id)!, replacement);
  assert.equal(verifyCompletedHoldingsSource(args.source, args.ownerName, { ...parsed, holdings: parsed.holdings.slice(0, index + 1) }, zipSha256, periodAfter).status, "verified");
  const post = await archivePatchProof(args.source, oldId, "POST", { ...preValue, pre, retired, replacement, periodAfter } satisfies HoldingPatchReplacementPost);
  const resolution: HoldingPatchResolution = { version: 1, oldId, newId: replacement.id, pre, post };
  await args.assertLatestSource();
  const resumed = await recordRecoveryInfo(args.archivePageId, { ...info, sourceQueueVersion: 2, patchResolution: resolution }, "再開待ち", "未知PATCHの旧IDを物理保全・退役し別IDへ置換。全原表/旧extraを照合、旧cursor0を維持。原要求は再送しません", false, undefined, sourcePage);
  assert.equal(resumed.created_time, sourcePage.created_time); assert.deepEqual(Object.keys(resumed.properties).sort(), Object.keys(sourcePage.properties).sort());
  for (const [name, value] of Object.entries(sourcePage.properties)) if (!["保有明細状態", "保有明細理由", "保有明細再開情報"].includes(name)) assert.deepEqual(stableProperty(resumed.properties[name]), stableProperty(value), "明示置換で原本/他propsを変更しません");
  return { oldId, newId: replacement.id, resolution, sourceNextHoldingOffset: 0, sourceComplete: false };
}

export function holdingProperties(source: ShareholdingsSource, ownerName: string, holding: Shareholding): Record<string, HoldingProperty> {
  return {
    "Name": { title: splitRichText(`${source.stockCode} ${ownerName} → ${holding.name}`) },
    "保有会社コード": rt(source.stockCode), "保有会社": rt(ownerName), "銘柄名": rt(holding.name),
    "保有株数": { number: holding.shares }, "株数単位": rt("株"),
    "帳簿価額（円）": { number: holding.bookValueYen },
    "株価": { number: null }, "保有時価": { number: null }, "通貨": rt(""), "基準日": { date: null },
    "区分": { select: { name: "未確認" } }, "保有種別": { select: { name: holding.kind } },
    "期末": { date: { start: source.fiscalYearEnd } },
    "出典文書ID": rt(source.docId), "出典要素ID": rt("jpcrp_cor:ShareholdingsTextBlock"),
    "出典明細行": rt(`${holding.tableIndex}:${holding.rowIndex}`), "原本照合済": { checkbox: true },
  };
}

function assertProperties(actual: Record<string, HoldingProperty>, expected: Record<string, HoldingProperty>): void {
  for (const [name, value] of Object.entries(expected)) {
    const type = Object.keys(value)[0] as keyof HoldingProperty;
    assert.equal(actual[name]?.type, type);
    if (type === "rich_text" || type === "title") {
      const parts = actual[name][type];
      assert.ok(Array.isArray(parts));
      for (const part of parts) {
        assert.equal(part.type, "text");
        assert.equal(typeof part.plain_text, "string");
        assert.equal(typeof part.text?.content, "string");
        assert.equal(part.plain_text, part.text?.content);
      }
      const expectedParts = value[type];
      assert.ok(Array.isArray(expectedParts));
      assert.equal(parts.map(p => p.plain_text).join(""), expectedParts.map(p => p.text?.content).join(""));
    } else if (type === "select") {
      assert.ok(value.select);
      assert.equal(actual[name].select?.name, value.select.name);
    }
    else if (type === "date") assert.deepEqual(actual[name].date, value.date === null ? null : { ...value.date, end: null, time_zone: null });
    else assert.equal(actual[name][type], value[type]);
  }
}

function assertPriceStatus(properties: Record<string, HoldingProperty>, schema: HoldingsSchema): void {
  const status = properties["価格状態"], checked = properties["価格照合済"];
  const schemaId = schema.properties["価格状態"].id;
  assert.ok(typeof schemaId === "string" && schemaId.length > 0, "価格状態のschema IDが欠けています");
  assert.equal(status?.id, schemaId, "価格状態のproperty IDが不一致です");
  assert.equal(status?.type, "formula", "価格状態がformulaではありません");
  assert.equal(checked?.type, "checkbox"); assert.equal(typeof checked.checkbox, "boolean");
  assert.deepEqual(status.formula, { type: "string", string: checked.checkbox
    ? "期末参考時価（期末株数×採用終値）" : "未取得（価格・通貨・株数単位の照合未成立）" }, "価格状態の計算結果が照合済フラグと不一致です");
}

export interface ShareholdingsBudget { remainingRows: number }
/** 全raw factsを固定列・原表順で束縛する。価格取得結果は混ぜない。 */
export function holdingsFactsSha256(holdings: readonly Shareholding[]): string {
  return createHash("sha256").update(JSON.stringify(holdings.map(h => [h.name, h.kind, h.shares, h.sharesRaw,
    h.sharesUnit, h.bookValueYen, h.bookValueRaw, h.bookValueUnit, h.listingStatus, h.price, h.priceDate,
    h.priceCurrency, h.tableIndex, h.rowIndex]))).digest("hex");
}

/** Explicit one-source operation only. Automatic ingest may not downgrade a completed source. */
export async function quarantineSavedHoldingSource(args: {
  source: ShareholdingsSource; ownerName: string; archivePageId: string; zip: Buffer;
  expectedSource: HoldingPage; expectedPeriod: HoldingPage[]; expectedRows: HoldingPage[];
  schema: HoldingsSchema; acceptedHoldings: Shareholding[]; originalIntent: unknown;
  assertLatestSource: () => Promise<void>;
}): Promise<{ status: "quarantined"; rows: 4; pre: MigrationFile; post: MigrationFile; pricesAccepted: 0 }> {
  assert(args.zip.length > 0 && args.zip.length <= HOLDINGS_ZIP_MAX_BYTES);
  assert.equal(args.expectedRows.length, 4); assert.equal(args.acceptedHoldings.length, 4);
  assert.equal(new Set(args.expectedRows.map(row => row.id)).size, 4);
  const parsed = parseShareholdingsData(args.zip, args.source, { qualifySource: entries => verifyHoldingsSourceEntries(entries, args.source) });
  assert.equal(parsed.status, "unsupported"); assert.equal(parsed.holderScope, "unqualified");
  assert.equal(parsed.holdings.length, 0); assert(typeof parsed.reason === "string" && parsed.reason.startsWith("最大保有会社「"));
  const reason = parsed.reason, zipSha256 = holdingHash(args.zip), factsSha256 = holdingsFactsSha256(args.acceptedHoldings);
  const sourceDbId = await sourceDatabase(), sourceSchema = await notionRequest<HoldingsSchema>("GET", `/databases/${sourceDbId}`);
  for (const [name, definition] of Object.entries(RECOVERY)) assert.equal(sourceSchema.properties[name]?.type, Object.keys(definition)[0], "明示保留でschemaを作成しません");
  for (const name of ["保有明細状態", "保有価格状態"]) assert(sourceSchema.properties[name].select?.options.some(option => option.name === "要確認"), "明示保留でselect optionを追加しません");
  const schema = await readHoldingsSchema(); assert.deepEqual(schema, args.schema);
  assert.equal(Object.keys(buildHoldingsSchemaPatch(schema).properties).length, 0);
  await args.assertLatestSource(); await assertNoUnknownHoldingPeriod(args.source, args.archivePageId);
  const saved = await readSavedHoldingsZip(args.source); assert.equal(saved.status, "ready");
  assert.equal(saved.archivePageId, args.archivePageId); assert.equal(saved.sha256, zipSha256); assert(saved.bytes.equals(args.zip));
  const before = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`, undefined, { singleAttempt: true });
  qualifyRecoveryPage(before, args.archivePageId, sourceDbId, args.source); assertSameHoldingPage(before, args.expectedSource);
  assert.equal(before.properties["保有明細状態"].select?.name, "明細原本照合済");
  assert.equal(before.properties["保有価格状態"].select?.name, "再開待ち");
  const info = JSON.parse(richValue(before.properties["保有明細再開情報"])) as RecoveryInfo;
  const priceInfo = JSON.parse(richValue(before.properties["保有価格再開情報"])) as RecoveryInfo;
  for (const value of [info, priceInfo]) {
    assert.deepEqual(value.source, args.source); assert.equal(value.ownerName, args.ownerName);
    assert.equal(value.zipSha256, zipSha256); assert.equal(value.zipBytes, args.zip.length);
    assert.equal(value.parsed, 4); assert.equal(value.factsSha256, factsSha256);
  }
  assertSourceQueueVersion(info); assert.equal(info.sourceNextHoldingOffset, 4);
  assert.equal(priceInfo.priceQueueVersion, 1); assert.equal(priceInfo.nextHoldingOffset, 0); assert.equal(priceInfo.unavailableRows, 0);
  const period = await readHoldingPeriodRows(schema.id, args.source);
  assert.equal(period.length, args.expectedPeriod.length);
  for (const page of [before, ...period]) {
    assert(typeof page.created_time === "string" && Number.isFinite(Date.parse(page.created_time)));
    assert(typeof page.last_edited_time === "string" && Number.isFinite(Date.parse(page.last_edited_time)));
    assert(Date.parse(page.created_time) <= Date.parse(page.last_edited_time));
  }
  for (const row of period) assertSameHoldingPage(row, args.expectedPeriod.find(expected => expected.id === row.id)!);
  const resolved = resolveHoldingRows(args.source, args.ownerName, args.acceptedHoldings, args.acceptedHoldings, period);
  assert.equal(resolved.status, "ready");
  for (const [i, choice] of resolved.selected.entries()) {
    const row = choice.existing; assert(row); assert.equal(choice.migrateLegacy, false);
    assertSameHoldingPage(row, args.expectedRows[i]);
    assertProperties(row.properties, Object.fromEntries(Object.entries({ ...holdingProperties(args.source, args.ownerName, args.acceptedHoldings[i]),
      ...sourceProperties(parsed, args.acceptedHoldings[i], zipSha256) }).filter(([name]) => !VALUATION_COLUMNS.has(name))));
    assert.equal(row.properties["原本照合済"].checkbox, true); assert.equal(row.properties["価格照合済"].checkbox, false);
    for (const name of ["株価", "保有時価"]) assert.equal(row.properties[name].number, null, "価格値がある行は明示保留の対象外です");
    assertPriceStatus(row.properties, schema);
  }
  const appendReason = (property: HoldingProperty) => {
    const original = richValue(property); return rt(original.length === 0 ? reason : `${original}。${reason}`);
  };
  const changes = args.expectedRows.map(row => ({ "原本照合済": { checkbox: false }, "欠測理由": appendReason(row.properties["欠測理由"]) }));
  const sourceChanges = { "保有明細状態": { select: { name: "要確認" } }, "保有明細理由": appendReason(before.properties["保有明細理由"]),
    "保有価格状態": { select: { name: "要確認" } }, "保有価格理由": appendReason(before.properties["保有価格理由"]) };
  for (const properties of [...changes, sourceChanges]) {
    for (const value of Object.values(properties)) if ("rich_text" in value) assert(value.rich_text.length <= 100);
    assert(Buffer.byteLength(JSON.stringify({ properties })) <= 400_000, "値を切り詰めず保留操作を停止します");
  }
  const archive = async (phase: "PRE" | "POST", value: unknown): Promise<MigrationFile> => {
    const bytes = Buffer.from(JSON.stringify(value) + "\n"), sha256 = holdingHash(bytes);
    assert(bytes.length <= 20 * 1024 * 1024);
    const file = { key: `holdings-owner-quarantine/${args.source.docId}/${phase}/${sha256}`, filename: `holdings-owner-${phase}.json`, sha256, bytes: bytes.length };
    const stored = await recordPrimaryData({ service: "yuho-quant", key: file.key, source: "保有主体の明示保留・原値保全", requireExistingDatabase: true, metadata: {
      source: args.source, zipSha256, factsSha256, reason, originalValuesPreserved: true, pricesAccepted: 0,
    }, files: [{ filename: file.filename, contentType: "application/json", bytes }] });
    assert.equal(stored.fileTooLarge, false); assert(stored.manifestMatch === "written" || stored.manifestMatch === "same");
    await verifyArchivedAttachments(stored.pageId, [{ filename: file.filename, bytes }], "保有主体の明示保留の物理全文");
    return { ...file, pageId: stored.pageId };
  };
  const evidence = { version: 1, kind: "holding-owner-quarantine", source: args.source, ownerName: args.ownerName, zipSha256,
    factsSha256, reason, acceptedHoldings: args.acceptedHoldings, originalIntent: args.originalIntent, sourcePage: before, periodRows: period, targetRowIds: args.expectedRows.map(row => row.id), changes, sourceChanges };
  const pre = await archive("PRE", evidence), observed: HoldingPage[] = [];
  const assertFresh = async () => {
    await args.assertLatestSource();
    assertSameHoldingPage(await notionRequest<HoldingPage>("GET", `/pages/${before.id}`, undefined, { singleAttempt: true }), before);
    const current = await readHoldingPeriodRows(schema.id, args.source); assert.equal(current.length, period.length);
    for (const row of current) {
      const prior = observed.find(after => after.id === row.id);
      assertSameHoldingPage(row, prior === undefined ? period.find(old => old.id === row.id)! : prior);
    }
  };
  for (const [i, row] of args.expectedRows.entries()) {
    await assertFresh();
    assertSameHoldingPage(await notionRequest<HoldingPage>("GET", `/pages/${row.id}`, undefined, { singleAttempt: true }), row);
    const ack = await notionRequest<HoldingPage>("PATCH", `/pages/${row.id}`, { properties: changes[i] }, { singleAttempt: true });
    assertMigrationPost(ack, row, changes[i], schema, false);
    assert(typeof ack.last_edited_time === "string" && Number.isFinite(Date.parse(ack.last_edited_time)) && Date.parse(ack.last_edited_time) >= Date.parse(row.last_edited_time!));
    const actual = await notionRequest<HoldingPage>("GET", `/pages/${row.id}`, undefined, { singleAttempt: true });
    assertMigrationPost(actual, row, changes[i], schema, false); assertSameHoldingPage(actual, ack); observed.push(actual);
  }
  await assertFresh();
  const ack = await notionRequest<HoldingPage>("PATCH", `/pages/${before.id}`, { properties: sourceChanges }, { singleAttempt: true });
  const sourceAfter = await notionRequest<HoldingPage>("GET", `/pages/${before.id}`, undefined, { singleAttempt: true });
  for (const actual of [ack, sourceAfter]) {
    assertProperties(actual.properties, sourceChanges);
    for (const name of ["object", "id", "parent", "archived", "in_trash", "created_time"] as const) assert.deepEqual(actual[name], before[name]);
    assert.deepEqual(Object.keys(actual.properties).sort(), Object.keys(before.properties).sort());
    assert(typeof actual.last_edited_time === "string" && Number.isFinite(Date.parse(actual.last_edited_time)));
    assert(Date.parse(actual.last_edited_time) >= Date.parse(before.last_edited_time!));
    for (const [name, value] of Object.entries(before.properties)) if (!Object.hasOwn(sourceChanges, name)) assert.deepEqual(stableProperty(actual.properties[name]), stableProperty(value));
  }
  assertSameHoldingPage(sourceAfter, ack);
  const periodAfter = await readHoldingPeriodRows(schema.id, args.source); assert.equal(periodAfter.length, period.length);
  for (const row of periodAfter) {
    const prior = observed.find(after => after.id === row.id);
    assertSameHoldingPage(row, prior === undefined ? period.find(old => old.id === row.id)! : prior);
  }
  const post = await archive("POST", { ...evidence, pre, sourceAfter, periodAfter });
  await args.assertLatestSource();
  assertSameHoldingPage(await notionRequest<HoldingPage>("GET", `/pages/${before.id}`, undefined, { singleAttempt: true }), sourceAfter);
  const finalPeriod = await readHoldingPeriodRows(schema.id, args.source); assert.equal(finalPeriod.length, periodAfter.length);
  for (const row of finalPeriod) assertSameHoldingPage(row, periodAfter.find(expected => expected.id === row.id)!);
  return { status: "quarantined", rows: 4, pre, post, pricesAccepted: 0 };
}
interface PublishHoldingsArgs {
  /** source/priceとも同じ通常D1の原一覧状態を必須照合し、古いqueueの迂回を防ぐ。 */
  sourceDb: ReportedSourceDb;
  source: ShareholdingsSource; ownerName: string; zip: Buffer; archivePageId: string; maxRows: number;
  budget?: ShareholdingsBudget;
  /** Actions/Node正常入口だけ明示有効。Worker adminは未測定full診断を起動しない。 */
  observeIssuedShares?: true;
  issuedSharesFilingDateEvidence?: IssuedShareObservation["filingDateEvidence"];
  /** 旧cursor欠測HOLDの明示再資格だけ。全props/clockと全原表factsを物理PREへ固定する。 */
  sourceWindowPre?: ArchivedSource;
  /** publishVerifiedでは物理全文照合済みの原本だけ。保存入口は内部で照合する。 */
  valuationSources?: { codeList: ArchivedSource; prices: readonly ArchivedSource[]; evidenceScope?: string; officialIssuerNames?: OfficialIssuerNames; priceIndex?: HoldingsPriceIndex; checkOfficialIssuerNames?: () => Promise<{ status: "verified" } | { status: "held"; reason: string; reasonCode?: "budget_exhausted" | "issuer_source_unavailable" }> };
}

export interface HoldingPriceBudget { remainingChunks: number; remainingBytes: number }
export type HoldingPriceSourceLoader = (holdings: readonly Shareholding[], budget: HoldingPriceBudget, shouldStop?: () => boolean, fiscalYearEnd?: string, nameChanges?: readonly HoldingNameChange[]) => Promise<
  { status: "ready"; snapshotId: string; evidenceScope: string; codeList: ArchivedSource; prices: ArchivedSource[]; officialIssuerNames?: OfficialIssuerNames; priceIndex?: HoldingsPriceIndex; checkOfficialIssuerNames?: () => Promise<{ status: "verified" } | { status: "held"; reason: string; reasonCode?: "budget_exhausted" | "issuer_source_unavailable" }> } |
  { status: "held"; reason: string; reasonCode: "snapshot_unavailable" | "budget_exhausted" | "issuer_source_unavailable" }
>;

export type PublishHoldingsResult = (
  | { status: "published"; parsed: number; created: number; updated: number; unchanged: number; unavailable?: number; pending?: boolean;
      windowUnavailableReasons?: Array<{ reason: string; rows: number }> }
  | { status: "held"; parsed: number; reason: string; usedRows?: number; pending?: boolean;
      reasonCode?: "explicit_not_applicable"; notApplicable?: ShareholdingsNotApplicable }) & { issuedSharesObservation?: IssuedShareObservation };

/** parserの型付き原本根拠を持つ不該当だけ。通常HOLD・途中window・根拠欠けは未完のまま。 */
export function isExplicitNotApplicableHoldings(result: PublishHoldingsResult): boolean {
  if (result.status !== "held" || result.reasonCode !== "explicit_not_applicable" || result.parsed !== 0 || result.pending === true) return false;
  const proof = result.notApplicable;
  if (proof === null || typeof proof !== "object" || Array.isArray(proof) || proof.version !== 1 ||
      !["whole_section_not_applicable", "filer_both_investment_purposes_absent"].includes(proof.basis)) return false;
  if (![proof.zipSha256, proof.memberSha256, proof.blockHtmlSha256].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) ||
      typeof proof.filename !== "string" || !proof.filename.trim() || typeof proof.statement !== "string" || !proof.statement.trim() ||
      typeof proof.elementNamespace !== "string" || !/^http:\/\/disclosure\.edinet-fsa\.go\.jp\/taxonomy\/jpcrp\/\d{4}-\d{2}-\d{2}\/jpcrp_cor$/.test(proof.elementNamespace) ||
      proof.inlineNamespace !== "http://www.xbrl.org/2008/inlineXBRL") return false;
  const context = proof.context;
  return context !== null && typeof context === "object" && context.contextRef === "FilingDateInstant" &&
    typeof context.entity === "string" && /^E[0-9]{5}-000$/.test(context.entity) && typeof context.instantDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(context.instantDate) && Number.isFinite(Date.parse(context.instantDate)) &&
    new Date(context.instantDate).toISOString().slice(0, 10) === context.instantDate;
}

/**
 * recordEdinetZip(type1)の物理全文照合を終えた同一bytesだけを渡す。
 * 原本の再取得・再アップロードはしない。全原表を固定し、残run枠だけを読戻して再開する。
 * windowの完了は通全体の完了と区別し、最後だけ価格queueへ渡す。
 */
export async function publishVerifiedShareholdings(args: PublishHoldingsArgs): Promise<PublishHoldingsResult> {
  const diagnostic: { observation?: IssuedShareObservation } = {};
  const result = await publishHoldings(args, undefined, diagnostic);
  return diagnostic.observation === undefined ? result : { ...result, issuedSharesObservation: diagnostic.observation };
}

async function publishHoldings(args: PublishHoldingsArgs, pricePhase?: { snapshotId?: string; info: RecoveryInfo }, diagnostic?: { observation?: IssuedShareObservation }): Promise<PublishHoldingsResult> {
  if (pricePhase) assertPreviousPricePass(pricePhase.info);
  assert.ok(Number.isSafeInteger(args.maxRows) && args.maxRows >= 0 && args.maxRows <= 1000);
  assert.ok(args.ownerName.trim().length > 0);
  if (args.budget) assert.ok(Number.isSafeInteger(args.budget.remainingRows) && args.budget.remainingRows >= 0 && args.budget.remainingRows <= 100);
  const maxRows = Math.min(100, args.budget ? Math.min(args.maxRows, args.budget.remainingRows) : args.maxRows);
  const checkReported = async (reserved: number, parsed: number): Promise<PublishHoldingsResult | undefined> => {
    try { await assertReportedDocumentUsable(args.sourceDb, args.source.docId); }
    catch (error) {
      if (!(error instanceof ReportedDocumentHoldError)) throw error;
      if (args.budget) args.budget.remainingRows += reserved; // 既知READ-only HOLDだけを返す。未知は予約保持。
      return { status: "held", parsed, reason: error.message };
    }
  };
  const hold = async (reason: string, parsed: number, retry: boolean, pricePreflight = false,
    notApplicable?: ShareholdingsNotApplicable): Promise<PublishHoldingsResult> => {
    assert.ok(notApplicable === undefined || !pricePhase, "既存価格queueを明示不該当へ付け替えません");
    if (pricePhase) await recordRecoveryInfo(args.archivePageId, pricePhase.info, retry ? "再開待ち" : "要確認", reason, true, undefined, undefined, pricePreflight);
    else await recordRecoveryMarker(args, notApplicable === undefined ? (retry ? "再開待ち" : "要確認") : "原本明示不該当", reason, parsed, undefined, diagnostic?.observation, notApplicable);
    return { status: "held", parsed, reason, ...(retry ? { pending: true } : {}),
      ...(notApplicable === undefined ? {} : { reasonCode: "explicit_not_applicable", notApplicable }) };
  };
  if (args.zip.length > HOLDINGS_ZIP_MAX_BYTES) {
    const reported = await checkReported(0, 0); if (reported) return reported;
    if (!pricePhase) await assertNoUnknownHoldingPeriod(args.source, args.archivePageId);
    return hold("1原本20MiBの解析予算を超えています", 0, false);
  }
  const parsed = parseShareholdingsData(args.zip, args.source, diagnostic === undefined ? undefined : { qualifySource: entries => {
    if (args.observeIssuedShares === true) diagnostic.observation = observeIssuedShares(args.zip, args.source,
        args.issuedSharesFilingDateEvidence === undefined ? null : args.issuedSharesFilingDateEvidence, entries);
    else {
      let identity: IssuedShareObservation["sourceQualification"];
      try { const proof = verifyHoldingsSourceEntries(entries, args.source); identity = proof.status === "verified" ? { status: "verified", reason: null } : proof; }
      catch (error) { identity = { status: "held", reason: `原本/DEI資格を確定できません: ${error instanceof Error ? error.message : String(error)}` }; }
      diagnostic.observation = unobservedIssuedShares(args.zip, args.source,
        identity.status === "held" && identity.reason !== null ? identity.reason : "このcallerはfull観測を有効化していません。Worker実負荷は未受入です", identity);
    }
    const identity = diagnostic.observation.sourceQualification;
    return identity.status === "verified" ? { status: "verified" } : { status: "held", reason: identity.reason === null ? "提出者原本資格は未確認です" : identity.reason };
  } });
  // Keep the shared run reservation synchronous, before the new source guard's first await.
  const reservedRows = parsed.status === "ok" && parsed.holderScope === "filer_only" ? Math.min(maxRows, parsed.holdings.length) : 0;
  if (args.budget) args.budget.remainingRows -= reservedRows;
  const reported = await checkReported(reservedRows, parsed.holdings.length); if (reported) return reported;
  if (!pricePhase) await assertNoUnknownHoldingPeriod(args.source, args.archivePageId);
  // 明示不該当は未対応表と区別するが、空配列成功や価格queueへ変換しない。
  if (parsed.status === "explicit_not_applicable") {
    assert.equal(parsed.holderScope, "filer_only"); assert.equal(parsed.holdings.length, 0);
    assert.ok(parsed.notApplicable && parsed.reason);
    assert.equal(parsed.notApplicable.zipSha256, createHash("sha256").update(args.zip).digest("hex"));
    return hold(parsed.reason, 0, false, false, parsed.notApplicable);
  }
  if (parsed.status !== "ok" || parsed.holderScope !== "filer_only") {
    return hold(parsed.reason ?? "提出会社の保有主体資格が未確認です", 0, false);
  }
  if (pricePhase) {
    assert.equal(pricePhase.info.parsed, parsed.holdings.length);
    assert.equal(pricePhase.info.factsSha256, holdingsFactsSha256(parsed.holdings), "価格windowの全facts/orderが変化しています");
  }
  const zipSha256 = createHash("sha256").update(args.zip).digest("hex");
  let sourceBefore: HoldingPage | undefined;
  let sourceInfo: RecoveryInfo | undefined;
  let patchResolutionProof: HoldingPatchReplacementPost | undefined;
  if (!pricePhase) {
    const dbId = await recoveryDatabase();
    sourceBefore = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`);
    qualifyRecoveryPage(sourceBefore, args.archivePageId, dbId, args.source);
    const status = sourceBefore.properties["保有明細状態"]?.select?.name;
    assert.notEqual(status, "実行中（結果未確定）", "保有明細の前回結果が未確定です。再送せず読取照合してください");
    sourceInfo = { source: args.source, ownerName: args.ownerName, zipBytes: args.zip.length, zipSha256,
      parsed: parsed.holdings.length, factsSha256: holdingsFactsSha256(parsed.holdings), sourceQueueVersion: 1, sourceNextHoldingOffset: 0,
      ...(diagnostic?.observation === undefined ? {} : { issuedSharesObservation: diagnostic.observation }) };
    const previous = sourceBefore.properties["保有明細再開情報"];
    const previousText = previous?.type === "rich_text" ? richValue(previous) : "";
    if (previousText) {
      const saved = JSON.parse(previousText) as RecoveryInfo;
      if (saved.sourceQueueVersion === undefined) {
        if (!args.sourceWindowPre) {
          if (args.budget) args.budget.remainingRows += reservedRows;
          return { status: "held", parsed: parsed.holdings.length, reason: "旧再開情報にsource cursorがありません。全props/clockの物理PREを固定した明示再資格が必要です" };
        }
        assert.ok(status === "再開待ち" || status === "要確認", "旧cursorの再資格は既知HOLDだけです");
        const pre = args.sourceWindowPre;
        assert.equal(createHash("sha256").update(pre.bytes).digest("hex"), pre.sha256);
        await verifyArchivedAttachments(pre.archivePageId, [{ filename: pre.filename, bytes: pre.bytes }], "保有明細source windowの旧PRE");
        const proof = JSON.parse(Buffer.from(pre.bytes).toString("utf8")) as { page: HoldingPage; info: RecoveryInfo };
        assert.deepEqual(proof.info, sourceInfo, "旧PREの全原表束縛が不一致です");
        for (const name of ["object", "id", "parent", "archived", "in_trash", "properties", "created_time", "last_edited_time"] as const) {
          assert.deepEqual(name === "properties" ? stableProperties(proof.page.properties) : proof.page[name],
            name === "properties" ? stableProperties(sourceBefore.properties) : sourceBefore[name], "旧PREのpage/props/clockが変更されています");
        }
        assert.ok(typeof sourceBefore.created_time === "string" && Number.isFinite(Date.parse(sourceBefore.created_time)));
        assert.ok(typeof sourceBefore.last_edited_time === "string" && Number.isFinite(Date.parse(sourceBefore.last_edited_time)));
        for (const name of ["source", "ownerName", "zipBytes", "zipSha256"] as const) assert.deepEqual(saved[name], sourceInfo[name]);
      } else {
        assert.equal(args.sourceWindowPre, undefined, "既存v1へ旧PREを適用しません");
        assertSourceQueueVersion(saved);
        sourceInfo.sourceQueueVersion = saved.sourceQueueVersion;
        for (const name of ["source", "ownerName", "zipBytes", "zipSha256", "parsed", "factsSha256"] as const) assert.deepEqual(saved[name], sourceInfo[name], "source windowの全facts/order/原本束縛が変更されています");
        assert.ok(Number.isSafeInteger(saved.sourceNextHoldingOffset) && saved.sourceNextHoldingOffset! >= 0 && saved.sourceNextHoldingOffset! <= saved.parsed);
        sourceInfo.sourceNextHoldingOffset = saved.sourceNextHoldingOffset;
        if (saved.patchResolution !== undefined) {
          sourceInfo = { ...saved, ...sourceInfo, patchResolution: saved.patchResolution };
          patchResolutionProof = await readHoldingPatchResolution(sourceInfo);
          if (status !== "明細原本照合済") assert.equal(args.valuationSources, undefined, "明示置換のsource完了前に価格を書きません");
          else {
            assert(saved.patchResolution.legacyPost, "原legacy全行の物理POSTがない置換sourceを完了扱いしません");
            const post = JSON.parse((await readPatchProof(saved.patchResolution.legacyPost)).toString());
            assert.deepEqual(post.source, args.source); assert.equal(post.zipSha256, zipSha256); assert.equal(post.factsSha256, sourceInfo.factsSha256);
            assert.deepEqual(post.replacementProof, saved.patchResolution.post); assert.deepEqual(post.originalLegacyPre, patchResolutionProof.legacyPre);
            const legacyRows = JSON.parse(patchResolutionProof.legacyPreUtf8).rows as HoldingPage[];
            assert(Array.isArray(post.mapping)); assert.equal(post.mapping.length, legacyRows.length);
            assert.deepEqual(post.mapping.map((value: { oldId: string }) => value.oldId), legacyRows.map(page => page.id));
            for (const entry of post.mapping as Array<{ oldId: string; newId: string; row: HoldingPage }>) {
              assert.equal(entry.row.id, entry.newId);
              assert.equal(entry.newId, entry.oldId === saved.patchResolution.oldId ? saved.patchResolution.newId : entry.oldId);
            }
            const names = new Set(legacyRows.map(page => richValue(page.properties["銘柄名"])));
            assert.equal(verifyCompletedHoldingsSource(args.source, args.ownerName, { ...parsed, holdings: parsed.holdings.filter(holding => names.has(holding.name)) }, zipSha256,
              post.mapping.map((entry: { row: HoldingPage }) => entry.row)).status, "verified");
          }
        }
        if (status === "明細原本照合済") {
          assert.equal(saved.sourceNextHoldingOffset, saved.parsed);
          if (args.budget) args.budget.remainingRows += reservedRows;
          if (args.valuationSources === undefined || sourceBefore.properties["保有価格状態"]?.select?.name === "価格照合完了") {
            const rows = await readHoldingPeriodRows(notionEnv.NOTION_STOCK_HOLDINGS_DB_ID(), args.source);
            const verified = verifyCompletedHoldingsSource(args.source, args.ownerName, parsed, zipSha256, rows);
            if (verified.status === "held") return { status: "held", parsed: parsed.holdings.length, reason: verified.reason };
          }
          if (args.valuationSources) {
            const priceInfo = JSON.parse(richValue(sourceBefore.properties["保有価格再開情報"])) as RecoveryInfo;
            for (const name of ["source", "ownerName", "zipBytes", "zipSha256", "parsed", "factsSha256"] as const) assert.deepEqual(priceInfo[name], sourceInfo[name]);
            assert.equal(priceInfo.priceQueueVersion, 1);
            assert.ok(Number.isSafeInteger(priceInfo.nextHoldingOffset) && priceInfo.nextHoldingOffset! >= 0 && priceInfo.nextHoldingOffset! <= priceInfo.parsed);
            assert.ok(Number.isSafeInteger(priceInfo.unavailableRows) && priceInfo.unavailableRows! >= 0 && priceInfo.unavailableRows! <= priceInfo.nextHoldingOffset!);
            if (sourceBefore.properties["保有価格状態"]?.select?.name === "価格照合完了") {
              assert.equal(priceInfo.nextHoldingOffset, priceInfo.parsed);
              assert.equal(priceInfo.unavailableRows, 0);
              return { status: "published", parsed: 0, created: 0, updated: 0, unchanged: 0 };
            }
            assert.notEqual(sourceBefore.properties["保有価格状態"]?.select?.name, "実行中（結果未確定）", "保有価格の前回結果が未確定です。再送せず読取照合してください");
            return publishHoldings(args, { info: priceInfo, snapshotId: priceInfo.snapshotId });
          }
          return { status: "published", parsed: 0, created: 0, updated: 0, unchanged: 0 };
        }
        assert.equal(status, "再開待ち", "source windowは再開待ちだけを処理します");
        assert.ok(saved.sourceNextHoldingOffset! < saved.parsed, "再開待ちのsource cursorが終端に達しています");
      }
    } else {
      assert.ok(status === undefined, "既存source状態に再開情報が欠けています。黙ってcursorを0へ戻しません");
      assert.equal(args.sourceWindowPre, undefined, "新規sourceへ旧PREは適用しません");
    }
    if (maxRows === 0) {
      await recordRecoveryInfo(args.archivePageId, sourceInfo, "再開待ち", "保有明細のrun件数予算を使い切りました。全原表固定済み", false, undefined, sourceBefore);
      return { status: "held", parsed: parsed.holdings.length, reason: "保有明細のrun件数予算を使い切りました" };
    }
  }
  const offset = pricePhase ? pricePhase.info.nextHoldingOffset! : sourceInfo!.sourceNextHoldingOffset!;
  const selected = parsed.holdings.slice(offset, offset + maxRows);
  if (args.budget) args.budget.remainingRows += reservedRows - selected.length;
  const retained = pricePhase?.info.previousPricePass === undefined ? undefined : await readHoldingPeriodRows(notionEnv.NOTION_STOCK_HOLDINGS_DB_ID(), args.source);
  const retainedChoices = retained === undefined ? undefined : resolveHoldingRows(args.source, args.ownerName, parsed.holdings, selected, retained);
  if (retainedChoices?.status === "held") return hold(retainedChoices.reason, parsed.holdings.length, false, true);
  const ready: Array<{ holding: Shareholding; valuation: HoldingValuation; properties: Record<string, HoldingProperty> }> = [];
  try {
    const catalog = args.valuationSources ? parseHoldingsCodeList(args.valuationSources.codeList) : null;
    const prices = args.valuationSources ? (args.valuationSources.priceIndex === undefined ? new HoldingsPriceIndex(args.valuationSources.prices) : args.valuationSources.priceIndex) : null;
    if (args.valuationSources?.priceIndex) args.valuationSources.priceIndex.assertSources(args.valuationSources.prices);
    for (const [index, holding] of selected.entries()) {
      const alreadyQualified = retainedChoices?.status === "ready" && retainedChoices.selected[index].existing?.properties["価格照合済"]?.checkbox === true;
      let valuation: HoldingValuation;
      try {
        valuation = alreadyQualified ? { status: "unavailable", identity: null, reason: "既照合済みの価格・根拠を保持します" } : catalog && prices
          ? await qualifyHoldingValuation({ holding, fiscalYearEnd: args.source.fiscalYearEnd, catalog, prices, officialIssuerNames: args.valuationSources?.officialIssuerNames, nameChanges: parsed.nameChanges })
          : { status: "unavailable", identity: null, reason: "銘柄同定・個別価格・分割観測の保存原本が未指定です" };
      } catch (error) {
        if (!(error instanceof HoldingPriceIssuerMismatch)) throw error;
        // 全原本を検証後の単独price商号不一致だけ。独立した他行の価格資格を取り消さない。
        valuation = { status: "unavailable", identity: null, reason: error.message };
      }
      ready.push({ holding, valuation, properties: { ...holdingProperties(args.source, args.ownerName, holding),
        ...sourceProperties(parsed, holding, zipSha256), ...valuationProperties(holding, valuation, args.valuationSources?.evidenceScope) } });
    }
    if (args.valuationSources?.checkOfficialIssuerNames) {
      const current = await args.valuationSources.checkOfficialIssuerNames();
      if (current.status === "held") return hold(current.reason, parsed.holdings.length, current.reasonCode === "budget_exhausted", true);
    }
  } catch (error) {
    if (error instanceof HoldingPriceIssuerMismatch || error instanceof HoldingPriceShareBasisMismatch) return hold(error.message, parsed.holdings.length, false, true);
    if (pricePhase) await recordRecoveryInfo(args.archivePageId, pricePhase.info, "実行中（結果未確定）", "価格原本の資格が不明です。自動再送せず読取照合してください", true);
    throw error;
  }
  if (pricePhase) await recordRecoveryInfo(args.archivePageId, pricePhase.info, "実行中（結果未確定）", "全価格windowの原本資格成立。価格列の読戻しは未完了", true);
  const dbId = notionEnv.NOTION_STOCK_HOLDINGS_DB_ID();
  const schema = await readHoldingsSchema();
  assert.equal(Object.keys(buildHoldingsSchemaPatch(schema).properties).length, 0, "保有明細schemaの受入が未完了です");
  const periodRows = await readHoldingPeriodRows(dbId, args.source);
  if (patchResolutionProof && !pricePhase) {
    const replacement = periodRows.find(page => page.id === sourceInfo!.patchResolution!.newId); assert(replacement);
    assertReplacementPost(replacement, patchResolutionProof.journal.before, qualifyHoldingPatchJournal(patchResolutionProof.journal).changed, schema);
    for (const id of patchResolutionProof.extraRowIds) assertSameHoldingPage(periodRows.find(page => page.id === id)!, patchResolutionProof.periodRows.find(page => page.id === id)!);
  }
  if (!pricePhase && offset > 0) {
    const prefix = verifyCompletedHoldingsSource(args.source, args.ownerName,
      { ...parsed, holdings: parsed.holdings.slice(0, offset) }, zipSha256, periodRows);
    if (prefix.status === "held") return hold(`既完windowの原本列が不一致です。${prefix.reason}`, parsed.holdings.length, false);
  }
  const resolved = resolveHoldingRows(args.source, args.ownerName, parsed.holdings, selected, periodRows);
  if (resolved.status === "held") return hold(resolved.reason, parsed.holdings.length, false);
  if (retainedChoices?.status === "ready") for (const [index, choice] of resolved.selected.entries()) {
    const previous = retainedChoices.selected[index].existing; assert(previous && choice.existing);
    assertSameHoldingPage(choice.existing, previous);
  }
  // 既照合行はfile/contextを含む全原本列を確認してからwrite0とする。
  for (const [index, choice] of resolved.selected.entries()) if (choice.existing?.properties["原本照合済"]?.checkbox === true) {
    try { assertProperties(choice.existing.properties, Object.fromEntries(Object.entries(ready[index].properties).filter(([name]) => !VALUATION_COLUMNS.has(name)))); }
    catch (error) { if (!(error instanceof AssertionError)) throw error; return hold("既に原本照合済みの行と保存原表の全出典・確定値が一致しません", parsed.holdings.length, false); }
  }
  const migrating = resolved.selected.filter(choice => choice.migrateLegacy).map(choice => choice.existing!);
  const preBytes = migrating.length === 0 ? undefined : Buffer.from(JSON.stringify({ source: args.source, ownerName: args.ownerName,
    sourceZipSha256: zipSha256, factsSha256: holdingsFactsSha256(parsed.holdings), offset, rows: migrating }) + "\n");
  if (preBytes !== undefined) {
    assert.equal(pricePhase, undefined, "価格phaseはlegacy原本移行をしません");
    sourceInfo!.legacyMigration = { offset, rowIds: migrating.map(page => page.id), pre: migrationFile(args.source, offset, "PRE", preBytes) };
  }
  // PRE upload未知も同じdurable source latchに残し、定時再開の対象にしない。
  if (!pricePhase) sourceBefore = await recordRecoveryInfo(args.archivePageId, sourceInfo!, "実行中（結果未確定）", "原表の資格成立。今回windowの読戻しは未完了", false, undefined, sourceBefore);
  if (preBytes !== undefined) sourceInfo!.legacyMigration!.pre = await archiveMigration(args.source, sourceInfo!.legacyMigration!.pre, preBytes);
  const migrationPosts: HoldingPage[] = [];
  const windowRows: HoldingPage[] = [];
  const result = { status: "published" as const, parsed: selected.length, created: 0, updated: 0, unchanged: 0 };
  let unavailableInWindow = 0;
  const unavailableReasons = new Map<string, number>();
  for (const [index, { holding, valuation, properties }] of ready.entries()) {
    const choice: { existing: HoldingPage | null; migrateLegacy: boolean } = resolved.selected[index];
    const existing: HoldingPage | null = choice.existing, migrateLegacy = choice.migrateLegacy;
    if (existing) {
      assert.equal(existing.object, "page");
      assert.equal(existing.parent.type, "database_id");
      assert.equal(existing.parent.database_id.replaceAll("-", ""), dbId.replaceAll("-", ""));
      assert.equal(existing.archived, false);
      assert.equal(existing.in_trash, false);
      assertProperties(existing.properties, { "保有会社コード": rt(args.source.stockCode), "銘柄名": rt(holding.name), "期末": { date: { start: args.source.fiscalYearEnd } },
        ...(migrateLegacy ? {} : { "保有種別": { select: { name: holding.kind } } }) });
      assert.equal(existing.properties["原本照合済"]?.type, "checkbox");
      assert.equal(typeof existing.properties["原本照合済"].checkbox, "boolean");
    }
    if (pricePhase) {
      assert.equal(existing?.properties["原本照合済"]?.checkbox, true, "価格phaseで原本未確定行の作成/更新はしません");
      assertPriceStatus(existing!.properties, schema);
    }
    if (pricePhase && valuation.status !== "qualified" && existing?.properties["価格照合済"]?.checkbox !== true) {
      unavailableInWindow++;
      unavailableReasons.set(valuation.reason, (unavailableReasons.get(valuation.reason) || 0) + 1);
    }
    if (existing?.properties["原本照合済"]?.checkbox === true) {
      // 期末株数/原本の照合済み行へ価格根拠だけを加える。既存の確定価格は、
      // 新しい価格原本未指定を理由にNULLへ消さない。原本側の差分はSTOP。
      const rawProperties = Object.fromEntries(Object.entries(properties).filter(([name]) => !VALUATION_COLUMNS.has(name)));
      assertProperties(existing.properties, rawProperties);
      if (valuation.status !== "qualified" && (args.valuationSources === undefined || existing.properties["価格照合済"]?.checkbox === true)) {
        windowRows.push(existing); result.unchanged++; continue;
      }
      const expected = Object.fromEntries(Object.entries(properties).filter(([name]) => VALUATION_COLUMNS.has(name)));
      if (existing.properties["価格照合済"]?.checkbox === true) {
        // 価格付けの途中で止まった書類を再開すると、済みの行は当時の銘柄一覧・価格snapshotを根拠に持つ。
        // 値と根拠は1回のPATCHで揃って書かれているので、新しい根拠と突き合わせず確定済みとして残す。
        if (pricePhase) classifyPriceReadback([priceReadbackRow(existing)], 1);
        else assertProperties(existing.properties, expected);
        windowRows.push(existing); result.unchanged++;
        continue;
      }
    }
    // 既存未検証行の旧値は専用legacy列に残り、物理PREもrootが保管している。
    const mutationProperties = !pricePhase ? properties : Object.fromEntries(Object.entries(properties).filter(([name]) => VALUATION_COLUMNS.has(name)));
    if (existing) {
      const fresh = await notionRequest<HoldingPage>("GET", `/pages/${existing.id}`);
      assertSameHoldingPage(fresh, existing);
    }
    // 通常sourceの POST /pages は client の非冪等create保護が結果不明だけを止めるため、明示429の再送を塞がない。
    // 物理置換proof付きsourceは従来どおり単発送信を維持する。
    const createOptions = patchResolutionProof ? { singleAttempt: true } as const : undefined;
    const saved: { object: string; id: string } = existing
      ? await notionRequest("PATCH", `/pages/${existing.id}`, { properties: mutationProperties }, patchResolutionProof ? { singleAttempt: true } : DAILY_ONCE)
      : await notionRequest("POST", "/pages", { parent: { database_id: dbId }, properties }, createOptions);
    assert.equal(saved.object, "page"); assert.match(saved.id.replaceAll("-", ""), /^[a-f0-9]{32}$/);
    if (existing) assert.equal(saved.id.replaceAll("-", ""), existing.id.replaceAll("-", ""), "保有明細PATCH ACKが別行です");
    const readback = await notionRequest<HoldingPage>("GET", `/pages/${saved.id}`);
    assert.equal(readback.object, "page");
    assert.equal(readback.id.replaceAll("-", ""), saved.id.replaceAll("-", ""));
    assert.equal(readback.parent.type, "database_id");
    assert.equal(readback.parent.database_id.replaceAll("-", ""), dbId.replaceAll("-", ""));
    assert.equal(readback.archived, false);
    assert.equal(readback.in_trash, false);
    assertProperties(readback.properties, properties);
    if (existing) for (const [, legacy] of LEGACY_HOLDINGS_COLUMNS) assert.deepEqual(readback.properties[legacy], existing.properties[legacy]);
    if (pricePhase && existing) {
      assertPriceStatus(readback.properties, schema);
      for (const [name, value] of Object.entries(existing.properties)) {
        // この式だけが価格照合済checkboxから再計算される。他formula・ID・旧値は保持する。
        const expected = name === "価格状態" ? { ...value, formula: readback.properties[name].formula } : value;
        if (!VALUATION_COLUMNS.has(name)) assert.deepEqual(stableProperty(readback.properties[name]), stableProperty(expected), "価格追記で他propsが変更されています");
      }
    }
    if (migrateLegacy) { assertMigrationPost(readback, existing!, properties, schema); migrationPosts.push(readback); }
    windowRows.push(readback);
    if (existing) result.updated++; else result.created++;
  }
  if (migrationPosts.length > 0) {
    const independent: HoldingPage[] = [];
    for (const expected of migrationPosts) {
      const fresh = await notionRequest<HoldingPage>("GET", `/pages/${expected.id}`); assertSameHoldingPage(fresh, expected); independent.push(fresh);
    }
    const bytes = Buffer.from(JSON.stringify({ source: args.source, sourceZipSha256: zipSha256, offset,
      pre: sourceInfo!.legacyMigration!.pre, rows: independent, unverifiedCanonicalValuesReplacedFromSavedSource: true, legacyValuesPreserved: true }) + "\n");
    sourceInfo!.legacyMigration!.post = await archiveMigration(args.source, migrationFile(args.source, offset, "POST", bytes), bytes);
  }
  if (!pricePhase) {
    const nextOffset = offset + selected.length, pending = nextOffset < parsed.holdings.length;
    if (!pending) {
      const queriedRows = await readHoldingPeriodRows(dbId, args.source);
      // DB queryが作成直後の行を未反映にする場合だけ、直接GETで全props照合済みの当window行をID単位で補う。
      const rowsById = new Map(queriedRows.map(row => [row.id.replaceAll("-", ""), row]));
      for (const row of windowRows) if (!rowsById.has(row.id.replaceAll("-", ""))) rowsById.set(row.id.replaceAll("-", ""), row);
      const finalRows = [...rowsById.values()];
      const final = verifyCompletedHoldingsSource(args.source, args.ownerName, parsed, zipSha256, finalRows);
      if (final.status === "held") throw new Error(`全原表の最終読戻しが未成立です。${final.reason}`);
      if (patchResolutionProof) sourceInfo!.patchResolution!.legacyPost = await finishHoldingPatchMigration(sourceInfo!, patchResolutionProof, parsed, finalRows, schema);
    }
    await recordRecoveryInfo(args.archivePageId, { ...sourceInfo!, sourceNextHoldingOffset: nextOffset },
      pending ? "再開待ち" : "明細原本照合済", pending ? `原本${nextOffset}/${parsed.holdings.length}明細の読戻し済み。次windowへ再開待ち` : "全明細の保存値・原典キー・旧値保全を読戻し済み",
      false, undefined, sourceBefore);
    if (pending) return { status: "held", parsed: parsed.holdings.length, reason: "原本明細のwindow読戻しは完了。残明細は次runへ再開待ち", usedRows: selected.length, pending: true };
  }
  else {
    const unavailable = pricePhase.info.unavailableRows! + unavailableInWindow;
    const nextHoldingOffset = pricePhase.info.nextHoldingOffset! + selected.length;
    const pending = nextHoldingOffset < parsed.holdings.length;
    await recordRecoveryInfo(args.archivePageId, { ...pricePhase.info, ...(pricePhase.snapshotId === undefined ? {} : { snapshotId: pricePhase.snapshotId }), nextHoldingOffset, unavailableRows: unavailable },
      pending ? "再開待ち" : unavailable > 0 ? "要確認" : "価格照合完了",
      pending ? `価格${nextHoldingOffset}/${parsed.holdings.length}明細の読戻し済み。次windowへ再開待ち` :
        unavailable > 0 ? `${unavailable}明細は指定保存原本で価格資格未成立。各行の欠測理由を参照` : "全明細の価格資格・他props保持を読戻し済み",
      true, pricePhase.info.nextHoldingOffset);
    return { ...result, unavailable, pending, windowUnavailableReasons: [...unavailableReasons].map(([reason, rows]) => ({ reason, rows })) };
  }
  return result;
}

function sourceProperties(parsed: ShareholdingsExtraction, holding: Shareholding, zipSha256: string): Record<string, HoldingProperty> {
  assert.ok(parsed.filename && parsed.contextRef);
  const missing = ["上場区分・株価・価格観測日・通貨は原本で未確認"];
  if (holding.shares === null) missing.push("当期株数は原表が横線で非開示");
  if (holding.bookValueYen === null) missing.push("当期帳簿価額は原表が横線で非開示");
  return { "出典ファイル": rt(parsed.filename), "出典Context": rt(parsed.contextRef),
    "出典原本SHA256": rt(zipSha256), "欠測理由": rt(missing.join("。")) };
}

/** 保存原本の手動復旧。先に物理添付の同一bytesを全文照合して同じwriterへ渡す。 */
export async function publishSavedShareholdings(args: PublishHoldingsArgs): Promise<PublishHoldingsResult> {
  await verifyArchivedAttachments(args.archivePageId,
    [{ filename: edinetArchiveFilename(args.source.docId, 1), bytes: args.zip }], "株式保有の保存原本");
  if (args.valuationSources) for (const source of [args.valuationSources.codeList, ...args.valuationSources.prices]) {
    await verifyArchivedAttachments(source.archivePageId, [{ filename: source.filename, bytes: source.bytes }], "保有明細の銘柄・価格原本");
  }
  return publishVerifiedShareholdings(args);
}

const VALUATION_COLUMNS = new Set(["株価", "保有時価", "通貨", "基準日", "区分", "確定銘柄コード", "銘柄照合根拠", "価格照合根拠", "価格照合済", "欠測理由"]);
function valuationProperties(holding: Shareholding, valuation: HoldingValuation, evidenceScope?: string): Record<string, HoldingProperty> {
  const identity = valuation.identity;
  const properties: Record<string, HoldingProperty> = { "確定銘柄コード": rt(identity === null ? "" : identity.code),
    "銘柄照合根拠": rt(identity === null ? "" : JSON.stringify(identity)), "価格照合根拠": rt(""),
    "価格照合済": { checkbox: false } };
  if (identity !== null) properties["区分"] = { select: { name: "上場（コードリスト基準日）" } };
  const missing: string[] = [];
  if (holding.shares === null) missing.push("当期株数は原表が横線で非開示");
  if (holding.bookValueYen === null) missing.push("当期帳簿価額は原表が横線で非開示");
  if (valuation.status === "qualified") {
    Object.assign(properties, { "株価": { number: valuation.price }, "保有時価": { number: valuation.value },
      "通貨": rt(valuation.currency), "基準日": { date: { start: valuation.date } },
      "価格照合根拠": rt(JSON.stringify(valuation.priceSource)), "価格照合済": { checkbox: true } });
    if (valuation.priceSource.evaluationDate !== undefined) missing.push(`参考評価時点${valuation.priceSource.evaluationDate}。株数時点${valuation.priceSource.sharesAsOf}。採用終値の市場日${valuation.priceSource.priceAsOf}（公式に確認した期末以前の最終市場営業日）`);
    missing.push("期末参考時価。現在の株価・保有量およびraw capture後の状態は未観測");
  } else {
    missing.push(valuation.reason);
    if (evidenceScope !== undefined) { assert.ok(evidenceScope.trim()); missing.push(evidenceScope); }
  }
  properties["欠測理由"] = rt(missing.join("。"));
  return properties;
}

type HoldingsArchiveMetadata = Record<string, unknown> & {
  sourceZIPBytes?: number;
  _fileManifest?: { version?: number; files: Array<{ originalFilename?: string; byteLength: number; sha256: string }> };
};

/** 原metadataの欠測は書き換えず、存在するissuer/期末とコード証拠を束縛する。 */
export function verifySavedHoldingsMetadata(metadata: Record<string, unknown>, source: ShareholdingsSource): { status: "verified"; missing: string[] } | { status: "held"; reason: string } {
  if (!("docID" in metadata)) return { status: "held", reason: "保存原本metadataにdocIDがなく同一文書の資格が未確認です（旧metadataは変更しません）" };
  assert.equal(metadata.docID, source.docId);
  const missing: string[] = [];
  for (const [field, expected] of Object.entries({ edinetCode: source.edinetCode, periodEnd: source.fiscalYearEnd })) {
    if (metadata[field] === undefined || metadata[field] === null) missing.push(field);
    else assert.equal(metadata[field], expected, "保存原本metadataの提出者/期末が不一致です");
  }
  let codeBound = false;
  if (metadata.stockCode !== undefined) { assert.equal(metadata.stockCode, source.stockCode); codeBound = true; }
  for (const field of ["secCode", "rawSecCode"] as const) {
    const code = metadata[field];
    if (code === undefined || code === null || code === "00000") continue;
    assert.equal(code, `${source.stockCode}0`, "保存原本metadataの非0証券コードが不一致です");
    codeBound = true;
  }
  if (!codeBound) return { status: "held", reason: "原本metadataの銘柄束縛が未確認です（未割当/NULLは公式提出者逆引きの追加根拠が必要）" };
  return { status: "verified", missing };
}

/** 保存type1限定のbackfill準備。新規原本取得・schema変更・行更新は0。 */
export async function readSavedHoldingsZip(source: ShareholdingsSource, budget?: { remainingBytes: number }, opts?: { observeIssuedShares: true }): Promise<
  { status: "ready"; archivePageId: string; bytes: Buffer; sha256: string; originalManifest: "known" | "unknown"; sourceCustody: "typed" | "legacy"; metadata: Record<string, unknown>; fetchedAt: string; metadataMissing: string[]; issuedSharesObservation?: IssuedShareObservation } |
  { status: "held"; reason: string; reasonCode?: "budget_exhausted" }
> {
  if (budget) assert.ok(Number.isSafeInteger(budget.remainingBytes) && budget.remainingBytes >= 0);
  const { docId } = source;
  assert.match(docId, /^S[0-9A-Z]+$/);
  if (source.edinetCode === null) return { status: "held", reason: "提出者EDINETコードが未確定です" };
  const dbId = await sourceDatabase();
  let page = await queryUniqueRow<HoldingPage>(dbId, { property: "Key", title: { equals: `${docId}:type1` } }, "type1原本が複数あり保全停止します");
  const sourceCustody = page === null ? "legacy" : "typed";
  if (page === null) page = await queryUniqueRow<HoldingPage>(dbId, { property: "Key", title: { equals: docId } }, "legacy原本が複数あり保全停止します");
  if (page === null) return { status: "held", reason: "現行type1/legacyの物理保管行がありません。公式の原本未提供とは未判定です（上流GETなし）" };
  assert.equal(page.archived, false); assert.equal(page.in_trash, false);
  assert.equal(page.parent.type, "database_id"); assert.equal(page.parent.database_id.replaceAll("-", ""), dbId.replaceAll("-", ""));
  const key = page.properties["Key"];
  assert.equal(key.type, "title"); assert.ok(Array.isArray(key.title));
  assert.equal(key.title.map(part => { assert.equal(part.type, "text"); assert.equal(part.plain_text, part.text?.content); return part.plain_text; }).join(""), sourceCustody === "typed" ? `${docId}:type1` : docId);
  if (page.properties["保有明細状態"]?.select?.name === "実行中（結果未確定）") return { status: "held", reason: "保有明細の前回結果が未確定です。再送せず読取照合してください" };
  const allFiles = await listPageFiles(page.id, "Files");
  const files = sourceCustody === "typed" ? allFiles : allFiles.filter(file => file.name === edinetArchiveFilename(docId, 1));
  if (files.length !== 1 || files[0].kind !== "file" || files[0].name !== edinetArchiveFilename(docId, 1)) return { status: "held", reason: `${sourceCustody}原本のtype1単一Notion-hosted物理添付を確認できません（CSVは代用しません）` };
  const parts = page.properties["Metadata"]?.rich_text;
  assert.ok(Array.isArray(parts));
  const metadata = edinetArchiveNativeMetadata(JSON.parse(parts.map(part => {
    assert.equal(part.type, "text"); assert.equal(part.plain_text, part.text?.content); return part.plain_text;
  }).join(""))) as HoldingsArchiveMetadata;
  let reservedBytes = 0;
  if (budget) {
    reservedBytes = HOLDINGS_ZIP_MAX_BYTES;
    if (metadata.sourceZIPBytes !== undefined) {
      assert.ok(Number.isSafeInteger(metadata.sourceZIPBytes) && metadata.sourceZIPBytes > 0 && metadata.sourceZIPBytes <= HOLDINGS_ZIP_MAX_BYTES);
      reservedBytes = metadata.sourceZIPBytes;
    }
    if (metadata._fileManifest !== undefined) {
      assert.ok(Array.isArray(metadata._fileManifest.files));
      const entries = metadata._fileManifest.files.filter((entry: { originalFilename?: unknown }) => entry.originalFilename === files[0].name);
      assert.equal(entries.length, 1); const expected = entries[0].byteLength;
      assert.ok(Number.isSafeInteger(expected) && expected > 0 && expected <= HOLDINGS_ZIP_MAX_BYTES);
      if (metadata.sourceZIPBytes !== undefined) assert.equal(expected, reservedBytes);
      reservedBytes = expected;
    }
    if (reservedBytes > budget.remainingBytes) return { status: "held", reasonCode: "budget_exhausted", reason: "issuer保存原本の全文読取予算が不足しています（未知サイズは20MiBを予約）" };
    budget.remainingBytes -= reservedBytes;
  }
  const bytes = Buffer.from(await downloadArchivedFile(files[0], "保有明細type1原本", { maxBytes: budget ? reservedBytes : HOLDINGS_ZIP_MAX_BYTES }));
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (metadata.sourceZIPSHA !== undefined) assert.equal(metadata.sourceZIPSHA, digest);
  if (metadata.sourceZIPBytes !== undefined) assert.equal(metadata.sourceZIPBytes, bytes.length);
  const metadataProof = verifySavedHoldingsMetadata(metadata, source);
  if (metadataProof.status === "held") return metadataProof;
  if (sourceCustody === "typed") assert.equal(metadata.edinetDocType, 1);
  const fetchedAt = page.properties["Fetched At"]?.date?.start;
  assert.ok(typeof fetchedAt === "string" && Number.isFinite(Date.parse(fetchedAt)), "保存原本の取得時計が未確認です");
  if (metadata._fileManifest !== undefined) {
    assert.ok(Array.isArray(metadata._fileManifest.files));
    const manifests = metadata._fileManifest.files.filter((file: { originalFilename?: unknown }) => file.originalFilename === files[0].name);
    assert.equal(manifests.length, 1);
    if (sourceCustody === "typed") assert.equal(metadata._fileManifest.files.length, 1);
    const manifest = manifests[0];
    assert.equal(manifest.originalFilename, files[0].name);
    assert.equal(manifest.byteLength, bytes.length); assert.equal(manifest.sha256, digest);
  }
  let issuedSharesObservation: IssuedShareObservation | undefined;
  const identity = opts === undefined ? verifySavedHoldingsSource(bytes, source) : verifySavedHoldingsSource(bytes, source, {
    onVerifiedEntries: entries => { issuedSharesObservation = observeIssuedShares(bytes, source,
      typeof metadata.submitDateTime === "string" ? { rawSubmitDateTime: metadata.submitDateTime, provenance: "saved-archive-metadata" } : null, entries); },
  });
  if (identity.status === "held") return identity;
  if (budget) { assert.ok(bytes.length <= reservedBytes); budget.remainingBytes += reservedBytes - bytes.length; }
  return { status: "ready", archivePageId: page.id, bytes, sha256: digest,
    originalManifest: metadata._fileManifest === undefined ? "unknown" : "known", sourceCustody, metadata, fetchedAt, metadataMissing: metadataProof.missing,
    ...(issuedSharesObservation === undefined ? {} : { issuedSharesObservation }) };
}

const RECOVERY = {
  "保有明細状態": { select: { options: ["再開待ち", "要確認", "実行中（結果未確定）", "明細原本照合済", "原本明示不該当"].map(name => ({ name })) } },
  "保有明細理由": { rich_text: {} },
  "保有明細再開情報": { rich_text: {} },
  "保有価格状態": { select: { options: ["再開待ち", "要確認", "実行中（結果未確定）", "価格照合完了"].map(name => ({ name })) } },
  "保有価格理由": { rich_text: {} },
  "保有価格再開情報": { rich_text: {} },
} as const;
let recoveryDb: Promise<string> | undefined;
let sourceDb: Promise<string> | undefined;
function sourceDatabase(): Promise<string> {
  if (!sourceDb) sourceDb = findUniqueBackupChildByTitle({ parentPageId: notionEnv.NOTION_ARCHIVE_PAGE_ID(),
    title: "一次データ｜yuho-quant", kind: "database" }).then(dbId => { assert.ok(dbId); return dbId; });
  return sourceDb;
}

/** 新規DBは作らず、既存yuho一次データDBのtype1行にだけ再開情報を残す。 */
async function recoveryDatabase(): Promise<string> {
  if (recoveryDb) return recoveryDb;
  recoveryDb = (async () => {
    const dbId = await sourceDatabase();
    const schema = await notionRequest<HoldingsSchema>("GET", `/databases/${dbId}`);
    const properties: Record<string, unknown> = {};
    for (const [name, definition] of Object.entries(RECOVERY)) {
      if (schema.properties[name]) assert.equal(schema.properties[name].type, Object.keys(definition)[0]);
      else properties[name] = definition;
    }
    const sourceStatus = schema.properties["保有明細状態"];
    if (sourceStatus) {
      assert.ok(Array.isArray(sourceStatus.select?.options), "保有明細状態の選択肢を確認できません");
      if (!sourceStatus.select.options.some(option => option.name === "原本明示不該当")) {
        properties["保有明細状態"] = { select: { options: [...sourceStatus.select.options, { name: "原本明示不該当" }] } };
      }
    }
    if (Object.keys(properties).length > 0) {
      await notionRequest("PATCH", `/databases/${dbId}`, { properties }, { singleAttempt: true });
      const actual = await notionRequest<HoldingsSchema>("GET", `/databases/${dbId}`);
      for (const [name, definition] of Object.entries(RECOVERY)) assert.equal(actual.properties[name].type, Object.keys(definition)[0]);
      const options = actual.properties["保有明細状態"].select?.options;
      assert.ok(Array.isArray(options)); assert.ok(options.some(option => option.name === "原本明示不該当"));
      for (const old of sourceStatus?.select?.options ?? []) {
        const current: { id: string; name: string; color: string } | undefined = options.find(option => option.id === old.id);
        assert.ok(current); for (const field of ["id", "name", "color"] as const) assert.equal(current[field], old[field], "既存保有明細状態の選択肢を変更しません");
      }
    }
    return dbId;
  })();
  return recoveryDb;
}

/** v1通常sourceの追加IOは0。明示置換だけv2にして旧publisherの再開を拒否する。 */
function assertSourceQueueVersion(info: RecoveryInfo): void {
  if (info.sourceQueueVersion === 1) { assert.equal(info.patchResolution, undefined, "v1 sourceへ置換証拠を混入しません"); return; }
  assert.equal(info.sourceQueueVersion, 2, "未対応source queue versionです");
  const resolution = info.patchResolution; assert(resolution, "v2 sourceには明示置換の物理証拠が必要です");
  assert.equal(resolution.version, 1); assert.match(resolution.oldId.replaceAll("-", ""), /^[a-f0-9]{32}$/i); assert.match(resolution.newId.replaceAll("-", ""), /^[a-f0-9]{32}$/i);
  assert.notEqual(resolution.oldId.replaceAll("-", ""), resolution.newId.replaceAll("-", ""));
  for (const [phase, file] of [["PRE", resolution.pre], ["POST", resolution.post], ...(resolution.legacyPost === undefined ? [] : [["LEGACY-POST", resolution.legacyPost]])] as Array<[string, MigrationFile]>) {
    assert.match(file.sha256, /^[a-f0-9]{64}$/); assert(Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= 20 * 1024 * 1024);
    assert.equal(file.key, `holdings-patch/${info.source.docId}/${resolution.oldId}/${phase}/${file.sha256}`);
    assert.equal(file.filename, `holdings-patch-${phase}.json`); assert(typeof file.pageId === "string"); assert.match(file.pageId.replaceAll("-", ""), /^[a-f0-9]{32}$/i);
  }
}

interface RecoveryInfo {
  source: ShareholdingsSource; ownerName: string; zipBytes: number; zipSha256: string; parsed: number;
  factsSha256?: string;
  issuedSharesObservation?: IssuedShareObservation;
  notApplicable?: ShareholdingsNotApplicable;
  sourceQueueVersion?: 1 | 2; sourceNextHoldingOffset?: number;
  /** 未確定時もPREのexact key/SHAを保持し、同じ旧行PATCHを自動再送しない。 */
  legacyMigration?: { offset: number; rowIds: string[]; pre: MigrationFile; post?: MigrationFile };
  /** 元unknown journalは不変。物理置換proofと原legacy PREを通常完了まで引き継ぐ。 */
  patchResolution?: HoldingPatchResolution;
  priceQueueVersion?: 1; nextHoldingOffset?: number; unavailableRows?: number; snapshotId?: string;
  reportedSourceHoldObservedAt?: string;
  previousPricePass?: { snapshotId: string; nextHoldingOffset: number; unavailableRows: number; pre: MigrationFile };
}

/** 外部queueのoptional presenceだけで旧価格保持分岐へ入らない。初回targetはPRE keyに固定。 */
function assertPreviousPricePass(info: RecoveryInfo): void {
  const prior = info.previousPricePass; if (prior === undefined) return;
  assert.deepEqual(Object.keys(prior).sort(), ["nextHoldingOffset", "pre", "snapshotId", "unavailableRows"]);
  assert.match(prior.snapshotId, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/);
  assert(typeof info.snapshotId === "string"); assert.match(info.snapshotId, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/); assert.notEqual(info.snapshotId, prior.snapshotId);
  assert.equal(prior.nextHoldingOffset, info.parsed); assert(Number.isSafeInteger(prior.unavailableRows) && prior.unavailableRows > 0 && prior.unavailableRows <= info.parsed);
  const file = prior.pre; assert(file);
  assert.deepEqual(Object.keys(file).sort(), ["bytes", "filename", "key", "pageId", "sha256"]);
  assert(typeof file.pageId === "string"); assert.match(file.pageId.replaceAll("-", ""), /^[a-f0-9]{32}$/);
  assert.match(file.sha256, /^[a-f0-9]{64}$/); assert(Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= 20 * 1024 * 1024);
  assert.equal(file.filename, "holdings-price-requalification-PRE.json");
  const parts = file.key.split("/"); assert.equal(parts.length, 6); assert.match(parts[3], /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/);
  assert.notEqual(parts[3], prior.snapshotId);
  assert.equal(file.key, `holdings-price-requalification/${info.source.docId}/${prior.snapshotId}/${parts[3]}/PRE/${file.sha256}`);
}

async function recordRecoveryMarker(args: PublishHoldingsArgs, status: string, reason: string, parsed: number, factsSha256?: string, issuedSharesObservation?: IssuedShareObservation,
  notApplicable?: ShareholdingsNotApplicable): Promise<void> {
  const info: RecoveryInfo = { source: args.source, ownerName: args.ownerName, zipBytes: args.zip.length,
    zipSha256: createHash("sha256").update(args.zip).digest("hex"), parsed };
  if (factsSha256 !== undefined) info.factsSha256 = factsSha256;
  if (issuedSharesObservation !== undefined) info.issuedSharesObservation = issuedSharesObservation;
  if (notApplicable !== undefined) info.notApplicable = notApplicable;
  await recordRecoveryInfo(args.archivePageId, info, status, reason, false);
}

function richValue(property: HoldingProperty): string {
  assert.equal(property.type, "rich_text"); assert.ok(Array.isArray(property.rich_text));
  return property.rich_text.map(part => { assert.equal(part.type, "text"); assert.equal(part.plain_text, part.text?.content); return part.plain_text; }).join("");
}

/** Notion再署名だけを除く。原本全bytes/SHA照合と物理PREは別途保持する。 */
function stableProperty(property: HoldingProperty): unknown {
  if (property?.type !== "files") return property;
  const normalized = normalizeFilePropForCompare(property);
  assert.ok(normalized.ok, "Notion Filesの安定同一性を比較できません");
  return normalized.norm;
}
function stableProperties(properties: Record<string, HoldingProperty>): unknown {
  return Object.fromEntries(Object.entries(properties).map(([name, value]) => [name, stableProperty(value)]));
}

function qualifyRecoveryPage(page: HoldingPage, archivePageId: string, dbId: string, source: ShareholdingsSource): void {
  assert.equal(page.object, "page"); assert.equal(page.id.replaceAll("-", ""), archivePageId.replaceAll("-", ""), "保有再開markerのGETが別行です");
  assert.equal(page.parent.type, "database_id"); assert.equal(page.parent.database_id.replaceAll("-", ""), dbId.replaceAll("-", ""));
  assert.equal(page.archived, false); assert.equal(page.in_trash, false);
  const key = page.properties["Key"];
  assert.equal(key.type, "title"); assert.ok(Array.isArray(key.title));
  assert.equal(key.title.map(part => { assert.equal(part.type, "text"); assert.equal(part.plain_text, part.text?.content); return part.plain_text; }).join(""), `${source.docId}:type1`);
}

/** 再開markerを1回送り、同じ行の読戻しで指定propsの一致まで確かめる。大きさは送る前に見る。 */
async function sendRecoveryProperties(archivePageId: string, dbId: string, properties: Record<string, HoldingProperty>,
  options: typeof DAILY_ONCE | { singleAttempt: true }): Promise<HoldingPage> {
  // The old recovery tail is preserved, so check the whole marker rather than assuming diagnostic headroom.
  for (const property of Object.values(properties)) if (property.rich_text !== undefined) {
    assert.ok(property.rich_text.length <= 100, "保有再開情報のrich_textが100要素を超えます。値を削らず送信を停止します");
  }
  assert.ok(Buffer.byteLength(JSON.stringify({ properties })) <= 400_000,
    "保有再開markerが400000 bytesの送信予算を超えます。値を削らず送信を停止します");
  const ack = await notionRequest<{ object: string; id: string }>("PATCH", `/pages/${archivePageId}`, { properties }, options);
  assert.equal(ack.object, "page"); assert.equal(ack.id.replaceAll("-", ""), archivePageId.replaceAll("-", ""), "保有再開markerのPATCH ACKが別行です");
  const actual = await notionRequest<HoldingPage>("GET", `/pages/${archivePageId}`);
  assert.equal(actual.object, "page"); assert.equal(actual.id.replaceAll("-", ""), archivePageId.replaceAll("-", ""), "保有再開markerのreadbackが別行です");
  assert.equal(actual.parent.type, "database_id");
  assert.equal(actual.parent.database_id.replaceAll("-", ""), dbId.replaceAll("-", ""));
  assert.equal(actual.archived, false);
  assert.equal(actual.in_trash, false);
  assertProperties(actual.properties, properties);
  return actual;
}

async function recordRecoveryInfo(archivePageId: string, info: RecoveryInfo, status: string, reason: string, price: boolean, previousOffset?: number, sourceExpected?: HoldingPage, pricePreflight = false, priceRestartFrom?: HoldingPage,
  rebindFrom?: { zipSha256: string; zipBytes: number }): Promise<HoldingPage> {
  if (pricePreflight) assert.ok(price && (status === "再開待ち" || status === "要確認") && previousOffset === undefined);
  // 明示rebindは結果未確定sourceの再開待ち戻しだけ。cursor・queue版数は動かさない。
  if (rebindFrom !== undefined) assert.ok(!price && sourceExpected !== undefined && status === "再開待ち" && previousOffset === undefined && !pricePreflight && priceRestartFrom === undefined);
  const dbId = await recoveryDatabase();
  const before = await notionRequest<HoldingPage>("GET", `/pages/${archivePageId}`);
  qualifyRecoveryPage(before, archivePageId, dbId, info.source);
  const phase = price ? "保有価格" : "保有明細";
  if ((!price && (status === "実行中（結果未確定）" || sourceExpected === undefined) || price && status === "実行中（結果未確定）") && before.properties[`${phase}状態`]?.select?.name === "実行中（結果未確定）") {
    throw new Error("保有明細の前回結果が未確定です。状態を上書きせず読取照合してください");
  }
  if (!price && sourceExpected === undefined && before.properties["保有明細再開情報"]?.type === "rich_text" && richValue(before.properties["保有明細再開情報"])) {
    const saved = JSON.parse(richValue(before.properties["保有明細再開情報"])) as RecoveryInfo;
    assert.notEqual(before.properties["保有明細状態"]?.select?.name, "明細原本照合済", "確定sourceを解析保留で戻しません");
    for (const name of ["source", "ownerName", "zipBytes", "zipSha256"] as const) assert.deepEqual(saved[name], info[name]);
    if (info.notApplicable !== undefined) {
      assert.equal(saved.parsed, 0, "旧非0明細を明示不該当へ付け替えません");
      assert.equal(saved.sourceQueueVersion, undefined, "旧source cursorを明示不該当へ付け替えません");
      assert.equal(saved.factsSha256, undefined, "旧factsを明示不該当へ付け替えません");
      if (saved.notApplicable !== undefined) assert.deepEqual(saved.notApplicable, info.notApplicable);
    }
    // cursor/factsと未知の旧項目を消さず、同ZIPの今回診断だけ追記する。
    info = { ...saved, ...(info.issuedSharesObservation === undefined ? {} : { issuedSharesObservation: info.issuedSharesObservation }),
      ...(info.notApplicable === undefined ? {} : { notApplicable: info.notApplicable }) };
  }
  if (sourceExpected) {
    assert.equal(price, false);
    assert.deepEqual(stableProperties(before.properties), stableProperties(sourceExpected.properties), "source windowの全propsが開始時から変更されています");
    assert.deepEqual(before.created_time, sourceExpected.created_time, "source windowの作成時計が変更されています");
    assert.deepEqual(before.last_edited_time, sourceExpected.last_edited_time, "source windowの編集時計が変更されています");
    assertSourceQueueVersion(info);
    assert.ok(Number.isSafeInteger(info.sourceNextHoldingOffset) && info.sourceNextHoldingOffset! >= 0 && info.sourceNextHoldingOffset! <= info.parsed);
    if (status === "明細原本照合済") assert.equal(info.sourceNextHoldingOffset, info.parsed);
    if (sourceExpected.properties["保有明細状態"]?.select?.name === "実行中（結果未確定）") {
      const prior = JSON.parse(richValue(sourceExpected.properties["保有明細再開情報"])) as RecoveryInfo;
      for (const name of ["source", "ownerName", "parsed", "factsSha256"] as const) assert.deepEqual(prior[name], info[name]);
      if (rebindFrom === undefined) {
        assert.deepEqual(prior.zipBytes, info.zipBytes); assert.deepEqual(prior.zipSha256, info.zipSha256);
      } else {
        // 別取得SHA束縛の明示rebindだけ prior の生SHA/長さと新infoの差を許す。
        // 等価性 (保管原本の再解析facts・書込済み行の読戻し) の証明は呼出側の責務。
        assert.equal(prior.zipSha256, rebindFrom.zipSha256); assert.equal(prior.zipBytes, rebindFrom.zipBytes);
        assert.match(info.zipSha256, /^[a-f0-9]{64}$/); assert.ok(Number.isSafeInteger(info.zipBytes) && info.zipBytes > 0);
        assert.equal(info.sourceQueueVersion, prior.sourceQueueVersion);
        assert.equal(info.sourceNextHoldingOffset, prior.sourceNextHoldingOffset);
        assert.equal(prior.patchResolution, undefined); assert.equal(info.patchResolution, undefined);
      }
      if (prior.sourceQueueVersion !== info.sourceQueueVersion) {
        assert.equal(prior.sourceQueueVersion, 1); assert.equal(info.sourceQueueVersion, 2); assert.equal(prior.patchResolution, undefined);
        assert.equal(status, "再開待ち"); assert.equal(prior.sourceNextHoldingOffset, 0); assert.equal(info.sourceNextHoldingOffset, 0);
        // 新versionは旧v1 publisherが拒否する。物理POSTを再検証した明示置換だけがこの遷移を許す。
        await readHoldingPatchResolution(info);
      }
      assert.ok(info.sourceNextHoldingOffset! >= prior.sourceNextHoldingOffset!);
    }
  }
  if (price) {
    assert.equal(before.properties["保有明細状態"]?.select?.name, "明細原本照合済", "原本未確定の価格phaseは開始しません");
    if (priceRestartFrom) {
      assertSameHoldingPage(before, priceRestartFrom);
      assert.equal(before.properties["保有価格状態"]?.select?.name, "要確認");
      assert.equal(status, "実行中（結果未確定）"); assert.equal(pricePreflight, false);
    } else assert.equal(before.properties["保有価格状態"]?.select?.name, pricePreflight || status === "実行中（結果未確定）" ? "再開待ち" : "実行中（結果未確定）");
    const saved = JSON.parse(richValue(before.properties["保有価格再開情報"])) as RecoveryInfo;
    for (const name of ["source", "ownerName", "zipBytes", "zipSha256", "parsed", "factsSha256"] as const) assert.deepEqual(saved[name], info[name], "価格queueの原本束縛が変更されています");
    assert.equal(saved.priceQueueVersion, 1); assert.equal(info.priceQueueVersion, 1);
    if (priceRestartFrom) {
      assert.equal(saved.nextHoldingOffset, saved.parsed); assert(saved.unavailableRows! > 0);
      assert(typeof saved.snapshotId === "string" && saved.snapshotId.length > 0);
      assert(typeof info.snapshotId === "string" && info.snapshotId.length > 0 && saved.snapshotId !== info.snapshotId);
      assert.equal(info.nextHoldingOffset, 0); assert.equal(info.unavailableRows, 0);
      assert.deepEqual(info.previousPricePass, { snapshotId: saved.snapshotId, nextHoldingOffset: saved.nextHoldingOffset,
        unavailableRows: saved.unavailableRows, pre: info.previousPricePass?.pre });
      const pre = info.previousPricePass?.pre; assert(pre && !pre.pageId);
      assert.match(pre.sha256, /^[a-f0-9]{64}$/); assert(Number.isSafeInteger(pre.bytes) && pre.bytes > 0 && pre.bytes <= 20 * 1024 * 1024);
      assert.equal(pre.filename, "holdings-price-requalification-PRE.json");
      assert.equal(pre.key, `holdings-price-requalification/${info.source.docId}/${saved.snapshotId}/${info.snapshotId}/PRE/${pre.sha256}`);
    } else {
      assert.equal(saved.nextHoldingOffset, previousOffset === undefined ? info.nextHoldingOffset : previousOffset, "価格queue cursorが変化しています");
      assert.ok(info.nextHoldingOffset! >= saved.nextHoldingOffset! && info.nextHoldingOffset! <= info.parsed);
      assert.ok(info.unavailableRows! >= saved.unavailableRows! && info.unavailableRows! <= info.nextHoldingOffset!);
    }
    if (pricePreflight) assert.equal(info.unavailableRows, saved.unavailableRows, "価格preflight HOLDは既知cursor/欠測数を変えません");
  }
  const properties: Record<string, HoldingProperty> = { [`${phase}状態`]: { select: { name: status } },
    [`${phase}理由`]: rt(reason), [`${phase}再開情報`]: rt(JSON.stringify(info)) };
  if (!price && status === "明細原本照合済") {
    assert.ok(typeof info.factsSha256 === "string"); assert.match(info.factsSha256, /^[a-f0-9]{64}$/);
    const previous = before.properties["保有価格再開情報"];
    if (previous?.type === "rich_text" && richValue(previous)) {
      const saved = JSON.parse(richValue(previous)) as RecoveryInfo;
      for (const name of ["source", "ownerName", "zipBytes", "zipSha256", "parsed", "factsSha256"] as const) assert.deepEqual(saved[name], info[name], "既存価格queueの原本束縛が変更されています");
    } else {
      assert.notEqual(before.properties["保有価格状態"]?.select?.name, "実行中（結果未確定）", "価格unknownの再開情報が欠けています");
      Object.assign(properties, { "保有価格状態": { select: { name: "再開待ち" } },
      "保有価格理由": rt("原本明細は完了。保存価格の資格確認は未実施"), "保有価格再開情報": rt(JSON.stringify({ source: info.source, ownerName: info.ownerName, zipBytes: info.zipBytes, zipSha256: info.zipSha256,
        parsed: info.parsed, factsSha256: info.factsSha256, priceQueueVersion: 1, nextHoldingOffset: 0, unavailableRows: 0 })) });
    }
  }
  const actual = await sendRecoveryProperties(archivePageId, dbId, properties, info.patchResolution === undefined ? DAILY_ONCE : { singleAttempt: true });
  if (info.notApplicable !== undefined) {
    // Typed absence changes only the source diagnostic. Keep every other property, including prices and original files.
    assert.equal(actual.created_time, before.created_time);
    assert.deepEqual(Object.keys(actual.properties).sort(), [...new Set([...Object.keys(before.properties), ...Object.keys(properties)])].sort());
    for (const [name, value] of Object.entries(before.properties)) if (!Object.hasOwn(properties, name)) {
      assert.deepEqual(stableProperty(actual.properties[name]), stableProperty(value), "明示不該当で他の原本propsを変更しません");
    }
  }
  if (price) for (const name of ["保有明細状態", "保有明細理由", "保有明細再開情報"]) assert.deepEqual(actual.properties[name], before.properties[name], "価格phaseで原本完了を変更しません");
  if (!price && !Object.hasOwn(properties, "保有価格状態")) for (const name of ["保有価格状態", "保有価格理由", "保有価格再開情報"]) assert.deepEqual(actual.properties[name], before.properties[name], "既存価格queueを変更しません");
  return actual;
}

/** 新世代がある完了HOLDだけ。全原表PREを保管し、同一snapshotのHOLDは繰り返さない。 */
async function reopenHeldPricePasses(args: { sourceDb: ReportedSourceDb; dbId: string; snapshotId: string; budget: HoldingPriceBudget; shouldStop: () => boolean }) {
  const result = { pages: [] as HoldingPage[], metadataCandidates: 0, readOnlyHeld: 0 };
  let cursor: string | undefined;
  // ponytail: 最大300候補/5再資格。300件超の不適格先頭群には別途cursor運用が必要。
  for (let pageIndex = 0; pageIndex < 3 && result.pages.length < 5 && !args.shouldStop(); pageIndex++) {
    const listed = await notionRequest<{ results: HoldingPage[]; has_more: boolean; next_cursor: string | null }>("POST", `/databases/${args.dbId}/query`, {
      filter: { and: [{ property: "保有価格状態", select: { equals: "要確認" } },
        { property: "保有明細状態", select: { equals: "明細原本照合済" } },
        { property: "保有価格再開情報", rich_text: { contains: '"snapshotId":' } },
        { property: "保有価格再開情報", rich_text: { does_not_contain: JSON.stringify("snapshotId") + ":" + JSON.stringify(args.snapshotId) } }] },
      sorts: [{ timestamp: "last_edited_time", direction: "ascending" }], page_size: 100, ...(cursor === undefined ? {} : { start_cursor: cursor }) }, DAILY_ONCE);
    assert(Array.isArray(listed.results) && listed.results.length <= 100); assert.equal(typeof listed.has_more, "boolean");
    if (listed.has_more) assert(typeof listed.next_cursor === "string" && listed.next_cursor.length > 0 && listed.next_cursor !== cursor);
    else assert.equal(listed.next_cursor, null);
    for (const page of listed.results) {
      if (result.pages.length === 5 || args.shouldStop()) break;
      result.metadataCandidates++;
      const info = JSON.parse(richValue(page.properties["保有価格再開情報"])) as RecoveryInfo;
      if (page.properties["保有明細状態"]?.select?.name !== "明細原本照合済" || info.snapshotId === undefined || info.snapshotId === args.snapshotId ||
        info.nextHoldingOffset !== info.parsed || !(info.unavailableRows! > 0)) continue;
      qualifyRecoveryPage(page, page.id, args.dbId, info.source); assert.equal(page.properties["保有価格状態"]?.select?.name, "要確認");
      for (const clock of [page.created_time, page.last_edited_time]) assert(typeof clock === "string" && Number.isFinite(Date.parse(clock)), "再資格sourceのnative時計が欠けています");
      assert.equal(info.priceQueueVersion, 1); assert(typeof info.factsSha256 === "string");
      assert(Number.isSafeInteger(info.parsed) && info.parsed > 0 && info.parsed <= 1000);
      assert(Number.isSafeInteger(info.unavailableRows) && info.unavailableRows! <= info.parsed);
      assert.match(info.snapshotId, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/); assert.match(args.snapshotId, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/);
      assertPreviousPricePass(info);
      try { await assertReportedDocumentUsable(args.sourceDb, info.source.docId); }
      catch (error) { if (error instanceof ReportedDocumentHoldError) { result.readOnlyHeld++; continue; } throw error; }
      if (args.shouldStop()) break;
      const saved = await readSavedHoldingsZip(info.source, args.budget);
      if (saved.status === "held") { if (saved.reasonCode === "budget_exhausted") return result; result.readOnlyHeld++; continue; }
      assert.equal(saved.archivePageId.replaceAll("-", ""), page.id.replaceAll("-", "")); assert.equal(saved.sha256, info.zipSha256); assert.equal(saved.bytes.length, info.zipBytes);
      const parsed = parseShareholdingsData(saved.bytes, info.source);
      assert.equal(parsed.status, "ok"); assert.equal(parsed.holderScope, "filer_only"); assert.equal(parsed.holdings.length, info.parsed);
      assert.equal(holdingsFactsSha256(parsed.holdings), info.factsSha256);
      const rows = await readHoldingPeriodRows(notionEnv.NOTION_STOCK_HOLDINGS_DB_ID(), info.source);
      assert.equal(verifyCompletedHoldingsSource(info.source, info.ownerName, parsed, info.zipSha256, rows).status, "verified");
      if (args.shouldStop()) break;
      const bytes = Buffer.from(JSON.stringify({ source: info.source, previousInfo: info, sourcePage: page, rows, targetSnapshotId: args.snapshotId }));
      assert(bytes.length <= 20 * 1024 * 1024, "保有価格再資格PREが20MiBを超えています");
      const digest = holdingHash(bytes), file: MigrationFile = { key: `holdings-price-requalification/${info.source.docId}/${info.snapshotId}/${args.snapshotId}/PRE/${digest}`,
        filename: "holdings-price-requalification-PRE.json", sha256: digest, bytes: bytes.length };
      const next = { ...info, snapshotId: args.snapshotId, nextHoldingOffset: 0, unavailableRows: 0,
        previousPricePass: { snapshotId: info.snapshotId, nextHoldingOffset: info.nextHoldingOffset!, unavailableRows: info.unavailableRows!, pre: file } };
      // PRE upload unknownもdurable価格latchに残す。別run/別outから再送しない。
      await recordRecoveryInfo(page.id, next, "実行中（結果未確定）", "新しい保存価格で再資格する全原表PREの保管未完了", true, undefined, undefined, false, page);
      const archived = await recordPrimaryData({ service: "yuho-quant", key: file.key, source: "新しい保存価格で保有明細を再資格する原表PRE", metadata: { source: info.source, previousSnapshotId: info.snapshotId, targetSnapshotId: args.snapshotId, sha256: digest },
        files: [{ filename: file.filename, contentType: "application/json", bytes }] });
      assert.equal(archived.fileTooLarge, false); assert(archived.manifestMatch === "written" || archived.manifestMatch === "same");
      await verifyArchivedAttachments(archived.pageId, [{ filename: file.filename, bytes }], "保有価格再資格PRE");
      next.previousPricePass.pre = { ...file, pageId: archived.pageId };
      result.pages.push(await recordRecoveryInfo(page.id, next, "再開待ち", "新しい保存価格の全原表PREを保管済み。確定済み価格を保持し未資格行だけ再開", true, 0));
    }
    if (!listed.has_more) break; cursor = listed.next_cursor!;
  }
  return result;
}

export interface HoldingPriceResumeResult {
  usedRows: number; resumed: number;
  /** 互換counter: 初回の要確認sampleと今回windowのHOLD。DB全体の未解決件数ではない。 */
  held: number;
  /** 選択済みqueue/windowの残り。falseでも全保有価格の資格成立を示さない。 */
  pending: boolean;
  review: {
    scope: "initial-attention-sample-and-selected-window";
    attentionHasMore: boolean;
    attentionSample: Array<{ archivePageId: string; source: ShareholdingsSource; recordedSnapshotId?: string; reason: string }>;
    queueSize: number; queueHasMore: boolean; queuedSourcePageIds: string[];
    requalification?: { metadataCandidates: number; readOnlyHeld: number; requalifiedSources: number };
    sources: Array<{ archivePageId: string; source: ShareholdingsSource } & (
      { status: "held"; reason: string; pending: boolean } |
      { status: "published"; snapshotId: string; unavailableRows: number; pending: boolean; windowUnavailableReasons: Array<{ reason: string; rows: number }> })>;
  };
}

/** 原本完了とは独立。保存ZIP・限定snapshotだけで価格列を追記し、未知は再送しない。 */
export async function resumePendingShareholdingsPrices(args: {
  sourceDb: ReportedSourceDb;
  maxRows: number; shouldStop: () => boolean; loadSources: HoldingPriceSourceLoader;
  budget: HoldingPriceBudget;
}): Promise<HoldingPriceResumeResult> {
  assert.ok(Number.isSafeInteger(args.maxRows) && args.maxRows >= 0 && args.maxRows <= 100);
  assert.ok(Number.isSafeInteger(args.budget.remainingChunks) && args.budget.remainingChunks >= 0 && args.budget.remainingChunks <= 116);
  assert.ok(Number.isSafeInteger(args.budget.remainingBytes) && args.budget.remainingBytes >= 0 && args.budget.remainingBytes <= 256 * 1024 * 1024);
  const dbId = await recoveryDatabase();
  const query = async (status: string, size: number) => {
    const listed = await notionRequest<{ results: HoldingPage[]; has_more: boolean; next_cursor: string | null }>(
      "POST", `/databases/${dbId}/query`, { filter: { property: "保有価格状態", select: { equals: status } },
        sorts: [{ timestamp: status === "再開待ち" ? "last_edited_time" : "created_time", direction: "ascending" }], page_size: size });
    assert(listed.results.length <= size, "保有価格queue応答が要求page_sizeを超えています");
    return listed;
  };
  const unknown = await query("実行中（結果未確定）", 1);
  assert.equal(unknown.results.length, 0, "保有価格に結果未確定があります。原本完了は保持し、自動再送せず読取照合してください");
  const queue = await query("再開待ち", 6), attention = await query("要確認", 1);
  // Older injected loaders remain first-pass only; the normal Node factory owns this read-only capability.
  const snapshotReader = (args.loadSources as HoldingPriceSourceLoader & { currentSnapshotId?: () => Promise<string | null> }).currentSnapshotId;
  let requalification: HoldingPriceResumeResult["review"]["requalification"];
  if (queue.results.length === 0 && attention.results.length > 0 && args.maxRows > 0 && !args.shouldStop() && snapshotReader) {
    const snapshotId = await snapshotReader();
    if (snapshotId !== null) {
      const reopened = await reopenHeldPricePasses({ sourceDb: args.sourceDb, dbId, snapshotId, budget: args.budget, shouldStop: args.shouldStop });
      queue.results = reopened.pages;
      requalification = { metadataCandidates: reopened.metadataCandidates, readOnlyHeld: reopened.readOnlyHeld, requalifiedSources: reopened.pages.length };
      if (queue.results.length === 5) queue.has_more = true; // Conservative boundary; do not call other old HOLDs complete.
    }
  }
  const result: HoldingPriceResumeResult = { usedRows: 0, resumed: 0, held: attention.results.filter(page => !queue.results.some(next => next.id === page.id)).length,
    pending: queue.has_more || queue.results.length > 5,
    review: { scope: "initial-attention-sample-and-selected-window", attentionHasMore: attention.has_more,
      attentionSample: attention.results.map(page => { const info = JSON.parse(richValue(page.properties["保有価格再開情報"])) as RecoveryInfo;
        return { archivePageId: page.id, source: info.source, ...(info.snapshotId === undefined ? {} : { recordedSnapshotId: info.snapshotId }), reason: richValue(page.properties["保有価格理由"]) }; }),
      queueSize: queue.results.length, queueHasMore: queue.has_more, queuedSourcePageIds: queue.results.map(page => page.id),
      ...(requalification === undefined ? {} : { requalification }), sources: [] } };
  for (const page of queue.results.slice(0, 5)) {
    if (args.shouldStop() || result.usedRows === args.maxRows) { result.pending = true; break; }
    assert.equal(page.archived, false); assert.equal(page.in_trash, false);
    assert.equal(page.parent.type, "database_id"); assert.equal(page.parent.database_id.replaceAll("-", ""), dbId.replaceAll("-", ""));
    assert.equal(page.properties["保有明細状態"]?.select?.name, "明細原本照合済");
    assert.equal(page.properties["保有価格状態"]?.select?.name, "再開待ち");
    const info = JSON.parse(richValue(page.properties["保有価格再開情報"])) as RecoveryInfo;
    assert.match(info.source.docId, /^S[0-9A-Z]{7}$/); assert.match(info.source.stockCode, /^[0-9]{3}[0-9A-Z]$/);
    assert.ok(typeof info.source.edinetCode === "string"); assert.match(info.source.edinetCode, /^E[0-9]{5}$/);
    assert.equal(new Date(`${info.source.fiscalYearEnd}T00:00:00Z`).toISOString().slice(0, 10), info.source.fiscalYearEnd);
    assert.ok(typeof info.ownerName === "string" && info.ownerName.trim());
    assert.ok(Number.isSafeInteger(info.zipBytes) && info.zipBytes > 0 && info.zipBytes <= HOLDINGS_ZIP_MAX_BYTES);
    assert.match(info.zipSha256, /^[a-f0-9]{64}$/);
    assert.ok(typeof info.factsSha256 === "string"); assert.match(info.factsSha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(info.parsed) && info.parsed >= 0);
    assert.equal(info.priceQueueVersion, 1);
    assert.ok(Number.isSafeInteger(info.nextHoldingOffset) && info.nextHoldingOffset! >= 0 && info.nextHoldingOffset! <= info.parsed);
    assert.ok(Number.isSafeInteger(info.unavailableRows) && info.unavailableRows! >= 0 && info.unavailableRows! <= info.nextHoldingOffset!);
    assertPreviousPricePass(info);
    // 既知HOLDは原本/値/cursorを保持し、価格metadataだけ触って後続の日次windowへ譲る。
    try { await assertReportedDocumentUsable(args.sourceDb, info.source.docId); }
    catch (error) {
      if (error instanceof ReportedDocumentHoldError) {
        await recordRecoveryInfo(page.id, { ...info, reportedSourceHoldObservedAt: new Date().toISOString() }, "再開待ち", error.message, true, undefined, undefined, true);
        // Native編集時計が同じ分に丸められても、完了や次runでの順序変更とは見なさない。
        result.held++; result.pending = true;
        result.review.sources.push({ archivePageId: page.id, source: info.source, status: "held", reason: error.message, pending: true }); continue;
      }
      throw error;
    }
    let saved: Awaited<ReturnType<typeof readSavedHoldingsZip>>;
    let sources: Awaited<ReturnType<HoldingPriceSourceLoader>>;
    try {
      saved = await readSavedHoldingsZip(info.source, info.previousPricePass === undefined ? undefined : args.budget);
      if (saved.status === "held") {
        const retry = saved.reasonCode === "budget_exhausted";
        await recordRecoveryInfo(page.id, info, retry ? "再開待ち" : "要確認", saved.reason, true, undefined, undefined, true);
        if (retry) result.pending = true; else result.held++;
        result.review.sources.push({ archivePageId: page.id, source: info.source, status: "held", reason: saved.reason, pending: retry }); continue;
      }
      assert.equal(saved.archivePageId.replaceAll("-", ""), page.id.replaceAll("-", ""));
      if (saved.sha256 !== info.zipSha256) {
        // 再開情報が別取得のZIPを指すだけで、何も送っていない。結果未確定にすると後続も毎日止まるので、この1件だけ外す。
        const reason = `価格の再開情報が保管済み原本とは別の取得のZIP (SHA ${info.zipSha256}) を指しています。rebind-price-source で照合してください`;
        await recordRecoveryInfo(page.id, info, "要確認", reason, true, undefined, undefined, true);
        result.held++;
        result.review.sources.push({ archivePageId: page.id, source: info.source, status: "held", reason, pending: false }); continue;
      }
      assert.equal(saved.bytes.length, info.zipBytes);
      const parsed = parseShareholdingsData(saved.bytes, info.source);
      assert.equal(parsed.status, "ok"); assert.equal(parsed.holderScope, "filer_only");
      assert.equal(parsed.holdings.length, info.parsed, "価格phaseで原表の明細集合が変更されています");
      assert.equal(holdingsFactsSha256(parsed.holdings), info.factsSha256, "価格phaseで全facts/orderが変化しています");
      const selected = parsed.holdings.slice(info.nextHoldingOffset, info.nextHoldingOffset! + args.maxRows - result.usedRows);
      let needed = selected;
      if (info.previousPricePass !== undefined) {
        const rows = await readHoldingPeriodRows(notionEnv.NOTION_STOCK_HOLDINGS_DB_ID(), info.source);
        const choices = resolveHoldingRows(info.source, info.ownerName, parsed.holdings, selected, rows);
        if (choices.status === "held") throw new Error(choices.reason);
        needed = selected.filter((_, index) => choices.selected[index].existing?.properties["価格照合済"]?.checkbox !== true);
      }
      sources = await args.loadSources(needed, args.budget, args.shouldStop, info.source.fiscalYearEnd, parsed.nameChanges);
      if (sources.status === "held" || args.shouldStop()) {
        if (sources.status === "held") assert.ok(sources.reasonCode === "budget_exhausted" || sources.reasonCode === "snapshot_unavailable" || sources.reasonCode === "issuer_source_unavailable");
        const retry = sources.status !== "held" || sources.reasonCode === "budget_exhausted";
        await recordRecoveryInfo(page.id, info, retry ? "再開待ち" : "要確認", sources.status === "held" ? sources.reason : "価格phaseの実時間予算を使い切りました", true, undefined, undefined, true);
        if (retry) result.pending = true; else result.held++;
        result.review.sources.push({ archivePageId: page.id, source: info.source, status: "held",
          reason: sources.status === "held" ? sources.reason : "価格phaseの実時間予算を使い切りました", pending: retry });
        continue;
      }
      assert.ok(sources.snapshotId.trim() && sources.evidenceScope.trim());
    } catch (error) {
      await recordRecoveryInfo(page.id, info, "実行中（結果未確定）", "保存原本・価格根拠が不明です。自動再送せず読取照合してください", true);
      throw error;
    }
    assert.equal(saved.status, "ready"); assert.equal(sources.status, "ready");
    const outcome = await publishHoldings({ sourceDb: args.sourceDb, source: info.source, ownerName: info.ownerName, zip: saved.bytes,
      archivePageId: page.id, maxRows: args.maxRows - result.usedRows, valuationSources: sources }, { snapshotId: sources.snapshotId, info });
    if (outcome.status === "published") {
      assert(Number.isSafeInteger(outcome.unavailable) && outcome.unavailable! >= 0 && Array.isArray(outcome.windowUnavailableReasons));
      result.usedRows += outcome.parsed; result.resumed++; if (outcome.pending) result.pending = true; else if (outcome.unavailable! > 0) result.held++;
      result.review.sources.push({ archivePageId: page.id, source: info.source, status: "published", snapshotId: sources.snapshotId, unavailableRows: outcome.unavailable!, pending: outcome.pending === true, windowUnavailableReasons: outcome.windowUnavailableReasons });
    } else {
      if (outcome.pending) result.pending = true; else result.held++;
      result.review.sources.push({ archivePageId: page.id, source: info.source, status: "held", reason: outcome.reason, pending: outcome.pending === true });
    }
  }
  return result;
}

export interface PriceReadbackRow {
  originalVerified: boolean;
  priceVerified: boolean;
  price: number | null;
  value: number | null;
}

/**
 * 価格未確定の読戻し判定 (純関数)。全行が原本照合済で、各行が
 * 「価格照合済かつ株価・保有時価が有限数」か「未照合かつ両方null」の
 * どちらかでなければ破損として止める。件数が原表の行数と一致しない
 * 場合も止める。
 */
export function classifyPriceReadback(
  rows: readonly PriceReadbackRow[],
  expectedCount: number
): { priced: number; unpriced: number } {
  assert.equal(rows.length, expectedCount, "価格読戻しの行数が原表の明細数と一致しません");
  let priced = 0;
  for (const row of rows) {
    assert.equal(row.originalVerified, true, "価格読戻しに原本未照合の行があります");
    if (row.priceVerified) {
      assert.ok(typeof row.price === "number" && Number.isFinite(row.price), "価格照合済の行に株価がありません");
      assert.ok(typeof row.value === "number" && Number.isFinite(row.value), "価格照合済の行に保有時価がありません");
      priced++;
    } else {
      assert.equal(row.price, null, "価格未照合の行に株価だけ書かれています");
      assert.equal(row.value, null, "価格未照合の行に保有時価だけ書かれています");
    }
  }
  return { priced, unpriced: rows.length - priced };
}

function priceReadbackRow(page: HoldingPage): PriceReadbackRow {
  return {
    originalVerified: page.properties["原本照合済"]?.checkbox === true,
    priceVerified: page.properties["価格照合済"]?.checkbox === true,
    price: typeof page.properties["株価"]?.number === "number" ? page.properties["株価"].number : null,
    value: typeof page.properties["保有時価"]?.number === "number" ? page.properties["保有時価"].number : null,
  };
}

/**
 * 保有価格が「実行中（結果未確定）」のsourceを、明細行の読戻し照合が
 * 済んだ場合だけ「再開待ち」へ戻す明示CLI専用の遷移。価格の再計算や
 * 明細行への書込はしない。再開後の価格passは照合済行を保持して残りだけ
 * 進める (publishVerifiedShareholdings の価格phaseの契約)。
 */
export async function reopenUnknownPriceSource(args: {
  archivePageId: string;
}): Promise<{ archivePageId: string; docId: string; priced: number; unpriced: number }> {
  notionEnv.NOTION_STOCK_HOLDINGS_DB_ID();
  const dbId = await recoveryDatabase();
  const before = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`, undefined, { singleAttempt: true });
  assert.equal(before.properties["保有明細状態"]?.select?.name, "明細原本照合済",
    "明細原本が未確定のsourceは価格だけ再開できません");
  assert.equal(before.properties["保有価格状態"]?.select?.name, "実行中（結果未確定）",
    "保有価格が結果未確定でないsourceは再開対象ではありません");
  const info = JSON.parse(richValue(before.properties["保有価格再開情報"])) as RecoveryInfo;
  assert.equal(info.priceQueueVersion, 1, "価格queue versionが未対応です");
  assert.equal(info.previousPricePass, undefined, "前回価格passがあるsourceはこの遷移の対象外です");
  assert.ok(Number.isSafeInteger(info.nextHoldingOffset) && info.nextHoldingOffset! >= 0);
  qualifyRecoveryPage(before, args.archivePageId, dbId, info.source);
  const rows = await readHoldingPeriodRows(notionEnv.NOTION_STOCK_HOLDINGS_DB_ID(), info.source);
  const target = rows.filter((page) => richValue(page.properties["出典文書ID"]) === info.source.docId);
  const { priced, unpriced } = classifyPriceReadback(target.map(priceReadbackRow), info.parsed);
  await recordRecoveryInfo(args.archivePageId, info, "再開待ち",
    `価格列の読戻し照合済み (照合済${priced}件・未価格${unpriced}件)。未確定を解消して再開待ちへ戻す`,
    true, info.nextHoldingOffset);
  return { archivePageId: args.archivePageId, docId: info.source.docId, priced, unpriced };
}

/** 保管済みtype1原本の manifest (1ファイル)。通信はしない。 */
function archivedHoldingsFile(page: HoldingPage, source: ShareholdingsSource): { originalFilename?: string; byteLength: number; sha256: string } {
  const metadata = edinetArchiveNativeMetadata(JSON.parse(richValue(page.properties["Metadata"]))) as HoldingsArchiveMetadata;
  assert.equal(metadata._fileManifest?.version, 1); assert.equal(metadata._fileManifest?.files.length, 1);
  const file = metadata._fileManifest!.files[0];
  assert.equal(file.originalFilename, edinetArchiveFilename(source.docId, 1));
  return file;
}

/** 保管済み原本の実bytesを読み、再解析した明細が再開情報の全factsと一致することを確かめる。 */
async function readArchivedHoldings(page: HoldingPage, info: RecoveryInfo, file: { originalFilename?: string; byteLength: number; sha256: string }, label: string): Promise<ShareholdingsExtraction> {
  const files = await listPageFiles(page.id, "Files");
  assert.equal(files.length, 1); assert.equal(files[0].kind, "file"); assert.equal(files[0].name, file.originalFilename);
  const archived = Buffer.from(await downloadArchivedFile(files[0], label, { maxBytes: HOLDINGS_ZIP_MAX_BYTES }));
  assert.equal(createHash("sha256").update(archived).digest("hex"), file.sha256, "保管原本の実bytesがmanifestと不一致です");
  assert.equal(archived.length, file.byteLength);
  const parsed = parseShareholdingsData(archived, info.source, { qualifySource: entries => verifyHoldingsSourceEntries(entries, info.source) });
  assert.equal(parsed.status, "ok", "保管原本の再解析で保有明細を再現できません");
  assert.equal(parsed.holderScope, "filer_only");
  assert.equal(parsed.holdings.length, info.parsed, "保管原本の再解析件数が再開情報と不一致です");
  assert.equal(holdingsFactsSha256(parsed.holdings), info.factsSha256, "保管原本の再解析factsが再開情報と不一致です");
  return parsed;
}

/**
 * 明細行の `出典原本SHA256` だけを保管済み原本のSHAへ付け替え、全行を読み戻す。
 * 出典SHA以外が原表と一致しない行が1つでもあれば、その行より先へは進まない。
 * 他の列は変えないので、途中で止まっても同じ指定で続きから再実行できる。
 */
async function restampHoldingRows(info: RecoveryInfo, parsed: ShareholdingsExtraction, zipSha256: string): Promise<number> {
  const holdingsDbId = notionEnv.NOTION_STOCK_HOLDINGS_DB_ID();
  const rows = await readHoldingPeriodRows(holdingsDbId, info.source);
  const resolved = resolveHoldingRows(info.source, info.ownerName, parsed.holdings, parsed.holdings, rows);
  assert.equal(resolved.status, "ready", "明細行の対応付けが成立しません");
  let restamped = 0;
  for (const [index, choice] of resolved.selected.entries()) {
    const existing = choice.existing;
    assert.ok(existing !== null && !choice.migrateLegacy, "全明細の既存照合済み行が揃っていません");
    assert.equal(existing.properties["原本照合済"]?.checkbox, true, "原本照合済みでない行があります");
    const holding = parsed.holdings[index];
    const expected = { ...holdingProperties(info.source, info.ownerName, holding), ...sourceProperties(parsed, holding, zipSha256) };
    const expectedChecked = Object.fromEntries(Object.entries(expected).filter(([name]) => !VALUATION_COLUMNS.has(name)));
    const actualStamp = richValue(existing.properties["出典原本SHA256"]);
    if (actualStamp === zipSha256) {
      assertProperties(existing.properties, expectedChecked);
      continue;
    }
    assert.match(actualStamp, /^[a-f0-9]{64}$/, "既存行の出典原本SHA256が不正です");
    const { "出典原本SHA256": _stamp, ...expectedExceptStamp } = expectedChecked;
    void _stamp;
    assertProperties(existing.properties, expectedExceptStamp);
    const fresh = await notionRequest<HoldingPage>("GET", `/pages/${existing.id}`);
    assertSameHoldingPage(fresh, existing);
    const ack = await notionRequest<{ object: string; id: string }>("PATCH", `/pages/${existing.id}`,
      { properties: { "出典原本SHA256": rt(zipSha256) } }, DAILY_ONCE);
    assert.equal(ack.object, "page"); assert.equal(ack.id.replaceAll("-", ""), existing.id.replaceAll("-", ""), "出典SHA付け替えPATCH ACKが別行です");
    const readback = await notionRequest<HoldingPage>("GET", `/pages/${existing.id}`);
    assertProperties(readback.properties, expectedChecked);
    for (const [name, value] of Object.entries(existing.properties)) {
      if (name === "出典原本SHA256") continue;
      assert.deepEqual(stableProperty(readback.properties[name]), stableProperty(value), "出典SHA付け替えで他propsを変更しません");
    }
    restamped++;
  }
  const freshRows = await readHoldingPeriodRows(holdingsDbId, info.source);
  const verified = verifyCompletedHoldingsSource(info.source, info.ownerName, parsed, zipSha256, freshRows);
  assert.ok(verified.status === "verified", `付け替え後の全行読戻しが未成立です。${verified.status === "held" ? verified.reason : ""}`);
  return restamped;
}

/**
 * 保有明細が「実行中（結果未確定）」で、再開情報が保管済み原本とは別取得の
 * 生SHAを束縛している source を、読戻し照合が済んだ場合だけ保管済み原本の
 * 束縛へ付け替えて「再開待ち」へ戻す明示CLI専用の遷移。明細行への書込・
 * 原本の再取得はしない。証明は (1) 保管済み原本 (manifest束縛) の再解析が
 * 再開情報の全factsを再現すること、(2) 書込済み全行が旧束縛SHAのまま
 * その再解析と完全一致することの両方を要求する。部分書込・不一致は停止し、
 * 未確定を保持する。再開後の通常publishが保管済み原本を正本として進める。
 */
export async function rebindUnknownSourceToArchived(args: {
  archivePageId: string;
}): Promise<{ archivePageId: string; docId: string; rows: number; fromZipSha256: string; toZipSha256: string }> {
  notionEnv.NOTION_STOCK_HOLDINGS_DB_ID();
  const dbId = await recoveryDatabase();
  const before = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`, undefined, { singleAttempt: true });
  assert.equal(before.properties["保有明細状態"]?.select?.name, "実行中（結果未確定）",
    "保有明細が結果未確定でないsourceはrebind対象ではありません");
  const info = JSON.parse(richValue(before.properties["保有明細再開情報"])) as RecoveryInfo;
  qualifyRecoveryPage(before, args.archivePageId, dbId, info.source);
  // 同定・等価性を含む資格を満たさない未知sourceはここで止まる (隔離判定と同一基準)。
  await qualifyUnknownHoldingsSource(before, dbId);
  const file = archivedHoldingsFile(before, info.source);
  if (file.sha256 === info.zipSha256 && file.byteLength === info.zipBytes) {
    throw new Error("再開情報は既に保管済み原本のSHAを束縛しています。通常の未確定解決を使ってください");
  }
  const parsed = await readArchivedHoldings(before, info, file, "rebind対象の保管原本");
  const rows = await readHoldingPeriodRows(notionEnv.NOTION_STOCK_HOLDINGS_DB_ID(), info.source);
  const verified = verifyCompletedHoldingsSource(info.source, info.ownerName, parsed, info.zipSha256, rows);
  assert.equal(verified.status, "verified", `書込済み全行の読戻しが未成立です。${verified.status === "held" ? verified.reason : ""}`);
  const rebound: RecoveryInfo = { ...info, zipSha256: file.sha256, zipBytes: file.byteLength };
  await recordRecoveryInfo(args.archivePageId, rebound, "再開待ち",
    `別取得ZIPのSHA束縛を保管済み原本へ付け替え (保管原本の再解析facts・書込済み${info.parsed}行の読戻し照合済み)。未確定を解消して再開待ちへ戻す`,
    false, undefined, before, false, undefined, { zipSha256: info.zipSha256, zipBytes: info.zipBytes });
  return { archivePageId: args.archivePageId, docId: info.source.docId, rows: info.parsed,
    fromZipSha256: info.zipSha256, toZipSha256: file.sha256 };
}

/**
 * rebind済み (再開情報は保管済み原本のSHA束縛) だが明細行の出典SHAだけが
 * 別取得のSHAのままで「要確認」に留まる source の明示修復。保管済み原本の
 * 再解析と全行 (出典SHA以外) の完全一致を証明できた場合だけ、各行の
 * 出典原本SHA256 1プロパティを保管済み原本のSHAへ付け替え、全行の読戻し
 * 照合後に「再開待ち」へ戻す。他のプロパティ・行の追加削除・原本の再取得は
 * しない。1行でも証明できなければ停止し、既に付け替えた行も含めて状態は
 * 要確認のまま保持する (付け替え自体は出典SHA以外を変更しないため安全に
 * 再実行できる)。
 */
export async function restampReboundSourceRows(args: {
  archivePageId: string;
}): Promise<{ archivePageId: string; docId: string; restamped: number; zipSha256: string }> {
  notionEnv.NOTION_STOCK_HOLDINGS_DB_ID();
  const dbId = await recoveryDatabase();
  const before = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`, undefined, { singleAttempt: true });
  assert.equal(before.properties["保有明細状態"]?.select?.name, "要確認",
    "要確認でないsourceはrestamp対象ではありません");
  const info = JSON.parse(richValue(before.properties["保有明細再開情報"])) as RecoveryInfo;
  qualifyRecoveryPage(before, args.archivePageId, dbId, info.source);
  const file = archivedHoldingsFile(before, info.source);
  assert.equal(info.zipSha256, file.sha256, "再開情報が保管済み原本のSHAを束縛していません。先に rebind-unknown-source を使ってください");
  assert.equal(info.zipBytes, file.byteLength);
  const parsed = await readArchivedHoldings(before, info, file, "restamp対象の保管原本");
  const restamped = await restampHoldingRows(info, parsed, file.sha256);
  const sourceBefore = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`, undefined, { singleAttempt: true });
  assertSameHoldingPage(sourceBefore, before);
  await recordRecoveryInfo(args.archivePageId, info, "再開待ち",
    `明細行の出典原本SHA256を保管済み原本へ付け替え (対象${restamped}行・保管原本の再解析と全行読戻し照合済み)。通常publishの再開待ちへ戻す`,
    false, undefined, sourceBefore);
  return { archivePageId: args.archivePageId, docId: info.source.docId, restamped, zipSha256: info.zipSha256 };
}

/**
 * 明細は「明細原本照合済」だが、再開情報 (明細・価格の両方) と明細行の出典SHAが、
 * 保管済み原本とは別に取得したZIPを指したままの source を、保管済み原本の束縛へ
 * 付け替えて価格を「再開待ち」へ戻す明示CLI専用の遷移。
 *
 * EDINET type1 ZIP は取得のたびに生bytesが変わる。取込が保管済み原本を正本とする前
 * (2026-12-18 より前) に、保管と記録で別の取得を使った source がこの状態で残る。
 *
 * 対象は価格を1行も進めていないものだけ (cursor 0・前回passなし)。証明は
 * (1) 保管済み原本の再解析が再開情報の全factsを再現すること、(2) 全明細行が出典SHA以外で
 * その再解析と一致すること、(3) 各行の価格列が「照合済で値あり」か「未照合で空」のどちらか
 * であること。行を先に直して最後に再開情報を1回のPATCHで付け替えるので、途中で止まっても
 * 再開情報は元のまま残り、同じ指定で再実行できる。価格の計算・原本の再取得はしない。
 */
export async function rebindPriceSourceToArchived(args: {
  archivePageId: string;
}): Promise<{ archivePageId: string; docId: string; rows: number; restamped: number; fromZipSha256: string; toZipSha256: string }> {
  const holdingsDbId = notionEnv.NOTION_STOCK_HOLDINGS_DB_ID();
  const dbId = await recoveryDatabase();
  const before = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`);
  assert.equal(before.properties["保有明細状態"]?.select?.name, "明細原本照合済", "明細原本が未確定のsourceは価格の束縛を付け替えません");
  const priceStatus = before.properties["保有価格状態"]?.select?.name;
  assert.ok(priceStatus === "再開待ち" || priceStatus === "要確認" || priceStatus === "実行中（結果未確定）", "価格queueに無いsourceは対象ではありません");
  const sourceInfo = JSON.parse(richValue(before.properties["保有明細再開情報"])) as RecoveryInfo;
  const info = JSON.parse(richValue(before.properties["保有価格再開情報"])) as RecoveryInfo;
  qualifyRecoveryPage(before, args.archivePageId, dbId, info.source);
  for (const name of ["source", "ownerName", "zipBytes", "zipSha256", "parsed", "factsSha256"] as const) {
    assert.deepEqual(sourceInfo[name], info[name], "明細と価格の再開情報の原本束縛が一致しません");
  }
  assert.equal(sourceInfo.sourceQueueVersion, 1, "明示置換を経たsourceはこの遷移の対象外です");
  assert.equal(sourceInfo.sourceNextHoldingOffset, sourceInfo.parsed, "明細の全行が確定していません");
  assert.equal(info.priceQueueVersion, 1, "価格queue versionが未対応です");
  assert.equal(info.nextHoldingOffset, 0, "価格を途中まで進めたsourceはこの遷移の対象外です");
  assert.equal(info.unavailableRows, 0); assert.equal(info.snapshotId, undefined); assert.equal(info.previousPricePass, undefined, "前回価格passがあるsourceはこの遷移の対象外です");
  const file = archivedHoldingsFile(before, info.source);
  if (file.sha256 === info.zipSha256) throw new Error("再開情報は既に保管済み原本のSHAを束縛しています");
  const parsed = await readArchivedHoldings(before, info, file, "価格rebind対象の保管原本");
  const target = (await readHoldingPeriodRows(holdingsDbId, info.source)).filter(page => richValue(page.properties["出典文書ID"]) === info.source.docId);
  assert.ok(target.every(page => [info.zipSha256, file.sha256].includes(richValue(page.properties["出典原本SHA256"]))),
    "明細行の出典SHAが再開情報・保管済み原本のどちらでもありません");
  const { priced, unpriced } = classifyPriceReadback(target.map(priceReadbackRow), info.parsed);
  const restamped = await restampHoldingRows(info, parsed, file.sha256);
  const fresh = await notionRequest<HoldingPage>("GET", `/pages/${args.archivePageId}`);
  assertSameHoldingPage(fresh, before);
  const binding = { zipSha256: file.sha256, zipBytes: file.byteLength };
  const properties: Record<string, HoldingProperty> = {
    "保有明細再開情報": rt(JSON.stringify({ ...sourceInfo, ...binding })),
    "保有価格状態": { select: { name: "再開待ち" } },
    "保有価格理由": rt(`別取得ZIP (SHA ${info.zipSha256}) の束縛を保管済み原本へ付け替え (保管原本の再解析facts・全${info.parsed}行の読戻し照合済み。価格照合済${priced}件・未価格${unpriced}件)`),
    "保有価格再開情報": rt(JSON.stringify({ ...info, ...binding })),
  };
  const actual = await sendRecoveryProperties(args.archivePageId, dbId, properties, DAILY_ONCE);
  for (const [name, value] of Object.entries(before.properties)) if (!Object.hasOwn(properties, name)) {
    assert.deepEqual(stableProperty(actual.properties[name]), stableProperty(value), "束縛の付け替えで他propsを変更しません");
  }
  return { archivePageId: args.archivePageId, docId: info.source.docId, rows: info.parsed, restamped, fromZipSha256: info.zipSha256, toZipSha256: file.sha256 };
}

export interface UnknownHoldingsSource {
  archivePageId: string; source: ShareholdingsSource; sourcePageSha256: string;
  reasonCode: "unknown_source_isolated"; reason: string;
}

/**
 * 未知sourceを同定して隔離する。通常は原本bytes/holding行は読まず、旧markerを
 * 変更しない。例外: manifest と再開情報の生SHAが食い違う場合は、保管済み
 * 原本を読み戻して再解析し、全facts束縛の一致で中身同一を証明できたときだけ
 * 資格を認める (EDINET type1 ZIP は再取得毎にコンテナのタイムスタンプが
 * 変わり生バイト列が一致しないため、再開情報が別取得のSHAを束縛しうる)。
 */
async function qualifyUnknownHoldingsSource(page: HoldingPage, dbId: string): Promise<UnknownHoldingsSource> {
  assert.ok(page.properties?.["保有明細再開情報"], "結果未確定sourceの再開情報が欠けています");
  const info = JSON.parse(richValue(page.properties["保有明細再開情報"])) as RecoveryInfo;
  assert.match(info.source.docId, /^S[0-9A-Z]{7}$/); assert.match(info.source.stockCode, /^[0-9]{3}[0-9A-Z]$/);
  assert.ok(typeof info.source.edinetCode === "string"); assert.match(info.source.edinetCode, /^E[0-9]{5}$/);
  assert.match(info.source.fiscalYearEnd, /^\d{4}-\d{2}-\d{2}$/); assert.ok(Number.isFinite(Date.parse(info.source.fiscalYearEnd)));
  assert.equal(new Date(info.source.fiscalYearEnd).toISOString().slice(0, 10), info.source.fiscalYearEnd);
  assert.ok(typeof info.ownerName === "string" && info.ownerName.trim().length > 0);
  qualifyRecoveryPage(page, page.id, dbId, info.source);
  assert.equal(page.properties["Service"]?.select?.name, "yuho-quant", "結果未確定sourceのServiceが未確認です");
  assert.equal(page.properties["保有明細状態"].select?.name, "実行中（結果未確定）");
  assert.ok(typeof page.created_time === "string" && Number.isFinite(Date.parse(page.created_time)));
  assert.ok(typeof page.last_edited_time === "string" && Number.isFinite(Date.parse(page.last_edited_time)));
  assert(Object.values(page.properties).every(property => !("has_more" in property) || property.has_more === false));
  assertSourceQueueVersion(info); assert.ok(Number.isSafeInteger(info.parsed) && info.parsed > 0);
  assert.ok(Number.isSafeInteger(info.sourceNextHoldingOffset) && info.sourceNextHoldingOffset! >= 0 && info.sourceNextHoldingOffset! < info.parsed);
  assert.match(info.zipSha256, /^[a-f0-9]{64}$/); assert.match(info.factsSha256!, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(info.zipBytes) && info.zipBytes > 0 && info.zipBytes <= HOLDINGS_ZIP_MAX_BYTES);
  const metadata = edinetArchiveNativeMetadata(JSON.parse(richValue(page.properties["Metadata"]))) as HoldingsArchiveMetadata;
  const proof = verifySavedHoldingsMetadata(metadata, info.source);
  assert.equal(proof.status, "verified", "未知sourceの原本主体が未確認です");
  assert.ok(proof.status === "verified" && proof.missing.length === 0, "未知sourceの提出者/期末が欠けています");
  assert.equal(metadata.edinetDocType, 1); assert.equal(metadata.filerName, info.ownerName);
  assert.equal(metadata._fileManifest?.version, 1); assert.equal(metadata._fileManifest?.files.length, 1);
  const file = metadata._fileManifest!.files[0];
  assert.equal(file.originalFilename, edinetArchiveFilename(info.source.docId, 1));
  if (file.sha256 !== info.zipSha256 || file.byteLength !== info.zipBytes) {
    // 生SHA不一致は即不適格にせず、保管済み原本 (manifest 束縛) の再解析が
    // 再開情報の全facts束縛を再現する場合だけ中身同一の別バイト列として
    // 資格を認める。再現できなければ不一致として停止する (黙って同一視しない)。
    await readArchivedHoldings(page, info, file, "結果未確定sourceの保管原本");
  }
  const attachments = page.properties["Files"] as { type?: unknown; files?: Array<{ name?: unknown; type?: unknown }> };
  assert.equal(attachments.type, "files"); assert.ok(Array.isArray(attachments.files)); assert.equal(attachments.files.length, 1);
  assert.equal(attachments.files[0].type, "file"); assert.equal(attachments.files[0].name, file.originalFilename);
  const fetchedAt = page.properties["Fetched At"]?.date?.start;
  assert.ok(typeof fetchedAt === "string" && Number.isFinite(Date.parse(fetchedAt)));
  // sourceSha256 は保管時点の原本SHA (manifest と同値が正本)。再開情報が
  // 別取得のSHAを束縛している場合は上の再解析証明を経た場合だけここへ来る。
  if (metadata.sourceSha256 !== undefined) assert.equal(metadata.sourceSha256, file.sha256);
  return { archivePageId: page.id, source: info.source,
    sourcePageSha256: createHash("sha256").update(JSON.stringify({ id: page.id, parent: page.parent, created_time: page.created_time,
      last_edited_time: page.last_edited_time, properties: stableProperties(page.properties) })).digest("hex"),
    reasonCode: "unknown_source_isolated", reason: "前回送信の結果未確定。原本・旧値を保持し、このsourceを再送せず隔離しています" };
}

/** Partial/overflow/duplicate/unbound unknown listings cannot authorize another source writer. */
async function readUnknownHoldingsSources(dbId: string): Promise<Array<{ page: HoldingPage; hold: UnknownHoldingsSource }>> {
  const unknown = await notionRequest<{ results: HoldingPage[]; has_more: boolean; next_cursor: string | null }>(
    "POST", `/databases/${dbId}/query`, { filter: { property: "保有明細状態", select: { equals: "実行中（結果未確定）" } },
      sorts: [{ timestamp: "created_time", direction: "ascending" }], page_size: 6 }, DAILY_ONCE);
  assert.equal(unknown.has_more, false, "結果未確定sourceの全体を有限枠内で識別できません");
  assert.equal(unknown.next_cursor, null); assert.ok(unknown.results.length <= 5, "結果未確定sourceの隔離枠5通を超えています");
  const identities = new Set<string>(), ids = new Set<string>(), docs = new Set<string>();
  const qualified: Array<{ page: HoldingPage; hold: UnknownHoldingsSource }> = [];
  for (const page of unknown.results) {
    const hold = await qualifyUnknownHoldingsSource(page, dbId), key = JSON.stringify([hold.source.stockCode, hold.source.fiscalYearEnd]), id = page.id.replaceAll("-", "");
    assert(!identities.has(key) && !ids.has(id) && !docs.has(hold.source.docId), "結果未確定sourceのID/文書/提出者・期末が重複しています");
    identities.add(key); ids.add(id); docs.add(hold.source.docId);
    qualified.push({ page, hold });
  }
  return qualified;
}

async function assertNoUnknownHoldingPeriod(source: ShareholdingsSource, archivePageId: string): Promise<void> {
  // A revised document has a new archive ID but can target the same rows. No source caller can opt out.
  const unknown = await readUnknownHoldingsSources(await recoveryDatabase());
  assert(!unknown.some(({ hold }) => hold.source.docId === source.docId || hold.archivePageId.replaceAll("-", "") === archivePageId.replaceAll("-", "") ||
    hold.source.stockCode === source.stockCode && hold.source.fiscalYearEnd === source.fiscalYearEnd),
    "同じ提出会社・期末の保有明細に前回結果が未確定です。別文書からも再送しません");
}

/** EDINET完了checkpointとは独立した既知HOLDだけを再開し、資格済み未知sourceは隔離して保持する。 */
export async function resumePendingShareholdings(args: { sourceDb: ReportedSourceDb; maxRows: number; shouldStop: () => boolean; hardDeadlineReached?: () => boolean; observeIssuedShares?: true }): Promise<{
  usedRows: number; resumed: number; held: number; pending: boolean; explicitNotApplicable?: number; unknownSources?: UnknownHoldingsSource[];
}> {
  assert.ok(Number.isSafeInteger(args.maxRows) && args.maxRows >= 0 && args.maxRows <= 100);
  notionEnv.NOTION_STOCK_HOLDINGS_DB_ID(); // EDINET源取得より前に必須設定を検証する。
  const dbId = await recoveryDatabase();
  const query = (status: string, size: number) => notionRequest<{ results: HoldingPage[]; has_more: boolean; next_cursor: string | null }>(
    "POST", `/databases/${dbId}/query`, { filter: { property: "保有明細状態", select: { equals: status } },
      sorts: [{ timestamp: "created_time", direction: "ascending" }], page_size: size });
  const unknown = await readUnknownHoldingsSources(dbId);
  const unknownSources: UnknownHoldingsSource[] = [], protectedPages: HoldingPage[] = [], identities = new Set<string>(),
    unknownIds = new Set<string>(), unknownDocs = new Set<string>();
  for (const { page, hold } of unknown) {
    const key = JSON.stringify([hold.source.stockCode, hold.source.fiscalYearEnd]);
    const id = page.id.replaceAll("-", "");
    identities.add(key); unknownIds.add(id); unknownDocs.add(hold.source.docId);
    assert(!args.shouldStop(), "結果未確定sourceの資格確認中に時間予算を超えました");
    const fresh = await notionRequest<HoldingPage>("GET", `/pages/${page.id}`, undefined, DAILY_ONCE);
    assertSameHoldingPage(fresh, page); protectedPages.push(fresh); unknownSources.push(hold);
  }
  const queue = await query("再開待ち", 6);
  let attention = await query("要確認", 1);
  let explicitNotApplicable = 0;
  const assertLegacyActive = () => assert.ok(!(args.hardDeadlineReached === undefined ? args.shouldStop() : args.hardDeadlineReached()),
    "旧不該当の再資格が時間予算を超えました（状態を再送しません）");
  // 旧版の不該当markerだけを最大1通/回で再資格する。queryの先頭を除外して後続HOLDを隠さない。
  const legacy = attention.results[0];
  const legacyProperty = legacy?.properties?.["保有明細再開情報"];
  const legacyText = legacyProperty?.type === "rich_text" ? richValue(legacyProperty) : "";
  if (legacyText && !args.shouldStop()) {
    const info = JSON.parse(legacyText) as RecoveryInfo;
    if (info.notApplicable !== undefined && info.parsed === 0 && info.sourceQueueVersion === undefined &&
        info.sourceNextHoldingOffset === undefined && info.factsSha256 === undefined) {
      qualifyRecoveryPage(legacy, legacy.id, dbId, info.source);
      assert(!identities.has(JSON.stringify([info.source.stockCode, info.source.fiscalYearEnd])) &&
        !unknownIds.has(legacy.id.replaceAll("-", "")) && !unknownDocs.has(info.source.docId), "旧不該当が結果未確定sourceと衝突しています");
      assertLegacyActive();
      const saved = await readSavedHoldingsZip(info.source);
      assertLegacyActive();
      if (saved.status === "ready") {
        assert.equal(saved.sourceCustody, "typed"); assert.equal(saved.archivePageId.replaceAll("-", ""), legacy.id.replaceAll("-", ""));
        assert.equal(saved.bytes.length, info.zipBytes); assert.equal(saved.sha256, info.zipSha256);
        const parsed = parseShareholdingsData(saved.bytes, info.source);
        assert.equal(parsed.status, "explicit_not_applicable", "旧不該当の原本根拠を再資格できません");
        assert.deepEqual(parsed.notApplicable, info.notApplicable, "旧不該当の全文根拠が変更されています");
        assert.equal(saved.metadata.filerName, info.ownerName);
        assertLegacyActive();
        const outcome = await publishVerifiedShareholdings({ sourceDb: args.sourceDb, source: info.source, ownerName: info.ownerName,
          zip: saved.bytes, archivePageId: legacy.id, maxRows: 0 });
        assert.ok(isExplicitNotApplicableHoldings(outcome), "旧不該当を明細/価格成功へ変換しません");
        explicitNotApplicable++;
        assertLegacyActive();
        attention = await query("要確認", 1);
      }
    }
  }
  const result = { usedRows: 0, resumed: 0, held: attention.results.length + unknownSources.length,
    pending: unknownSources.length > 0 || queue.has_more || queue.results.length > 5 };
  // 同じholding期末に別source/legacyが混在した場合は、未知sourceを迂回して書かない。
  for (const page of queue.results) {
    const info = JSON.parse(richValue(page.properties["保有明細再開情報"])) as RecoveryInfo;
    assert(!identities.has(JSON.stringify([info.source.stockCode, info.source.fiscalYearEnd])) &&
      !unknownIds.has(page.id.replaceAll("-", "")) && !unknownDocs.has(info.source.docId), "再開queueが結果未確定sourceと衝突しています");
  }
  for (const page of queue.results.slice(0, 5)) {
    if (args.shouldStop() || result.usedRows === args.maxRows) { result.pending = true; break; }
    assert.equal(page.archived, false);
    assert.equal(page.in_trash, false);
    const parts = page.properties["保有明細再開情報"];
    assert.equal(parts.type, "rich_text");
    assert.ok(Array.isArray(parts.rich_text));
    const info = JSON.parse(parts.rich_text.map(part => {
      assert.equal(part.type, "text"); assert.equal(part.plain_text, part.text?.content);
      return part.plain_text;
    }).join("")) as RecoveryInfo;
    assert.ok(Number.isSafeInteger(info.zipBytes) && info.zipBytes > 0 && info.zipBytes <= HOLDINGS_ZIP_MAX_BYTES && /^[a-f0-9]{64}$/.test(info.zipSha256));
    if (info.sourceQueueVersion === undefined) { result.held++; result.pending = true; continue; }
    assertSourceQueueVersion(info);
    const saved = await readSavedHoldingsZip(info.source);
    if (saved.status === "held") { result.held++; continue; }
    assert.equal(saved.archivePageId.replaceAll("-", ""), page.id.replaceAll("-", ""));
    assert.equal(saved.bytes.length, info.zipBytes); assert.equal(saved.sha256, info.zipSha256);
    const outcome = await publishVerifiedShareholdings({ sourceDb: args.sourceDb, source: info.source, ownerName: info.ownerName, zip: saved.bytes,
      archivePageId: page.id, maxRows: args.maxRows - result.usedRows, observeIssuedShares: args.observeIssuedShares,
      issuedSharesFilingDateEvidence: typeof saved.metadata.submitDateTime === "string"
        ? { rawSubmitDateTime: saved.metadata.submitDateTime, provenance: "saved-archive-metadata" } : null });
    if (outcome.status === "published") { result.usedRows += outcome.parsed; result.resumed++; }
    else if (outcome.pending) { result.usedRows += outcome.usedRows!; result.resumed++; result.pending = true; }
    else { result.held++; result.pending = true; }
  }
  for (const page of protectedPages) {
    // 新sourceは上のsoft guardで止め、開始済publisher後の保護POST照合はhardまで閉じる。
    assert(!(args.hardDeadlineReached === undefined ? args.shouldStop() : args.hardDeadlineReached()),
      "結果未確定sourceの保護POST確認前に時間予算を超えました");
    assertSameHoldingPage(await notionRequest<HoldingPage>("GET", `/pages/${page.id}`, undefined, DAILY_ONCE), page);
  }
  return { ...result, ...(explicitNotApplicable === 0 ? {} : { explicitNotApplicable }),
    ...(unknownSources.length === 0 ? {} : { unknownSources }) };
}
