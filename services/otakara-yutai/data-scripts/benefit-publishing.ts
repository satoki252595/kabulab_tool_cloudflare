/**
 * 優待の行を書き換える CLI (`update-from-disclosures.ts` / `recheck-values.ts`) が共有する、本番への反映手順。
 *
 *   1. 更新前の全列と計画を Notion に保管し、読み戻して一致を確かめる
 *   2. 共有 writer を取り、保管した更新前と今の行が同じことをもう一度確かめる
 *   3. 分野の名前と説明を揃え、会社ごとに 1 送信で書く (更新前と 1 列でも違えば、その会社は何も書かれない)
 *   4. 読み戻して計画どおりか確かめ、更新後も保管してから writer を閉じる
 *
 * 応答が不明なときは writer を開けたまま止め、自動では再送しない。
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gzipSync } from "node:zlib";
import { eq, inArray } from "drizzle-orm";
import { createD1HttpBatchSender } from "../../../src/shared/db/d1-http-client.js";
import { recordPrimaryData, verifyArchivedAttachments } from "../../../src/shared/notion-archive/index.js";
import { currentPublishingWriter, publishingReadOnly, withSharedPublishingWriter } from "../../../scripts/mechanical-publishing/shared-writer.js";
import { yutaiBenefits, yutaiGenres } from "../src/db/schema.js";
import { applyAtomicBatches, snapshotStockPreimages, type StockBatch, type StockPreimage } from "./atomic-apply.js";
import { syncGenres } from "./genres.js";
import { fetchYieldInputs } from "./recompute-yields.js";
import type { YutaiFullImportDb } from "./yutai-full-import.js";

/** D1 の bind 上限 (100/文) に収める IN リストの長さ。 */
export const ID_CHUNK = 80;

export const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const chunks = <T>(values: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(values.length / ID_CHUNK) }, (_, i) => values.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK));

/** 対象の銘柄の、今の優待行 (全列)。反映の前後の比較にも使う。 */
export async function loadBenefits(db: YutaiFullImportDb, stockIds: readonly number[]) {
  const rows = [];
  for (const ids of chunks(stockIds)) {
    rows.push(...await db.select({ row: yutaiBenefits, genre: yutaiGenres.slug }).from(yutaiBenefits)
      .innerJoin(yutaiGenres, eq(yutaiGenres.id, yutaiBenefits.genreId)).where(inArray(yutaiBenefits.stockId, ids)));
  }
  return rows.map(({ row, genre }) => ({ ...row, genre })).sort((a, b) => a.id - b.id);
}

/** `loadBenefits` の1行。 */
export type BenefitRecord = Awaited<ReturnType<typeof loadBenefits>>[number];

/** 反映する1回分の仕事。 */
export type BenefitPublishingJob = {
  /** 共有 writer の予約に残す種類。 */
  kind: "disclosure-update-v1" | "value-recheck-v1";
  /** Notion の保管キーの先頭。 */
  archiveKey: string;
  /** Notion に残す出典の説明。 */
  source: string;
  contractVersion: string;
  /** 手元の控えを置く、コミットされない場所。 */
  dir: string;
  /** 実行を見分ける番号の先頭 (作業日)。 */
  asOf: string;
  /** 保管する入力。更新前の行と計画を必ず含める。 */
  input: { before: readonly BenefitRecord[]; plans: readonly unknown[] } & Record<string, unknown>;
  stockIds: readonly number[];
  /** 計画を作ったときの前提が今も同じか。違えば throw する。 */
  assertUnchanged: () => Promise<void>;
  buildBatches: (preimages: ReadonlyMap<number, StockPreimage>) => Promise<StockBatch[]>;
  /** 反映後の行が計画どおりか。違えば throw する。 */
  assertPost: (after: readonly BenefitRecord[]) => void;
  /** 完了の記録に残す件数。 */
  counts: Record<string, number>;
};

/** 実体を Notion に保管し、読み戻して一致を確かめる。 */
async function archive(job: BenefitPublishingJob, runId: string, phase: "input" | "post", value: unknown): Promise<string> {
  const json = JSON.stringify(value), bytes = Uint8Array.from(gzipSync(json)), key = `${job.archiveKey}-${runId}-${phase}`;
  const files = [{ filename: `${key}.json.gz`, bytes, contentType: "application/gzip" }];
  const saved = await recordPrimaryData({ service: "otakara-yutai", key, source: `${job.source} (${phase})`,
    metadata: { runId, phase, contractVersion: job.contractVersion, jsonSha256: sha256(json) }, files, force: false });
  if (saved.outcome !== "recorded" || saved.fileTooLarge) throw new Error("更新の原本が Notion に新しく保管できなかったため止めます");
  await verifyArchivedAttachments(saved.pageId, files, job.source);
  return saved.pageId;
}

/** 計画を本番へ反映する。手順はファイル先頭の説明のとおり。 */
export async function publishBenefitChanges(db: YutaiFullImportDb, job: BenefitPublishingJob): Promise<void> {
  await job.assertUnchanged();
  const { before } = job.input, runId = `${job.asOf}-${sha256(JSON.stringify(job.input)).slice(0, 12)}`;
  const saveLocal = (name: string, value: unknown) => {
    mkdirSync(join(job.dir, "applied", runId), { recursive: true, mode: 0o700 });
    writeFileSync(join(job.dir, "applied", runId, name), `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  };
  saveLocal("input.json", job.input);
  const inputPageId = await archive(job, runId, "input", job.input);
  console.info(`原本と更新前を保管しました: ${inputPageId}`);
  await withSharedPublishingWriter(async () => {
    const writer = currentPublishingWriter();
    if (writer === undefined) throw new Error("共有 writer がありません");
    const batches = await publishingReadOnly(async () => {
      await job.assertUnchanged();
      if (!isDeepStrictEqual(await loadBenefits(db, job.stockIds), before)) throw new Error("保管した更新前と今の行が違います");
      return job.buildBatches(snapshotStockPreimages(await fetchYieldInputs(db, job.stockIds), job.stockIds));
    });
    const publication = await writer.reserve("yutai-source-import", { kind: job.kind, runId }, JSON.stringify({ runId, inputPageId, plans: job.input.plans }));
    await syncGenres(db);
    await applyAtomicBatches(createD1HttpBatchSender(), batches);
    const after = await publishingReadOnly(() => loadBenefits(db, job.stockIds));
    saveLocal("post.json", after);
    job.assertPost(after);
    const postPageId = await archive(job, runId, "post", after);
    await publication.complete({ inputPageId, postPageId, postSha256: sha256(JSON.stringify(after)), stocks: job.stockIds.length, ...job.counts });
  });
  console.info("反映しました。続けて pnpm sync:monthly:core で利回り・権利月・分野を作り直してください。");
}
