/**
 * 適時開示 PDF の原本不在の観測台帳 (D1 `ir_pdf_source_absence`) への記録。
 *
 * catchup は未保管文書を毎日再試行するが、原本が取り下げられた文書は
 * 何度試しても 404 のままで、その事実がどこにも残らなかった。ここでは
 * 「両経路で原本が無い」という観測だけを日単位で数えて残す。終端かどうかの
 * 判定は ops_check が行う (読み取り専用)。台帳は運用メタデータで、
 * 記録失敗で取込結果は変えない (呼び出し側がログに残す)。
 */
import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";

/** UTC epoch ms を JST の暦日 (YYYY-MM-DD) にする。 */
export function jstDateString(epochMs: number): string {
  return new Date(epochMs + 9 * 3_600_000).toISOString().slice(0, 10);
}

export async function recordIrPdfAbsences(
  db: Database,
  unavailableKeys: string[],
  archivedKeys: string[],
  nowMs: number
): Promise<{ recorded: number; resolveTargets: number }> {
  const nowIso = new Date(nowMs).toISOString();
  const jstDate = jstDateString(nowMs);
  let recorded = 0;
  for (const tdnetId of [...new Set(unavailableKeys)].sort()) {
    await db.run(sql`
      INSERT INTO ir_pdf_source_absence
        (tdnet_id, first_seen_at, last_seen_at, last_seen_date, observed_days, resolved_at)
      VALUES (${tdnetId}, ${nowIso}, ${nowIso}, ${jstDate}, 1, NULL)
      ON CONFLICT(tdnet_id) DO UPDATE SET
        observed_days = observed_days
          + CASE WHEN last_seen_date <> excluded.last_seen_date THEN 1 ELSE 0 END,
        last_seen_at = excluded.last_seen_at,
        last_seen_date = excluded.last_seen_date,
        resolved_at = NULL
    `);
    recorded++;
  }
  const archived = [...new Set(archivedKeys)].sort();
  if (archived.length > 0) {
    await db.run(sql`
      UPDATE ir_pdf_source_absence SET resolved_at = ${nowIso}
      WHERE resolved_at IS NULL
        AND tdnet_id IN (SELECT value FROM json_each(${JSON.stringify(archived)}))
    `);
  }
  return { recorded, resolveTargets: archived.length };
}
