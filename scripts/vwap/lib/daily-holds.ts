/**
 * VWAP 日足の HOLD 継続台帳 (D1 `vwap_daily_holds`) への記録。
 *
 * 目的: 再取得しても前進しない HOLD 銘柄を ops_check が識別できるようにする。
 * writer はこのモジュールだけ。判定・除外は ops_check (読み取り専用) が行う。
 * 台帳は運用メタデータで、正本は run summary の outcomes (Notion 保管)。
 * 台帳の書込失敗で取込自体は止めない (呼び出し側がログに残して続行する)。
 */
import { assertD1SingleQueryResponse, d1HttpQueryUrl } from "../../../src/shared/db/d1-http-client.js";
import { sharedEnv } from "../../../src/shared/env.js";
import type { IngestCodeOutcome } from "./ingest-guard.js";

export type HoldReasonCode = "session" | "repair";

export const HOLD_UPSERT_SQL = `INSERT INTO vwap_daily_holds
  (code, reason_code, source_latest_bar, first_seen_run, last_seen_run, first_seen_at, last_seen_at, attempts, resolved_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL)
  ON CONFLICT(code) DO UPDATE SET
    reason_code = excluded.reason_code,
    source_latest_bar = excluded.source_latest_bar,
    last_seen_run = excluded.last_seen_run,
    last_seen_at = excluded.last_seen_at,
    attempts = vwap_daily_holds.attempts + 1,
    resolved_at = NULL`;

export const HOLD_RESOLVE_SQL =
  "UPDATE vwap_daily_holds SET resolved_at = ? WHERE code = ? AND resolved_at IS NULL";

export const HOLD_UNRESOLVED_SELECT =
  "SELECT code FROM vwap_daily_holds WHERE resolved_at IS NULL";

/** outcome の失敗理由から HOLD の種別を判定する。HOLD でなければ null。 */
export function classifyHoldReason(reason: string | undefined): HoldReasonCode | null {
  if (reason === undefined) return null;
  if (reason.includes("daily session HOLD:")) return "session";
  if (reason.includes("repair HOLD:")) return "repair";
  return null;
}

export type HoldLedgerUpdate = {
  holds: { code: string; reasonCode: HoldReasonCode; sourceLatestBar: string | null }[];
  resolved: string[];
};

/** run の outcomes から台帳更新分を抽出する (純粋関数)。 */
export function buildHoldLedgerUpdate(
  outcomes: Record<string, IngestCodeOutcome>
): HoldLedgerUpdate {
  const holds: HoldLedgerUpdate["holds"] = [];
  const resolved: string[] = [];
  for (const code of Object.keys(outcomes).sort()) {
    const outcome = outcomes[code];
    if (outcome.status === "written") {
      resolved.push(code);
      continue;
    }
    if (outcome.status !== "error") continue;
    const reasonCode = classifyHoldReason(outcome.reason);
    if (reasonCode === null) continue;
    holds.push({
      code,
      reasonCode,
      sourceLatestBar:
        outcome.latestSourceBar === null ? null : String(outcome.latestSourceBar),
    });
  }
  return { holds, resolved };
}

export type HoldLedgerQuery = (
  sql: string,
  params: (string | number | null)[]
) => Promise<Record<string, unknown>[]>;

/** D1 HTTP へ1文ずつ送る既定の query。応答形が不正なら throw する。 */
export function createHoldLedgerQuery(): HoldLedgerQuery {
  const url = d1HttpQueryUrl();
  const token = sharedEnv.CLOUDFLARE_API_TOKEN();
  return async (sql, params) => {
    const response = await fetch(url, {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sql, params }),
    });
    if (!response.ok) throw new Error("vwap hold ledger D1 request failed");
    return assertD1SingleQueryResponse((await response.json()) as unknown);
  };
}

/**
 * HOLD の upsert と書込成功銘柄の resolve を台帳へ記録する。
 * resolve は未解決の台帳行 (少数) だけを対象にし、全書込銘柄への
 * 無駄な UPDATE は送らない。失敗は throw し、呼び出し側がログに残す。
 */
export async function recordDailyHolds(
  outcomes: Record<string, IngestCodeOutcome>,
  runId: string,
  nowIso: string,
  query: HoldLedgerQuery = createHoldLedgerQuery()
): Promise<{ holds: number; resolved: number }> {
  const update = buildHoldLedgerUpdate(outcomes);
  for (const hold of update.holds) {
    await query(HOLD_UPSERT_SQL, [
      hold.code,
      hold.reasonCode,
      hold.sourceLatestBar,
      runId,
      runId,
      nowIso,
      nowIso,
    ]);
  }
  let resolved = 0;
  if (update.resolved.length > 0) {
    const unresolved = new Set(
      (await query(HOLD_UNRESOLVED_SELECT, [])).map((row) => String(row.code))
    );
    for (const code of update.resolved) {
      if (!unresolved.has(code)) continue;
      await query(HOLD_RESOLVE_SQL, [nowIso, code]);
      resolved++;
    }
  }
  return { holds: update.holds.length, resolved };
}
