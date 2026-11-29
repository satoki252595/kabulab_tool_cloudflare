/**
 * 株式日次同期の失敗分類の台帳 (D1 `stock_sync_failures`) への記録。
 *
 * 失敗の正本は Notion 保管のバッチ JSON (全件・切詰なし)。台帳は
 * ops_check が銘柄ごとの分類を読むための運用メタデータで、記録失敗で
 * 同期結果は変えない (呼び出し側がログに残す)。分類そのものは
 * daily.ts の `categorizeSyncFailure` が正本で、ここは受け取って書くだけ。
 */
import { sql, type SQL } from "drizzle-orm";

export type StockSyncFailureRecord = {
  code: string;
  category: string;
  error: string;
};

type FailureLedgerDb = {
  run(query: SQL): Promise<unknown>;
};

export async function recordStockSyncFailures(
  db: FailureLedgerDb,
  input: {
    tradingDate: string | null;
    runId: string;
    failures: StockSyncFailureRecord[];
    nowIso: string;
  }
): Promise<number> {
  if (input.tradingDate === null || input.failures.length === 0) return 0;
  let recorded = 0;
  const byCode = [...input.failures].sort((a, b) => a.code.localeCompare(b.code));
  for (const failure of byCode) {
    await db.run(sql`
      INSERT INTO stock_sync_failures
        (code, trading_date, category, error, run_id, observed_at)
      VALUES (${failure.code}, ${input.tradingDate}, ${failure.category},
        ${failure.error.slice(0, 300)}, ${input.runId}, ${input.nowIso})
      ON CONFLICT(code, trading_date) DO UPDATE SET
        category = excluded.category,
        error = excluded.error,
        run_id = excluded.run_id,
        observed_at = excluded.observed_at
    `);
    recorded++;
  }
  return recorded;
}
