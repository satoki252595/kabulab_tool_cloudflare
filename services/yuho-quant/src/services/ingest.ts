/**
 * 有価証券報告書 1 通を取り込む共通ロジック (backfill と daily cron が共用)。
 *
 * 流れ: 書類取得 API type=5(CSV)/type=1(XBRL) ZIP → 受注・海外売上を
 *       構造化 + CSV 行から定性セクション (事業の内容・リスク等) を抽出 →
 *       物理 ZIP とメタを Notion へ冪等記録 (ルール6。DB batch より先。
 *       raw-before-DB) → yuho_documents / order_facts / overseas_facts /
 *       受注/海外ファクトを原子保存 → DBid解決・Notion本文の全文照合 →
 *       text索引/status/pointerを単一batchで確定 → 置換した旧Notion行を退役。
 *       custody 完備でも DB 書込ありなら parser 使用 bytes の同一確認を
 *       既存 physical へ通す (strict byte guard。重複 mutation なし)。
 *
 * CLAUDE.md ルール準拠:
 *   - docId 一意で冪等 (再実行・再シャードでも二重計上しない)
 *   - 構造化不能/パース失敗は parse_status に正直に記録し、数値は捏造しない
 *   - 取得・保管・DB の例外は throw して停止。自動再送せず、不明時は読取照合
 *   - 金額欠損は NULL のまま (0 で埋めない)。filer_name/period_end が無い
 *     有報は異常データとして throw
 *   - ルール6: API/ファイル取得物は Notion「一次データ保管」配下の一次データ
 *     DB に冪等記録し、物理ファイルは実体アップロードする
 */
import { eq, sql } from "drizzle-orm";
import { z } from "../../../../src/shared/zod-mini.js";
import type { Database } from "../db/client.js";
import type { createD1HttpBatchSender } from "../../../../src/shared/db/d1-http-client.js";
import { toD1BatchStatements } from "../../../../src/shared/db/d1-http-client.js";
import {
  yuhoDocuments,
  orderFacts,
  overseasSalesFacts,
  textSections,
} from "../db/schema.js";
import { backupDocTextToNotion } from "./text-backup.js";
import { buildTextBackfillStatements } from "../../data-scripts/lib/text-backfill.js";
import { retireStockTextRow } from "../../../../src/shared/notion-archive/index.js";
import { publishVerifiedShareholdings, type ShareholdingsBudget, type PublishHoldingsResult } from "../../../../src/shared/notion-archive/shareholdings.js";
import { downloadDocument, EdinetNotFoundError, EdinetDocumentFetchError } from "./edinet/client.js";
import {
  assertNoMetadataOnly,
  checkDocCustody,
  readSavedEdinetZip,
  recordEdinetZip,
  type DocCustody,
} from "./edinet/archive.js";
import { zipContentsEqual } from "./edinet/zip.js";
import { edinetArchiveMetadata } from "./edinet/archive-metadata.js";
import type { IssuedShareObservation } from "./edinet/issued-shares.js";
import { parseEdinetCsvZip } from "./edinet/csv.js";
import {
  parseOrderData,
  RX_ORDER_KEYWORD,
  type ParseStatus,
} from "./edinet/order-parser.js";
import {
  parseOverseasData,
  RX_OVERSEAS_KEYWORD,
  validateOverseasSaveSet,
  type OverseasParseStatus,
} from "./overseas-parser.js";
import {
  extractTextSections,
  type TextParseStatus,
} from "./edinet/text-sections.js";
import { parseSubmitDateTime, type EdinetDoc } from "./edinet/types.js";
import { resolvePeriodEnd } from "./edinet/document-period.js";
import { reportedDocumentMetadata, reportedStandaloneHold, assertReportedDocumentUsable, ReportedDocumentHoldError, reportedDocumentAtomicGuard } from "./edinet/reported-changes.js";

// 受注開示判定の語はパーサと単一定義を共有 (RX_ORDER_KEYWORD)。CSV(type=5)
// は全テキストブロックを平坦化して含むので、受注が開示されていれば必ず
// この語が現れる。出なければ重い XBRL を落とさず「受注開示なし」と確定
// できる (推測ではなく CSV 全文判定)。建設業の列名揺れにも追随する。

export type IngestOutcome =
  | "ingested"
  | "archived_only"
  | "skipped_existing"
  | "skipped_no_period"
  | "skipped_invalid_meta";

/** 005 のサービス識別子 (Notion アーカイブのサービス別 DB 名に使う) */
const NOTION_SERVICE = "yuho-quant";

interface IngestDetails {
  /** 有報/本文完了と独立。HOLDは原本保管行から次定時に再開する。 */
  holdings?: PublishHoldingsResult;
  /** 原本ZIP限定観測。価格/財務/権利係数には適用しない。 */
  issuedShares?: { status: IssuedShareObservation["status"]; reason: string | null; candidateCount: number | null;
    observedKinds: number | null; heldObservations: number | null; zipSha256: string; archivePageId: string;
    reportedOptionExercises?: { status: "observed" | "held" | "not-observed"; reason: string | null; periods: number };
    reportedCancellations?: { status: "observed" | "held" | "not-observed"; reason: string | null; statements: number };
    reportedPaidIssuance?: { status: "observed" | "held" | "not-observed"; reason: string | null; statements: number } };
  parseStatus: ParseStatus | "parse_error";
  factCount: number;
  /** 海外売上の構造化結果 (同じ有報から並行構造化)。 */
  overseasFactCount: number;
  /** 定性セクションの抽出結果 (CSV のみ・追加ダウンロードなし)。 */
  textSectionCount: number;
  /** 確定した会計期末 (訂正有報は書類名か書類自身の記載から)。不明時 null */
  periodEnd: string | null;
}
export type IngestResult = IngestDetails & ({
  outcome: Exclude<IngestOutcome, "skipped_existing">;
  overseasParseStatus: OverseasParseStatus | "parse_error";
  textParseStatus: TextParseStatus | "parse_error";
} | {
  outcome: "skipped_existing";
  /** 旧列は未観測NULLのまま返す。no_table等に置き換えない。 */
  overseasParseStatus: OverseasParseStatus | "parse_error" | null;
  textParseStatus: TextParseStatus | null;
});
const savedOrderStatus = z.enum(["ok_pattern_a", "ok_pattern_b", "ok_pattern_c",
  "ok_total_only", "orders_only", "table_unrecognized", "no_order_table", "parse_error"]);
const savedOverseasStatus = z.nullable(z.enum(["ok_geo_rows", "ok_geo_cols",
  "geo_present_unstructured", "no_overseas_table", "parse_error"]));
const savedTextStatus = z.nullable(z.enum(["ok", "no_text_sections", "parse_error"]));

// 保存行変換は共有正準 (overseas-save-rows.ts) を使用する。
// 受注・海外はそれぞれ共有の正準保存変換を使用する。
import { toOverseasSaveRows } from "./overseas-save-rows.js";
import { toOrderSaveRows } from "./order-save-rows.js";
import { serializeOverseasOmission } from "./overseas-omission.js";
import { sha256HexBytes } from "../../../../src/shared/sha256.js";

/** 配列を size 件ずつに分割する（D1 の bind 変数上限対策） */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * D1(SQLite over Workers RPC) の 1 文あたり bind 変数上限は 100。order_facts は
 * 12 列/行なので、1 つの INSERT に詰められるのは最大 8 行（8×12=96 ≤ 100）。
 * 建設業など 9 セグメント超の有報は 1 通で 10+ ファクトを持つため、単一 INSERT
 * だと bind 上限超過で取込が落ちる（ADR-0001 §6）。
 */
const MAX_FACT_ROWS_PER_STMT = 8;

/**
 * @param force          true なら既存 docId でも再取得・再構造化して上書き
 * @param archiveToNotion 有報の物理ファイル(XBRL+CSV ZIP)とメタを
 *        Notion「一次データ保管」配下の一次データ DB に type 別 key で冪等
 *        記録 (CLAUDE.md ルール6)。type 毎の有無で判定し再開可能。DB 取込済
 *        でも Notion 未記録の type があればファイルを取得して記録する。
 *        既定 true。false の明示指定は DB 書込の前に明示 STOP する
 *        (raw-before-DB 契約。未対応)。
 */
export async function ingestDocument(
  db: Database,
  args: {
    stockId: number;
    /** 証券コード4桁 (例 "7203") — Notion 銘柄親ページのキー */
    stockCode: string;
    doc: EdinetDoc;
    force?: boolean;
    archiveToNotion?: boolean;
    /**
     * 呼び出し側で日/run ごとに一括取得済みの type 保管完成。
     * 指定時は内部の Notion 照会を省略する (FIFO の 300 秒予算対策)。
     * 未指定時は単通照会する (backfill.ts 等)。
     */
    custody?: DocCustody;
    /**
     * Node (sqlite-proxy) での D1 書込口。`createD1HttpBatchSender()` の
     * 戻り値をそのまま渡す。sqlite-proxy は `db.batch` メソッドを持つが
     * batch callback 未配線で実行時 TypeError になるため、typeof 判定では
     * 足りず明示指定が必須。Worker (D1 バインディング) では未指定のまま
     * 既存 `db.batch` を使う。両方の指定は sender 曖昧として止める。
     */
    d1HttpBatch?: ReturnType<typeof createD1HttpBatchSender>;
    /** 通常catchup/backfillのrun全体で共有する100行枠。HOLDは原本行に別途保持。 */
    holdingsBudget?: ShareholdingsBudget;
    observeIssuedShares?: true;
  }
): Promise<IngestResult> {
  const { stockId, stockCode, doc, force = false, archiveToNotion = true } = args;
  let holdingsResult: PublishHoldingsResult | undefined;
  let issuedSharesResult: IngestDetails["issuedShares"];

  // Shared entrance preflight: 書込 backend の確定は fetch/remote save より前。
  // sqlite-proxy の db.batch はメソッド自体は存在するが batch callback 未配線
  // (drizzle(callback, { schema }) の第2引数は config 扱い) のため実行時に
  // TypeError になる。$client の有無だけでは足りず (null/{} も「有り」になる)、
  // 実 D1 binding の有限 shape — $client が prepare/batch 呼び出し可能 かつ
  // db.batch 呼び出し可能 (D1Database の公開 API。実行時 probe で確認) — と
  // 明示 HTTP sender の排他で判定する。未知 backend は書く前に止める。
  const d1HttpBatch = args.d1HttpBatch;
  const rawClient = (db as unknown as { $client?: unknown }).$client;
  const hasBindingBatch =
    typeof db.batch === "function" &&
    typeof rawClient === "object" &&
    rawClient !== null &&
    typeof (rawClient as { prepare?: unknown }).prepare === "function" &&
    typeof (rawClient as { batch?: unknown }).batch === "function";
  if (d1HttpBatch !== undefined && hasBindingBatch) {
    throw new Error(
      "[ingest] D1 書込 backend が二重指定です (d1HttpBatch と binding)。同一入力の sender は 1 つにしてください。"
    );
  }
  if (d1HttpBatch === undefined && !hasBindingBatch) {
    throw new Error(
      "[ingest] D1 batch backend がありません: Node (sqlite-proxy) では d1HttpBatch (createD1HttpBatchSender) を明示してください。書込の前に止めます。"
    );
  }

  if (reportedStandaloneHold(doc)) throw new ReportedDocumentHoldError(doc.docID);

  const existing = await db
    .select({
      id: yuhoDocuments.id,
      parseStatus: yuhoDocuments.parseStatus,
      overseasParseStatus: yuhoDocuments.overseasParseStatus,
      textParseStatus: yuhoDocuments.textParseStatus,
      periodEnd: yuhoDocuments.periodEnd,
      notionDocPageId: yuhoDocuments.notionDocPageId,
      // 既存照会で列存在も検査し、migration未適用なら源取得前に停止する。
      overseasOmissionJson: yuhoDocuments.overseasOmissionJson,
    })
    .from(yuhoDocuments)
    .where(eq(yuhoDocuments.docId, doc.docID))
    .limit(1);
  await assertReportedDocumentUsable(db, doc.docID);
  const existsInDb = existing.length > 0;

  // Notion 記録は DB 取込とは独立に冪等。DB は取込済でも Notion 未記録なら
  // 物理ファイルを取得して記録する (ルール6: API 取得物は必ず Notion へ)。
  // type 保管の完成は実 Files 物理添付で判定する (key 存在だけでは
  // metadata-only 行を成功扱いする)。呼び出し側の一括取得があれば再利用する。
  const custody: DocCustody | undefined =
    archiveToNotion && !force
      ? (args.custody ?? (await checkDocCustody(NOTION_SERVICE, doc.docID)))
      : undefined;
  if (custody) assertNoMetadataOnly(custody, doc.docID);
  const t1Done = custody !== undefined && custody.t1 !== "missing";
  const t5Done = custody !== undefined && custody.t5 !== "missing";
  // 本文 parse 済み (ok) なのに Notion 行ポインタが無い通は、raw 保管が
  // 揃っていても未完了として本文回収フローへ回す (skipped_existing にしない)。
  // D1 書込は docId 冪等 (onConflictDoUpdate + 文書単位 delete→insert) のため
  // 同一 key の再実行で安全にポインタを完成できる。
  const existingRow = existing[0];
  const textPointerMissing =
    existingRow !== undefined &&
    existingRow.textParseStatus === "ok" &&
    existingRow.notionDocPageId === null;
  const needDbWork = !existsInDb || force || textPointerMissing;
  const needT1 = archiveToNotion && (!t1Done || force);
  const needT5 = archiveToNotion && (!t5Done || force);
  const needArchive = needT1 || needT5;

  if (!needDbWork && !needArchive) {
    if (!existingRow) throw new Error("既取込文書の保存状態が欠落");
    return {
      outcome: "skipped_existing",
      parseStatus: savedOrderStatus.parse(existingRow.parseStatus),
      overseasParseStatus: savedOverseasStatus.parse(existingRow.overseasParseStatus),
      textParseStatus: savedTextStatus.parse(existingRow.textParseStatus),
      factCount: 0,
      overseasFactCount: 0,
      textSectionCount: 0,
      periodEnd: existingRow.periodEnd,
    };
  }

  // 有報として最低限必要なメタが欠ける異常エントリは、捏造せず明示スキップ
  // (ルール2: 埋めない。throw でバッチを汚さず outcome で運用者に可視化)。
  if (
    !doc.filerName ||
    !doc.docTypeCode ||
    !doc.edinetCode ||
    !doc.submitDateTime
  ) {
    console.warn(
      `[ingest] skip(meta-missing) docID=${doc.docID} filer=${doc.filerName} type=${doc.docTypeCode} edinet=${doc.edinetCode}`
    );
    return {
      outcome: "skipped_invalid_meta",
      parseStatus: "no_order_table",
      overseasParseStatus: "no_overseas_table",
      textParseStatus: "no_text_sections",
      factCount: 0,
      overseasFactCount: 0,
      textSectionCount: 0,
      periodEnd: null,
    };
  }
  // raw-before-DB 契約: archiveToNotion=false は未対応。書類の取得も DB 書込も
  // する前に明示 STOP する。既存 cache の早期 skip・meta 不備は上で return 済み。
  if (!archiveToNotion) {
    throw new Error(
      `[ingest] archiveToNotion=false は未対応のため DB 書込の前に STOP します (raw-before-DB 契約): docID=${doc.docID}`
    );
  }
  // 訂正有報(130)は一覧の periodEnd が null。書類名に書かれた対象期間、無ければ
  // 書類自身の記載から会計期末を確定する。確定不能なら明示スキップ。
  const period = await resolvePeriodEnd(doc, { downloadDocument, recordEdinetZip });
  if (period === null) {
    console.warn(
      `[ingest] skip(period-unknown) docID=${doc.docID} ${doc.filerName} desc="${doc.docDescription ?? ""}"`
    );
    return {
      outcome: "skipped_no_period",
      parseStatus: "no_order_table",
      overseasParseStatus: "no_overseas_table",
      textParseStatus: "no_text_sections",
      factCount: 0,
      overseasFactCount: 0,
      textSectionCount: 0,
      periodEnd: null,
    };
  }

  const { periodEnd } = period;
  const sourceMetadata = edinetArchiveMetadata(doc, periodEnd);

  // 1) 軽量な CSV で受注・海外売上 開示の有無を確定。どちらも無ければ重い XBRL を
  //    落とさない (帯域節約)。CSV は全テキストブロックを平坦化して含むので、開示が
  //    あれば必ず語が現れる (推測ではなく CSV 全文判定)。
  let parseStatus: ParseStatus | "parse_error";
  let honbunFile: string | null = null;
  let facts: ReturnType<typeof parseOrderData>["facts"] = [];
  let overseasParseStatus: OverseasParseStatus | "parse_error";
  let overseasHonbunFile: string | null = null;
  let overseasFacts: ReturnType<typeof parseOverseasData>["facts"] = [];
  let overseasProof: ReturnType<typeof parseOverseasData>["proof"];
  let overseasOmission: ReturnType<typeof parseOverseasData>["omission"];
  let overseasOmissionJson: string | null = null;

  const csvZip = period.csv === null ? await downloadDocument(doc.docID, 5) : period.csv.zip;
  const csvFetchedAt = period.csv === null ? new Date().toISOString() : period.csv.fetchedAt;
  let hasOrderKeyword = false;
  let hasOverseasKeyword = false;
  let csvError = false;
  let csvRows: ReturnType<typeof parseEdinetCsvZip> | null = null;
  try {
    const rows = parseEdinetCsvZip(csvZip);
    csvRows = rows;
    hasOrderKeyword = rows.some(
      (r) => RX_ORDER_KEYWORD.test(r.itemName) || RX_ORDER_KEYWORD.test(r.value)
    );
    hasOverseasKeyword = rows.some(
      (r) =>
        RX_OVERSEAS_KEYWORD.test(r.itemName) || RX_OVERSEAS_KEYWORD.test(r.value)
    );
  } catch (e) {
    // CSV 解析自体が壊れたら事実として記録 (捏造しない)
    csvError = true;
    console.warn(
      `[ingest] csv parse_error docID=${doc.docID} ${doc.filerName}: ${(e as Error).message}`
    );
  }

  // 再解析失敗は旧facts/本文の不存在を証明しない。取得済みCSVは保管し、
  // type1取得・保有明細publish・破壊的D1置換の前で停止する。
  if (csvError && existsInDb && needDbWork) {
    await recordEdinetZip({
      service: NOTION_SERVICE, docID: doc.docID, type: 5, zip: csvZip,
      source: `EDINET API v2 /documents/${doc.docID}?type=5`, fetchedAt: csvFetchedAt,
      metadata: { ...sourceMetadata, ...reportedDocumentMetadata(doc),
        ingestPhase: "csv-reingest-rejected", csvParseStatus: "parse_error" }, force,
    });
    throw new Error(`[ingest] 既存文書のCSV再解析に失敗したため旧facts/本文を置換せず停止: docID=${doc.docID}`);
  }

  // XBRL(type=1) は「受注 or 海外売上 ありで構造化が要る」か「Type1 の
  // Notion 物理保存が要る (ルール6)」のいずれかで取得する。どちらの開示も
  // 無く Type1 保存不要 (Type5 のみ欠け) なら重い XBRL を落とさない
  // (帯域節約)。1 通の XBRL を 1 回だけ取得し、受注と海外売上を並行して
  // 構造化する (二重ダウンロードしない)。
  let xbrlZip: Buffer | null = null;
  let xbrlFetchedAt: string | null = null;
  let xbrlUnavailable = false;
  const wantXbrl =
    (!csvError && (hasOrderKeyword || hasOverseasKeyword)) || needT1;
  if (wantXbrl) {
    try {
      xbrlZip = await downloadDocument(doc.docID, 1);
      xbrlFetchedAt = new Date().toISOString();
    } catch (e) {
      if (e instanceof EdinetNotFoundError) {
        // type=1 未提供は事実として記録 (捏造しない・ルール2)
        xbrlUnavailable = true;
        console.warn(
          `[ingest] xbrl unavailable docID=${doc.docID} ${doc.filerName}`
        );
      } else {
        if (e instanceof EdinetDocumentFetchError && archiveToNotion) {
          // T1の既知源失敗でも取得済CSVを失わない。保管未知はこのthrowより先に伝播。
          await recordEdinetZip({service: NOTION_SERVICE, docID: doc.docID, type: 5, zip: csvZip,
            source: `EDINET API v2 /documents/${doc.docID}?type=5`, fetchedAt: csvFetchedAt,
            metadata: {...sourceMetadata, ingestPhase: "partial-source", failedType: 1}, force});
        }
        throw e;
      }
    }
  }

  if (csvError) {
    parseStatus = "parse_error";
  } else if (!hasOrderKeyword) {
    parseStatus = "no_order_table";
  } else if (!xbrlZip) {
    // 受注語ありだが XBRL 未提供 → 構造化不能を正直に記録
    parseStatus = "parse_error";
  } else {
    // 2) 受注ありと確定 → XBRL(type=1) で表構造を構造化
    try {
      const ex = parseOrderData(xbrlZip, periodEnd);
      parseStatus = ex.status;
      honbunFile = ex.honbunFile;
      facts = ex.facts;
    } catch (e) {
      parseStatus = "parse_error";
      honbunFile = null;
      facts = [];
      console.warn(
        `[ingest] parse_error docID=${doc.docID} ${doc.filerName}: ${(e as Error).message}`
      );
    }
  }

  // 2') 同じ XBRL から海外（地域別）売上を並行構造化する (受注とは独立)。
  if (csvError) {
    overseasParseStatus = "parse_error";
  } else if (!hasOverseasKeyword) {
    overseasParseStatus = "no_overseas_table";
  } else if (!xbrlZip) {
    overseasParseStatus = "parse_error";
  } else {
    try {
      const ex = parseOverseasData(xbrlZip, periodEnd);
      overseasParseStatus = ex.status;
      overseasHonbunFile = ex.honbunFile;
      overseasFacts = ex.facts;
      overseasProof = ex.proof;
      overseasOmission = ex.omission;
    } catch (e) {
      overseasParseStatus = "parse_error";
      overseasHonbunFile = null;
      overseasFacts = [];
      console.warn(
        `[ingest] overseas parse_error docID=${doc.docID} ${doc.filerName}: ${(e as Error).message}`
      );
    }
  }

  // 2'') CSV 行から定性セクション (事業の内容・リスク等) を並行抽出する。
  // CSV は既に取得済みで追加ダウンロードは一切ない。XBRL の有無に依らない。
  let textParseStatus: TextParseStatus | "parse_error";
  let sections: ReturnType<typeof extractTextSections> = [];
  if (csvError || !csvRows) {
    textParseStatus = "parse_error";
  } else {
    try {
      sections = extractTextSections(csvRows);
      textParseStatus = sections.length > 0 ? "ok" : "no_text_sections";
    } catch (e) {
      textParseStatus = "parse_error";
      sections = [];
      console.warn(
        `[ingest] text parse_error docID=${doc.docID} ${doc.filerName}: ${(e as Error).message}`
      );
    }
  }

  // 安全弁: 同一 (会計期末, セグメント名) の重複は order_facts の一意制約に
  // 反し 1 件でもあると企業全体の insert が落ちる。万一パーサが重複を出して
  // も会社単位で取りこぼさないよう、先頭を採用し重複は警告して落とす
  // (黙殺せずログ可視化 = ルール2)。dedup は DB 取込/Notion メタ双方で使う
  // ので needDbWork に依らず先に計算する。
  const deduped: typeof facts = [];
  const seenKeys = new Set<string>();
  for (const f of facts) {
    const fk = `${f.fiscalYearEnd} ${f.segmentName}`;
    if (seenKeys.has(fk)) {
      console.warn(
        `[ingest] dup-seg-skip docID=${doc.docID} fy=${f.fiscalYearEnd} seg=${f.segmentName}`
      );
      continue;
    }
    seenKeys.add(fk);
    deduped.push(f);
  }

  // 海外売上ファクトは保存前検証を通す。違反があれば parse_error + 空保存
  // (先頭行 dedup で回復させない = aggregate-before-dedup の再発防止)。
  try {
    validateOverseasSaveSet(overseasFacts, overseasProof);
  } catch (e) {
    console.warn(
      `[ingest] overseas save-set invalid; downgrade to parse_error docID=${doc.docID}: ${(e as Error).message}`
    );
    overseasParseStatus = "parse_error";
    overseasFacts = [];
  }

  // ルール6 + raw-before-DB + strict byte guard (Root 原本 mandatory):
  // DB batch の前に type ごと最大 1 回 recordEdinetZip を通す。
  // - custody 欠落 type (needT5/needT1): 新規記録
  // - custody 完備でも needDbWork (parser が bytes 使用): 同一 bytes/SHA
  //   確認を既存 physical へ通す。通常枝 (force=false) では
  //   recordPrimaryData は skipped_existing で重複 mutation なし →
  //   unique physical + full-bytes SHA verify。force=true は既存契約
  //   どおり args.force を透過する (再記録の枝)。旧 plan-gated 経路
  //   (custody 完備で無検証のまま DB 到達) はこの guard が塞ぐ。
  // needDbWork=false (archived_only 等) は欠落 type のみ従来通り。
  // 記録失敗は throw が伝播し DB は旧値のまま (再実行可)。
  // metadata は DBid 非依存 (text ポインタのみ DBid 解決後)。
  if (archiveToNotion) {
    const metadata = {
      ...sourceMetadata,
      docDescription: doc.docDescription,
      ...reportedDocumentMetadata(doc),
      parseStatus,
      honbunFile,
      factCount: deduped.length,
      overseasParseStatus,
      overseasHonbunFile,
      overseasFactCount: overseasFacts.length,
      ...(overseasOmission === undefined ? {} : { overseasOmission }),
      textParseStatus,
      textSectionCount: sections.length,
      xbrlUnavailable,
    };
    // csvZip は取得失敗時 throw のためここでは非 null。xbrlZip は未提供で
    // null の場合 type1 を記録しない (無い物の記録は捏造。ルール1)。
    if (needT5 || needDbWork) {
      await recordEdinetZip({
        service: NOTION_SERVICE,
        docID: doc.docID,
        type: 5,
        zip: csvZip,
        source: `EDINET API v2 /documents/${doc.docID}?type=5`,
        fetchedAt: csvFetchedAt,
        metadata,
        force,
      });
    }
    if (xbrlZip && (needT1 || needDbWork)) {
      if (xbrlFetchedAt === null) throw new Error("XBRL受信完了時刻がありません");
      const archivedType1 = await recordEdinetZip({
        service: NOTION_SERVICE,
        docID: doc.docID,
        type: 1,
        zip: xbrlZip,
        source: `EDINET API v2 /documents/${doc.docID}?type=1`,
        fetchedAt: xbrlFetchedAt,
        metadata,
        force,
      });
      // EDINET type1 ZIP は再取得毎にコンテナのタイムスタンプが変わり生
      // バイト列が一致しない。既保管 (skipped_existing) の場合は保管済み
      // 原本の bytes を正本として保有明細 publish・省略証拠の SHA 束縛に
      // 使う。今回取得分とは中身 (全エントリの名前+展開後バイト列) の
      // 完全一致を証明できた場合だけ切り替え、証明できなければ停止する
      // (publishVerifiedShareholdings の「同一bytes」契約を、保管済み
      // 原本が正本のケースでも満たすため)。新規保管の場合は
      // recordEdinetZip が full-bytes SHA 照合済みの今回取得分が正本。
      let holdingsZip: Buffer = xbrlZip;
      if (archivedType1.outcome === "skipped_existing") {
        const saved = await readSavedEdinetZip(doc.docID, 1);
        if (saved.pageId.replaceAll("-", "") !== archivedType1.pageId.replaceAll("-", "")) {
          throw new Error(`[ingest] 保管済みtype1原本のpageIdが記録結果と不一致のため停止: docID=${doc.docID}`);
        }
        if (saved.sha256 !== (await sha256HexBytes(new Uint8Array(xbrlZip)))) {
          if (!zipContentsEqual(saved.bytes, xbrlZip)) {
            throw new Error(`[ingest] 保管済みtype1原本と今回取得ZIPの中身が不一致のため停止: docID=${doc.docID}`);
          }
          holdingsZip = saved.bytes;
        }
      }
      if (overseasOmission !== undefined) {
        overseasOmissionJson = serializeOverseasOmission({ docId: doc.docID, edinetCode: doc.edinetCode, periodEnd,
          archivePageId: archivedType1.pageId,
          archiveManifest: archivedType1.manifestMatch === "unknown" ? "unknown" : "known",
          zipSha256: await sha256HexBytes(new Uint8Array(holdingsZip)),
          omission: overseasOmission });
      }
      const holdings = await publishVerifiedShareholdings({ sourceDb: db, source: { docId: doc.docID, stockCode,
        edinetCode: doc.edinetCode, fiscalYearEnd: periodEnd }, ownerName: doc.filerName, zip: holdingsZip,
        archivePageId: archivedType1.pageId, maxRows: 100, budget: args.holdingsBudget,
        observeIssuedShares: args.observeIssuedShares,
        issuedSharesFilingDateEvidence: { rawSubmitDateTime: doc.submitDateTime, provenance: "same-edinet-document" } });
      const { issuedSharesObservation: observation, ...holdingsWithoutObservation } = holdings;
      holdingsResult = holdingsWithoutObservation;
      if (observation !== undefined) {
        issuedSharesResult = { status: observation.status, reason: observation.reason, candidateCount: observation.candidateCount,
          observedKinds: observation.observations === null ? null : observation.observations.filter(o => o.qualification.status === "observed-kind").length,
          heldObservations: observation.observations === null ? null : observation.observations.filter(o => o.qualification.status === "hold").length,
          zipSha256: observation.zipSha256, archivePageId: archivedType1.pageId,
          ...(observation.reportedOptionExercises === undefined ? {} : { reportedOptionExercises: {
            status: observation.reportedOptionExercises.status, reason: observation.reportedOptionExercises.reason,
            periods: observation.reportedOptionExercises.statements.length } }),
          ...(observation.reportedCancellations === undefined ? {} : { reportedCancellations: {
            status: observation.reportedCancellations.status, reason: observation.reportedCancellations.reason,
            statements: observation.reportedCancellations.statements.length } }),
          ...(observation.reportedPaidIssuance === undefined ? {} : { reportedPaidIssuance: {
            status: observation.reportedPaidIssuance.status, reason: observation.reportedPaidIssuance.reason,
            statements: observation.reportedPaidIssuance.statements.length } }) };
        console.info(`[ingest] 発行株数の限定原文観測 docID=${doc.docID} ${JSON.stringify(issuedSharesResult)}`);
      }
      console.info(`[ingest] 保有明細 ${holdings.status} docID=${doc.docID} rows=${holdings.parsed}${holdings.status === "held" ? ` reason=${holdings.reason}` : ""}`);
    }
    console.info(`[ingest] 原本保管処理終了 docID=${doc.docID}`);
  }

  if (needDbWork) {
    // 文書upsertと受注/海外factsを同一batchにする。本文ありの旧text索引/statusは
    // 後段のNotion全文verify・pointer確定まで保持する。以前はupsert
    // を先行コミットして返却 id を facts に流していたため、後続 batch の失敗
    // で「メタだけ埋まって facts 0 件」の部分行が残り、次回以降
    // skipped_existing で永久に埋まらなかった (Node sqlite-proxy の
    // db.batch 未配線で確定発症)。facts/text の documentId は同一 batch 内
    // の upsert 行を docId サブクエリで参照し、事前 upsert/id 取得の 2 往復
    // を排除する。行 id は batch から取り出さない (両 backend で同一動作)。
    const docUpsert = db
      .insert(yuhoDocuments)
      .values({
        stockId,
        edinetCode: doc.edinetCode,
        docId: doc.docID,
        docTypeCode: doc.docTypeCode,
        filerName: doc.filerName,
        periodStart: doc.periodStart,
        periodEnd,
        submittedAt: parseSubmitDateTime(doc.submitDateTime),
        parseStatus,
        honbunFile,
        overseasParseStatus,
        overseasHonbunFile,
        overseasOmissionJson,
        textParseStatus,
      })
      .onConflictDoUpdate({
        target: yuhoDocuments.docId,
        set: {
          parseStatus,
          honbunFile,
          overseasParseStatus,
          overseasHonbunFile,
          overseasOmissionJson,
          ...(sections.length === 0 ? { textParseStatus } : {}),
          submittedAt: parseSubmitDateTime(doc.submitDateTime),
          periodStart: doc.periodStart,
          periodEnd,
        },
      });

    // 同一 batch 内の upsert 行を指す docId サブクエリ。facts/text の
    // documentId はこれで束縛する (JS 側で id を受け渡さない)。1 行あたりの
    // bind 数は変わらない (id 値の束縛が docID 文字列の束縛に置き換わるだけ)。
    const docIdSubquery = sql`(select ${yuhoDocuments.id} from ${yuhoDocuments} where ${yuhoDocuments.docId} = ${doc.docID})`;

    // 再取り込み (force) 時は当該書類の旧 facts を破棄してから入れ直す。
    // D1 の bind 上限 (100) を超えないよう insert を 8 行ずつに分割し、
    // upsert・delete・全 insert を同一 batch で原子的に置換する (Neon 版の
    // delete→insert と等価以上の一貫性)。送信口は入口 preflight で確定済み:
    // Worker は既存 db.batch、Node は明示 d1HttpBatch (同一 builders を
    // toSQL 化して送る。per-statement フォールバックはしない)。
    const factRows = toOrderSaveRows(deduped, parseStatus).map((row) => ({
      documentId: docIdSubquery,
      stockId,
      ...row,
    }));

    // 海外売上ファクト (yuho_overseas_facts) も同じ docId サブクエリを親に
    // 置換する。11 列/行 → D1 bind 上限 100 に対し 8 行/文 (8×11=88) で分割。
    const overseasRows = toOverseasSaveRows(overseasFacts, overseasParseStatus).map((o) => ({
      documentId: docIdSubquery,
      stockId,
      ...o,
    }));

    const statements = [
      docUpsert,
      db.delete(orderFacts).where(eq(orderFacts.documentId, docIdSubquery)),
      ...chunk(factRows, MAX_FACT_ROWS_PER_STMT).map((rows) =>
        db.insert(orderFacts).values(rows)
      ),
      db
        .delete(overseasSalesFacts)
        .where(eq(overseasSalesFacts.documentId, docIdSubquery)),
      ...chunk(overseasRows, MAX_FACT_ROWS_PER_STMT).map((rows) =>
        db.insert(overseasSalesFacts).values(rows)
      ),
      // 本文ありの索引はNotion全文verify後、pointerと同一batchで置換する。
      ...(sections.length === 0 ? [db.delete(textSections).where(eq(textSections.documentId, docIdSubquery))] : []),
    ];
    if (statements.length >= 1000) throw new Error("[ingest] reported guardを含むD1 batch文数が上限を超えました");
    if (d1HttpBatch !== undefined) {
      // 同一 builders を toSQL 化して送る (対象外の束縛値は送らず throw)。
      // per-statement フォールバックはしない。
      await d1HttpBatch(toD1BatchStatements([reportedDocumentAtomicGuard(db, doc.docID), ...statements]));
    } else {
      // db.batch の受け口は非空タプル要求。先頭 upsert の存在を
      // 実行時に強制する (chunk が空でも upsert+delete 3 文は残る)。
      const [first, ...rest] = statements;
      if (first === undefined) {
        throw new Error(
          "[ingest] D1 batch 文が 0 件です (upsert 先頭の不変条件違反)。書込の前に止めます。"
        );
      }
      await db.batch([reportedDocumentAtomicGuard(db, doc.docID), first, ...rest]);
    }
  }

  // 定性テキスト本文の Notion 保管 (D1 10GB 上限対策。D1 には索引 + 行 ID)。
  // needDbWork の有無に依らず手元の本文があれば保管し、行 ID を D1 へ
  // 索引/statusと原子的に書き戻し、その後に旧Notion行を退役する。
  // 本文あり (sections>0) なのにポインタが残らない状態は成功に
  // しない: 保管失敗・行なし・行 ID 未取得は throw し、呼び出し側
  // (日次は通単位で失敗計上して継続) が未完了として扱う。既存行がある
  // 場合は backupDocTextToNotion が既存行 ID を返して回収する
  // (skipped_existing)。回収は backfill-text-sections --doc --force が担う。
  // セクション 0 件は保管対象外 (textParseStatus が D1 側に残り「未保管」と区別できる)。
  if (sections.length > 0) {
    // D1 行 id は batch から取り出さない (両 backend で同一動作にするため、
    // upsert に .returning を付けない)。docId 冪等 SELECT で解決する
    // (従来のフォールバックを正規化。PK 1 件読み)。
    const found = await db
      .select({ id: yuhoDocuments.id })
      .from(yuhoDocuments)
      .where(eq(yuhoDocuments.docId, doc.docID))
      .limit(1);
    const id = found[0]?.id ?? null;
    if (id === null) {
      throw new Error(
        `[ingest] notion text backup 失敗(行なし) docID=${doc.docID}: D1 行が無いのに本文セクションが ${sections.length} 件あります`
      );
    }
    const r = await backupDocTextToNotion({
      stockCode,
      docId: doc.docID,
      d1DocumentId: id,
      fiscalYearEnd: periodEnd,
      textParseStatus,
      sections,
      force,
    });
    if (!r.rowPageId) {
      throw new Error(
        `[ingest] notion text backup 失敗(行 ID 未取得) docID=${doc.docID}: outcome=${r.outcome}`
      );
    }
    console.info(`[ingest] 本文往復照合終了 docID=${doc.docID}`);
    const textStatements = buildTextBackfillStatements(db, {
      id, stockId, docId: doc.docID, periodEnd, filerName: doc.filerName,
    }, textParseStatus, sections, r.rowPageId);
    if (d1HttpBatch !== undefined) {
      await d1HttpBatch(toD1BatchStatements(textStatements));
    } else {
      const [first, ...rest] = textStatements;
      if (first === undefined) throw new Error("[ingest] 本文確定batchが空です");
      await db.batch([first, ...rest]);
    }
    console.info(`[ingest] 本文ポインタ更新応答受信 docID=${doc.docID}`);
    if (r.replacedRowPageId !== undefined) await retireStockTextRow(r.replacedRowPageId);
  }

  return {
    outcome: needDbWork ? "ingested" : "archived_only",
    parseStatus,
    factCount: deduped.length,
    overseasParseStatus,
    overseasFactCount: overseasFacts.length,
    textParseStatus,
    textSectionCount: sections.length,
    periodEnd,
    holdings: holdingsResult,
    issuedShares: issuedSharesResult,
  };
}
