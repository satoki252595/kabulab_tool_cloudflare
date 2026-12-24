/**
 * `MoneyflowSourceSpec` (services/moneyflow/lib/source-spec.ts) を 1 回分実行する
 * 共通の取込フロー。Phase 1 の jpx-sector-marketcap と同じ方針
 * (「アーカイブ済み ≠ 観測ログ書込済み」) を全取得元に一般化したもの:
 *
 *   - 未保管のキー: 取得元から本体を取り、先に `recordPrimaryData()` で実体保管
 *     (解析が様式変更で失敗しても一次データは残す — ルール6) → 保管添付の
 *     完全一致 (件数・名前・バイト長・SHA256) を検証 → 解析 → 観測ログへ upsert。
 *     file_too_large・添付不一致は観測ログを書かず停止する。
 *   - 新規・更新が 1 行でもある書込バッチは、書込後 `verifyObservedBatch()` で
 *     全行を read-only 再検証する (全行 unchanged の再実行は upsert 照合済み)。
 *   - 保管済みのキー: 取得元へは取りに行かず、Notion の保管ファイルから再解析し、
 *     全 draft を共通batchで照合する。完全同値行は書かず
 *     (unchanged)、途中欠落・値・relation の不一致はfresh個別upsertで修復する。
 *     最後の 1 行の有無で全バッチを skip しない (最後だけある途中欠落を
 *     見落とすため)。
 */
import {
  ensureObservationsDb,
  isArchived,
  recordPrimaryData,
  upsertObservationBatch,
  verifyObservedBatch,
  type ObservationInput,
  type VerifiedObservationRow,
} from "../../../src/shared/notion-archive/index.js";
import {
  validateDrafts,
  MoneyflowFetchError,
  MoneyflowNotYetPublishedError,
  type MoneyflowSourceSpec,
  type ObservationDraft,
  type ResolvedBatch,
  type SpecFile,
} from "../../../services/moneyflow/lib/source-spec.js";
import {
  downloadArchivedFile,
  findArchivedRecordByKey,
  requirePrimaryDataDbId,
  verifyArchivedAttachments,
} from "./archived-files.js";

export interface SpecRunContext {
  dryRun: boolean;
  now: Date;
  /** 定時laneの絶対IO期限。SDK読取を持つresolveへ明示伝播する。 */
  deadlineMs?: number;
  /** 指標キー → 「資金フロー｜指標定義」のページ ID (未同期なら throw する実装を渡す)。 */
  indicatorPageId(key: string): string;
}

/** 観測ログ書込の件数内訳。 */
export interface WriteCounts {
  created: number;
  updated: number;
  unchanged: number;
}

function countByIndicator(drafts: readonly ObservationDraft[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of drafts) out[d.indicatorKey] = (out[d.indicatorKey] ?? 0) + 1;
  return out;
}

/** 観測ログ書込の結果 (書込後検証に必要な行入力・ページ ID を含む)。 */
interface WrittenBatch {
  dbId: string;
  counts: WriteCounts;
  rows: VerifiedObservationRow[];
}

async function writeObservations(
  drafts: readonly ObservationDraft[],
  primaryDataPageId: string,
  ctx: SpecRunContext
): Promise<WrittenBatch> {
  const { dbId } = await ensureObservationsDb();
  const counts: WriteCounts = { created: 0, updated: 0, unchanged: 0 };
  const rows: VerifiedObservationRow[] = [];
  const inputs: ObservationInput[] = drafts.map((d) => ({
    ...d, indicatorPageId: ctx.indicatorPageId(d.indicatorKey), primaryDataPageId,
  }));
  // 同値だけ一括確認し、変更/欠落のfresh upsertと戻り値は入力順を保持する。
  const results = await upsertObservationBatch(dbId, inputs);
  for (const [i, input] of inputs.entries()) {
    const r = results[i];
    counts[r.outcome] += 1;
    rows.push({ input, pageId: r.pageId });
  }
  return { dbId, counts, rows };
}

/**
 * 新規・更新が 1 行でもあれば書込バッチ全体を read-only で再検証する。
 * 全行 unchanged の再実行は upsert 時に各行を全項目照合済みのため呼ばない。
 */
async function verifyWritesIfChanged(specName: string, key: string, written: WrittenBatch): Promise<void> {
  if (written.counts.created + written.counts.updated === 0) return;
  await verifyObservedBatch(written.dbId, `[${specName}] ${key}`, written.rows);
}

function describeCounts(n: number, c: WriteCounts): string {
  return `${n}行 (新規${c.created}/更新${c.updated}/同値${c.unchanged})`;
}

function parseAndValidate(
  spec: MoneyflowSourceSpec,
  key: string,
  files: readonly SpecFile[]
): ObservationDraft[] {
  // 解析側がバイト列を detach しても (unpdf 等 — services/moneyflow/lib/pdf-text.ts)
  // 保管・再利用するバイト列を壊さないよう、コピーを渡す。
  const copies = files.map((f) => ({ filename: f.filename, bytes: f.bytes.slice() }));
  const drafts = spec.toObservations({ key, files: copies });
  validateDrafts(spec.name, drafts, spec.indicators);
  return drafts;
}

/**
 * 取得元 1 件を実行し、取込ログ用の詳細文を返す。失敗は throw (呼び出し側で集計)。
 */
async function runSpecInner(spec: MoneyflowSourceSpec, ctx: SpecRunContext): Promise<string> {
  const resolved = ctx.deadlineMs === undefined ? await spec.resolve(ctx.now, ctx.dryRun) :
    await spec.resolve(ctx.now, ctx.dryRun, ctx.deadlineMs);
  const details = [await runBatch(spec, resolved, ctx)];
  if (resolved.rest !== undefined) for (const batch of resolved.rest) details.push(await runBatch(spec, batch, ctx));
  return details.join(" / ");
}

async function runBatch(spec: MoneyflowSourceSpec, resolved: ResolvedBatch, ctx: SpecRunContext): Promise<string> {
  const key = resolved.key;

  if (ctx.dryRun) {
    const batch = await resolved.fetch();
    if (batch.key !== key) {
      throw new Error(`[${spec.name}] resolve のキー ${key} と取得結果のキー ${batch.key} が一致しません`);
    }
    const drafts = parseAndValidate(spec, key, batch.files);
    console.info(
      JSON.stringify(
        {
          source: spec.name,
          dryRun: true,
          key,
          files: batch.files.map((f) => ({ filename: f.filename, bytes: f.bytes.length })),
          rows: drafts.length,
          rowsByIndicator: countByIndicator(drafts),
          sample: drafts.slice(0, 5),
        },
        null,
        2
      )
    );
    return `dry-run key=${key} ${drafts.length}行`;
  }

  if (await isArchived("moneyflow", key)) {
    const primaryDbId = await requirePrimaryDataDbId(spec.name);
    const rec = await findArchivedRecordByKey(primaryDbId, key);
    if (!rec) {
      throw new Error(`[${spec.name}] isArchived("${key}")=true なのに保管済みページが見つかりません (整合性エラー)`);
    }
    if (rec.files.length === 0) {
      throw new Error(
        `[${spec.name}] 保管済みレコード ${key} にファイルがありません (file_too_large 等)。` +
          `保管ファイルから再解析できないため、Notion 上の記録を確認してください。`
      );
    }
    const files: SpecFile[] = [];
    for (const f of rec.files) {
      files.push({ filename: f.name, bytes: await downloadArchivedFile(f, spec.name) });
    }
    const drafts = parseAndValidate(spec, key, files);
    // 最後の 1 行の有無で skip しない。全 draft を upsert し、同値なら
    // 書かず、途中欠落・値・relation の不一致だけ修復する。
    const written = await writeObservations(drafts, rec.pageId, ctx);
    const counts = written.counts;
    if (counts.created === 0 && counts.updated === 0) {
      return `未更新 (${key} は取込済み・${drafts.length}行同値確認・取得元への再取得なし)`;
    }
    await verifyWritesIfChanged(spec.name, key, written);
    return `保管済み ${key} から観測ログを再送 ${describeCounts(drafts.length, counts)}`;
  }

  const batch = await resolved.fetch();
  if (batch.key !== key) {
    throw new Error(`[${spec.name}] resolve のキー ${key} と取得結果のキー ${batch.key} が一致しません`);
  }
  if (batch.files.length === 0) {
    throw new Error(`[${spec.name}] 取得結果にファイルがありません (一次データを実体保管できない)`);
  }
  const archive = await recordPrimaryData({
    service: "moneyflow",
    key,
    source: batch.source,
    metadata: batch.metadata,
    files: batch.files,
  });
  // 上限超過で一部未保管のまま観測ログを書くと「原本なしの観測値」が残るため、
  // 書込前に必ず停止する (保管ページは手動確認用に残る)。
  if (archive.fileTooLarge) {
    throw new Error(`[${spec.name}] 一次データ ${key} の一部が Notion 上限超過で未保管 (file_too_large) のため観測ログを書きません`);
  }
  await verifyArchivedAttachments(archive.pageId, `[${spec.name}]`, key, batch.files);
  const drafts = parseAndValidate(spec, key, batch.files);
  const written = await writeObservations(drafts, archive.pageId, ctx);
  await verifyWritesIfChanged(spec.name, key, written);
  return `${key} を記録 ${describeCounts(drafts.length, written.counts)}`;
}

/** 未公表・失敗原本は観測成功と別のSHAキーで保全。再送や別値補完は行わない。 */
export async function runSpec(spec: MoneyflowSourceSpec, ctx: SpecRunContext): Promise<string> {
  try { return await runSpecInner(spec, ctx); }
  catch (error) {
    if (error instanceof MoneyflowFetchError && !ctx.dryRun) {
      if (error.primary.files.length === 0) throw new Error(`[${spec.name}] 失敗原本なし。保全未成立`, { cause: error });
      const hashes = await Promise.all(error.primary.files.map(async (f) => {
        const hash = await crypto.subtle.digest("SHA-256", f.bytes.slice());
        return `${f.filename}:${Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("")}`;
      }));
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hashes.join("\n")));
      const unpublished = error instanceof MoneyflowNotYetPublishedError;
      const prefix = unpublished ? `not-yet-published-${spec.name}-${error.reason.period}` : `failed-${spec.name}`;
      const key = `${prefix}-${Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("")}`;
      const archive = await recordPrimaryData({ service: "moneyflow", key, ...error.primary,
        metadata: { ...error.primary.metadata, ...(unpublished ? { publication: error.reason } : { failedBeforeObservation: true, failure: error.message }) } });
      if (archive.fileTooLarge) throw new Error(`[${spec.name}] ${unpublished ? "未公表" : "失敗"}原本が未保管。観測停止`, { cause: error });
      await verifyArchivedAttachments(archive.pageId, `[${spec.name}] failed raw`, key, error.primary.files);
      console.warn(`[${spec.name}] 取得済み${unpublished ? "未公表" : "失敗"}原本を物理保全: ${archive.pageId}。観測書込なし`);
    }
    throw error;
  }
}
