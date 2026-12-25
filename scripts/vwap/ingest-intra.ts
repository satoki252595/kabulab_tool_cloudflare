import "dotenv/config";
// 全銘柄の5分足を取得→既存とマージ→保持期間で剪定→ R2 intra/{code}.json（1ファイル）
// 配信はWorker素通し1回で済み低遅延。剪定はここに内包（別スクリプト不要）。
// 取得範囲は INTRA_RANGE / --range で指定 (既定 5d=日次トップアップ)。Yahoo は 5分足を
// 最大 60d まで提供するので、初回は INTRA_RANGE=60d でバックフィルし、以後 5d で延伸。
// 実行: npx tsx scripts/ingest-intra.ts [--codes=...] [--limit=N] [--range=60d]   KEEP_DAYS=365
import { fileURLToPath } from "node:url";
import { fetchBars5m, fetchBars5mWindow, describeIntraSource, YahooIntraSourceUnavailableError, YahooRawTooLargeError, MAX_YAHOO_RAW_BYTES, type YahooRawCapture } from "../../src/shared/yahoo/client.js";
import { r2GetVersion, r2Put, confirmUnknownPricePut, mapLimit, sleep, retry, beginR2PutDiagRun, logR2PutRunSummary, noteR2PutFatal, R2PutRejectedError, R2PutUnknownError, type PricePutReadback } from "./lib/r2.js";
import { assertCodesInUniverse, loadCodes, rotateCodesForDate, arg } from "./lib/codes.js";
import { sharedEnv } from "../../src/shared/env.js";
import { archiveSummaryOrFatal, assertSavedIntraShape, bodyPin, buildIngestSummary, findInvalidBars, mergeIntraBars, reportToleratedErrors, resolveExitCode, resolveRunId, retainIntraSourceStatus, sanitizeLogText, shouldSkipPut, toleratedErrorCount, universePin, writeSummaryLocal, type IngestCodeOutcome, type SavedIntra } from "./lib/ingest-guard.js";
import { recordPrimaryData } from "../../src/shared/notion-archive/index.js";
import { archiveYahooRawBatch, type YahooRawAttempt, type YahooRawMissing } from "../../src/shared/yahoo/raw-custody.js";
import { proveIntraRecoveryCapture, resolveIntraRecoveryWindow, type IntraRecoveryProof } from "./lib/intra-recovery.js";
import { scheduledVwapGuard } from "./lib/scheduled-window.js";
import { jstDateSec, type IntraSourceStatus } from "../../src/shared/vwap/proof.js";
import { notionStats } from "../../src/shared/notion-archive/client.js";
import { ScheduledSourceDeadlineError } from "../../src/shared/scheduled-admission.js";
import { createStockYahooDirectTransport } from "../sync/yahoo-direct.js";
import { YahooSharedCooldownError } from "../../src/shared/yahoo/shared-cooldown.js";

export async function main() {
  const startedAt = new Date().toISOString();
  const runId = resolveRunId();
  const directArgs = process.argv.slice(2).filter(value => value === "--yahoo-direct" || value.startsWith("--yahoo-direct="));
  if (directArgs.length > 0 && (directArgs.length !== 1 || directArgs[0] !== "--yahoo-direct" ||
      !/^\d+\.\d+$/.test(runId) || sharedEnv.BATCH_JOB_STARTED_AT() === undefined)) {
    throw new Error("--yahoo-directはjob開始時計のあるActions VWAPだけで指定してください");
  }
  const only = arg("codes"), maxStartSeconds = arg("max-start-seconds");
  if (maxStartSeconds !== undefined && (!only || only.split(",").length > 100 ||
      new Set(only.split(",")).size !== only.split(",").length || arg("limit") !== undefined)) {
    throw new Error("有限5分足は重複のない1〜100コードを明示し、limitを併用しないでください");
  }
  const schedule = scheduledVwapGuard({ plannedDate: arg("scheduled-date"), runId, phase: "intra", maxStartSeconds,
    jobStartedAt: sharedEnv.BATCH_JOB_STARTED_AT() });
  let fatal = false;
  const restore = schedule.installDeadline();
  try {
  try { beginR2PutDiagRun(); } catch { /* 計測だけ */ }
  schedule.assertSource();
  const transport = directArgs.length === 1 ? createStockYahooDirectTransport() : undefined;
  if (transport !== undefined) console.info("[vwap-intra] Yahoo transport=node-direct shared-cooldown=D1");
  // knob は main 内で型付き取得する (未設定・不正値は final catch で exit 2)。
  // 通常値は vwap-ingest.yml・.env.example で明示宣言。黙示既定なし。
  const { delayMs: DELAY, keepDays: KEEP_DAYS } = sharedEnv.vwapKnobs();
  // 5分足の取得範囲。通常値は INTRA_RANGE 明示宣言、CLI --range で上書き可。
  // Yahoo の 5m 上限は 60d。未知値は弾く (ルール2: 黙って既定に倒さない)。
  // どちらも無ければ必須エラー (未設定フォールバックなし)。
  const rangeArg = arg("range");
  const limit = arg("limit");
  const sourceWindow = resolveIntraRecoveryWindow({ from: arg("from"), toExclusive: arg("to-exclusive"),
    codes: only, range: rangeArg, limit, now: new Date().toISOString() });
  const RANGE = sourceWindow === null ? rangeArg ?? sharedEnv.VWAP_INTRA_RANGE() :
    `period1=${sourceWindow.period1};period2=${sourceWindow.period2}`;
  if (sourceWindow === null && !/^([1-9]|[1-5][0-9]|60)d$/.test(RANGE)) {
    throw new Error("INTRA_RANGE/--range は 1d〜60d で指定してください");
  }
  const universe = await loadCodes();
  if (only) assertCodesInUniverse(only.split(","), universe);
  let codes = only ? only.split(",") : universe;
  if (limit) codes = codes.slice(0, Number(limit));
  // 定時の全母集団runだけ開始位置を予定日で回転 (fatal途中停止の尾部飢餓対策 #674。日足と同基準)。
  const scheduledDate = arg("scheduled-date");
  if (!only && !limit && scheduledDate !== undefined) {
    codes = rotateCodesForDate(codes, scheduledDate);
    console.info(JSON.stringify({ codeRotation: { date: scheduledDate, first: codes[0], size: codes.length } }));
  }

  const cutoffTs = Math.floor(Date.now() / 1000) - KEEP_DAYS * 86400;
  const CONC = 1; // Yahoo取得は環境変数によらず直列。実HTTP間隔は共有clientで制御。
  let written = 0, empty = 0, errors = 0, rateLimited = 0, invalid = 0, skipped = 0, done = 0;
  let consecRL = 0, aborted = false;
  const noteFatal = (site: string, reason: unknown): void => {
    try { noteR2PutFatal(site, reason); } catch { /* 計測だけ */ }
  };
  let sourceStopped = false;
  const sourceAllowed = () => {
    try { schedule.assertSource(); return true; }
    catch (error) {
      if (!(error instanceof ScheduledSourceDeadlineError)) throw error;
      sourceStopped = true;
      return false;
    }
  };
  let rawCustodyError: unknown;
  let putBarrier: Promise<void> = Promise.resolve();
  const unknownCodes: string[] = [];
  const rejectedCodes: string[] = [];
  const outcomes: Record<string, IngestCodeOutcome> = {};
  const sourceStatuses: Record<string, IntraSourceStatus> = {};
  const lastValidDates: Record<string, string | null> = {};
  const sourceProofs: Record<string, IntraRecoveryProof> = {};
  // R2 fault (PUT unknown/rejected・GET fault) は新規作業を止める。
  // inflight は止めず settle させ正直計数する (取消成功の仮定なし)。
  const stopNewWork = (code: string, why: unknown) => {
    if (!fatal) {
      fatal = true;
      noteFatal("ingest-intra.ts:stopNewWork", why);
      // 生 SDK cause (URL 等) を出さず sanitized のみ。
      const text = why instanceof Error ? `${why.name}: ${why.message}` : String(why);
      console.error(`  ${code}: R2 fault のため新規作業を停止します: ${sanitizeLogText(text).slice(0, 200)}`);
    }
  };
  for (let offset = 0; offset < codes.length && !aborted && !fatal && !sourceStopped;) {
    if (!sourceAllowed()) break;
    const batchStart = offset;
    let rawBytes = 0;
    const captures: YahooRawAttempt[] = [];
    const missing: YahooRawMissing[] = [];
    const writes: Array<() => Promise<void>> = [];
    // ponytail: 最大30銘柄まで先行取得し、Notion呼出しを減らす (PUT unknown検知前の取得済が最大30)。
    for (let wave = 0; wave < 30 && offset < codes.length && !aborted && !fatal &&
      offset - batchStart < 30 && rawBytes < MAX_YAHOO_RAW_BYTES && !sourceStopped; wave++) {
      const waveCodes = codes.slice(offset, offset + Math.min(CONC, 30 - (offset - batchStart)));
      offset += waveCodes.length;
      const captureStart = captures.length;
      const settled = await Promise.allSettled(waveCodes.map(async (code) => {
        if (aborted || fatal) return;                        // ブロック/故障検知後は残りを叩かない
        await sleep(DELAY);
        if (aborted || fatal) return;                        // delay 後に再確認してから source へ
        if (!sourceAllowed()) return;
        done++;
        // 途中で timeout kill されても進捗が分かるよう定期的に出す(60d バックフィルは長時間)。
        if (done % 500 === 0) console.info(JSON.stringify({ progress: done, total: codes.length, range: RANGE, written, empty, errors, rateLimited }));
        let fresh: Awaited<ReturnType<typeof fetchBars5m>>;
        let attempt = 0;
        let sourceCapture: YahooRawCapture | undefined;
        let sourceMissing = false;
        try {
          fresh = await retry(async () => {
            if (fatal || aborted) throw new Error("新規Yahoo取得はraw/R2 faultまたはABORTで停止済みです");
            schedule.assertSource();
            attempt++;
            let captured = false;
            try {
              let rawCapture: YahooRawCapture | undefined;
              const options = {
                transport,
                beforeRequest: schedule.assertSource,
                onRaw: (capture: YahooRawCapture) => {
                  captures.push({ api: "intra", attempt, capture });
                  rawCapture = capture;
                  sourceCapture = capture;
                  captured = true;
                  if (capture.symbol !== `${code}.T`) {
                    fatal = true;
                    const mismatch = new Error("Yahoo5分足の原本captureと要求銘柄が一致しません (raw custody STOP)");
                    noteFatal("ingest-intra.ts:symbolMismatch", mismatch);
                    throw mismatch;
                  }
                },
              };
              const bars = sourceWindow === null ? await fetchBars5m(`${code}.T`, RANGE, options) :
                await fetchBars5mWindow(`${code}.T`, sourceWindow, options);
              if (!captured) {
                fatal = true;
                const missingCapture = new Error("Yahoo5分足が返りましたが原HTTP本文captureがありません (raw custody STOP)");
                noteFatal("ingest-intra.ts:missingCapture", missingCapture);
                throw missingCapture;
              }
              if (sourceWindow !== null) {
                try {
                  sourceProofs[code] = proveIntraRecoveryCapture(rawCapture!, sourceWindow, `${code}.T`);
                  if (bars.length === 0) throw new Error("5分足明示回復: 全raw行の解析後に採用barがなく回復未成立です");
                } catch (error) { fatal = true; noteFatal("ingest-intra.ts:recoveryProof", error); throw error; }
              }
              return bars;
            } catch (e) {
              if (e instanceof YahooRawTooLargeError || e instanceof YahooSharedCooldownError) { fatal = true; noteFatal("ingest-intra.ts:sourceFatal", e); }
              if (!captured) missing.push({ api: "intra", symbol: `${code}.T`, attempt,
                error: sanitizeLogText(e instanceof Error ? e.message : String(e)), failedAt: new Date().toISOString() });
              throw e;
            }
          }, 1, 1000, error => !fatal && !aborted && !(error instanceof ScheduledSourceDeadlineError));
        } catch (e) {
          if (e instanceof ScheduledSourceDeadlineError) {
            sourceStopped = true;
            outcomes[code] = { status: "notStarted", latestSourceBar: null, bodySha: null };
            return;
          }
          // 429/503の初回で全体を中断する。期限や連続数に関係なく同run再取得なし。
          if ((e as { name?: string })?.name === "YahooRateLimitError") {
            rateLimited++; consecRL++;
            outcomes[code] = { status: "error", latestSourceBar: null, bodySha: null };
            const retryAt = (e as { retryAtMs?: number | null }).retryAtMs;
            if (!aborted) {
              aborted = true;
              console.error(`[abort] Yahoo 429/503 のため新規取得を停止します (retry-at-ms=${retryAt}, consecutive=${consecRL})。取得済原文を保管して終了します。`);
            }
            return;
          }
          errors++; if (errors <= 5) console.error(`  ${code}: ${e}`);
          if (!(e instanceof YahooIntraSourceUnavailableError) || sourceWindow !== null) {
            outcomes[code] = { status: "error", latestSourceBar: null, bodySha: null };
            return;
          }
          // 既知の全NULL応答だけ、原本保管後に取得状況をCASする。旧barsは変更しない。
          fresh = [];
          sourceMissing = true;
        }
        if (sourceCapture === undefined) throw new Error("5分足の診断に原応答captureがありません");
        sourceStatuses[code] = await describeIntraSource(sourceCapture, fresh);
        consecRL = 0;                                        // 成功で連続カウントをリセット
        if (aborted || fatal) return;                        // source await 中に counterpart が fatal 化しうる
        // R2 GET fault は fatal。null は明示 NoSuchKey の正常 bootstrap のみ。
        let existing: string | null;
        let observedVersion: string | null;
        try {
          const current = await r2GetVersion(`intra/${code}.json`, schedule.ioOptions);
          existing = current === null ? null : current.body;
          observedVersion = current === null ? null : current.etag;
        } catch (e) {
          // GET fault は typed family のみ記録する (生 SDK cause を出さない)。
          const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
          errors++; if (errors <= 5) console.error(`  ${code}: ${sanitizeLogText(text).slice(0, 200)}`);
          outcomes[code] = { status: "error", latestSourceBar: null, bodySha: null };
          stopNewWork(code, text);
          return;
        }
        // 既存は empty 判定より先に検証する。source empty でも腐敗を見逃さない。
        // 空文字列は bootstrap ではなく腐敗 (=== null 判定。truthiness 禁止)。
        let old: SavedIntra | null = null;
        if (existing !== null) {
          try {
            old = assertSavedIntraShape(existing, `intra/${code}.json`, code);
          } catch (e) {
            errors++; if (errors <= 5) console.error(`  ${code}: ${e}`);
            outcomes[code] = { status: "error", latestSourceBar: null, bodySha: null };
            return;
          }
        }
        if (!fresh.length && !sourceMissing) empty++;
        // 実応答の最新 source ts (実秒の最大)。完了取引日の推定はしない。
        let latest: number | null = null;
        for (const b of fresh) if (latest === null || b.ts > latest) latest = b.ts;
        // 保存前 invalid-price STOP: 壊れた実値は書かず数える (欠落と混同しない)。
        const bad = findInvalidBars(fresh);
        if (bad.length > 0) {
          invalid++;
          if (invalid <= 5) console.error(`  ${code}: invalid bars ${JSON.stringify(bad.slice(0, 3))}`);
          outcomes[code] = { status: "error", latestSourceBar: latest, bodySha: null };
          return;
        }
        const bars = fresh.length === 0 && old !== null ? old.bars : mergeIntraBars(old, fresh, cutoffTs);
        const lastTs = bars.reduce<number | null>((last, b) => last === null || (b.ts as number) > last ? b.ts as number : last, null);
        lastValidDates[code] = lastTs === null ? null : jstDateSec(lastTs);
        // same-cached-input 2回目は内容同一で PUT skip (updated 不変)。
        // keep 剪定で集合が変われば内容が変わるため PUT する。
        // 比較対象は保存 object そのもの (Sol HOLD1: code/bars/splits 抜粋禁止)。
        const payload = { code, updated: new Date().toISOString(), bars, sourceStatus: retainIntraSourceStatus(old, bars, sourceStatuses[code]) };
        const payloadJson = JSON.stringify(payload);
        if (shouldSkipPut(existing, payload)) {
          skipped++;
          // skip の pin は standing の既存 bytes (新規 timestamp 付き payload ではない)。
          outcomes[code] = { status: sourceMissing ? "error" : "skipped", latestSourceBar: latest, bodySha: existing === null ? null : bodyPin(existing) };
          return;
        }
        if (aborted || fatal) {
          // prepared だが send 前に停止。未送信として記録する。
          outcomes[code] = { status: "notStarted", latestSourceBar: latest, bodySha: null };
          return;
        }
        outcomes[code] = { status: "notStarted", latestSourceBar: latest, bodySha: null };
        writes.push(async () => {
          for (;;) {
            const barrier = putBarrier;
            await barrier;
            if (aborted || fatal) return;
            if (barrier === putBarrier) break;
          }
          let putReadback: PricePutReadback | undefined;
          try {
            schedule.assertActive();
            putReadback = await r2Put(`intra/${code}.json`, payloadJson, observedVersion, undefined, schedule.ioOptions)
              .then(() => undefined, error => {
                const confirmation = confirmUnknownPricePut(error, `intra/${code}.json`, payloadJson, undefined, schedule.assertActive, schedule.ioOptions);
                // 他の開始済みPUTはsettleさせ、未確定中の次PUTはbarrierで止める。
                putBarrier = Promise.all([putBarrier, confirmation]).then(() => {}, (reason) => { fatal = true; noteFatal("ingest-intra.ts:putBarrier", reason); });
                return confirmation;
              });
          } catch (e) {
            // PUT fault は全件 fatal。区別は正直計数する (unknown/rejected/想定外)。
            if (e instanceof R2PutUnknownError) {
              unknownCodes.push(code);
              outcomes[code] = { status: "unknown", latestSourceBar: latest, bodySha: bodyPin(payloadJson) };
            } else if (e instanceof R2PutRejectedError) {
              rejectedCodes.push(code);
              outcomes[code] = { status: "error", latestSourceBar: latest, bodySha: bodyPin(payloadJson) };
            } else {
              const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
              errors++; if (errors <= 5) console.error(`  ${code}: ${sanitizeLogText(text).slice(0, 200)}`);
              outcomes[code] = { status: "error", latestSourceBar: latest, bodySha: bodyPin(payloadJson) };
            }
            stopNewWork(code, e instanceof Error ? e.message : String(e));
            return;
          }
          written++;
          outcomes[code] = { status: sourceMissing ? "error" : "written", latestSourceBar: latest, bodySha: bodyPin(payloadJson) };
          if (putReadback !== undefined) {
            outcomes[code].putReadback = putReadback;
            console.info(JSON.stringify({ r2PriceWrite: "readback-confirmed", code, putAcknowledgement: "unknown", bodySha256: putReadback.bodySha256 }));
          }
        });
      }));
      for (let i = captureStart; i < captures.length; i++) rawBytes += captures[i].capture.bytes.length;
      if (settled.some((r) => r.status === "rejected")) {
        fatal = true;
        noteFatal("ingest-intra.ts:prepareRejected", "intra prepare rejected");
        console.error("intra prepare が想定外に中断しました。取得済原本を保管してSTOPします");
      }
    }
    try {
      if (captures.length > 0 || missing.length > 0) {
        const raw = await archiveYahooRawBatch({ service: "vwap-analysis", runId,
          stage: `vwap-intra-${batchStart}`, captures, missing });
        console.info(JSON.stringify({ rawCustody: "intra", pages: raw.pages.length,
          rawBytes: raw.rawBytes, compressedBytes: raw.compressedBytes }));
      }
    } catch (e) {
      fatal = true;
      noteFatal("ingest-intra.ts:rawCustody", e);
      rawCustodyError = e;
      console.error(`intra raw custody STOP: ${sanitizeLogText(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
    // 全batchの原本照合後、異なるR2 keyだけ最大2件。Yahoo取得のCONC=1とは分離する。
    await mapLimit(writes, 2, async (write) => write());
  }
  // 未着手の全件 accounting。prepared-but-stopped は上で latest 付き notStarted。
  for (const code of codes) {
    outcomes[code] ??= { status: "notStarted", latestSourceBar: null, bodySha: null };
    if (sourceStatuses[code] !== undefined) outcomes[code].sourceStatus = sourceStatuses[code];
    if (Object.hasOwn(lastValidDates, code)) outcomes[code].lastValidDate = lastValidDates[code];
    if (sourceProofs[code] !== undefined) outcomes[code].sourceWindowProof = sourceProofs[code];
  }
  const sortedOutcomes: Record<string, IngestCodeOutcome> = {};
  for (const k of Object.keys(outcomes).sort()) sortedOutcomes[k] = outcomes[k];
  const finishedAt = new Date().toISOString();
  const unknown = [...unknownCodes].sort();
  const rejected = [...rejectedCodes].sort();
  console.info(JSON.stringify({ codes: codes.length, range: RANGE, written, skipped, empty, errors, invalid, rateLimited, keepDays: KEEP_DAYS, aborted, fatal, unknown: unknown.length, rejected: rejected.length }));
  // run 粒度バッチ保管 (per-stock 鏡像は作らない)。通常 intra に必須接続。
  // 保管失敗は fatal exit 2 にする (未保管の成功なし)。
  const summary = buildIngestSummary({ kind: "intra", range: RANGE, ...(sourceWindow === null ? {} : { sourceWindow }), runId, codes: codes.length, written, skipped, empty, errors, invalid, rateLimited, keepDays: KEEP_DAYS, aborted: aborted || sourceStopped, startedAt, finishedAt, unknown, rejected, universe: universePin(codes), outcomes: sortedOutcomes });
  if (schedule.admission !== null) {
    summary.metadata.scheduledWindow = schedule.admission;
    const body = JSON.parse(new TextDecoder().decode(summary.files[0].bytes));
    summary.files[0].bytes = new TextEncoder().encode(JSON.stringify({ ...body, scheduledWindow: schedule.admission }));
  }
  if (schedule.startBudget !== undefined) {
    summary.metadata.finiteStartBudget = schedule.startBudget;
    const body = JSON.parse(new TextDecoder().decode(summary.files[0].bytes));
    summary.files[0].bytes = new TextEncoder().encode(JSON.stringify({ ...body, finiteStartBudget: schedule.startBudget }));
  }
  const local = writeSummaryLocal(summary);
  if (!local.ok) {
    console.error(JSON.stringify({ archive: "local-failed", key: summary.key, reason: local.reason }));
    process.exitCode = 2;
    return;
  }
  console.info(JSON.stringify({ archive: "local", key: summary.key, path: local.path }));
  console.info(JSON.stringify({ archive: "recording", key: summary.key }));
  const archived = await archiveSummaryOrFatal(() => recordPrimaryData({ ...summary, force: false }), rawCustodyError);
  if (archived.code === 2) {
    console.error(JSON.stringify({ archive: "failed", key: summary.key, local: local.path, reason: archived.reason }));
    process.exitCode = 2;
    return;
  }
  console.info(JSON.stringify({ archive: "recorded", key: summary.key }));
  try { schedule.assertActive(); } catch (e) {
    console.error(sanitizeLogText(e instanceof Error ? e.message : String(e)));
    process.exitCode = 2;
    return;
  }
  // invalid/rateLimited と、対象の 1% を超える errors があれば非0終了 (銘柄 PUT0 は上で確定済み)。
  // R2 fault (fatal) は 2。
  const exitCounts = { aborted: aborted || sourceStopped, fatalUnknown: fatal, errors, invalid, rateLimited, totalCodes: codes.length };
  // 1% 以下の取得失敗は成功扱い。件数は GITHUB_OUTPUT へ出し、workflow が Issue へ残す。
  reportToleratedErrors("intra", toleratedErrorCount(exitCounts), codes.length, () => sharedEnv.GITHUB_OUTPUT());
  process.exitCode = resolveExitCode(exitCounts);
  } finally {
    try { logR2PutRunSummary(fatal); } catch { /* 計測だけ */ }
    restore();
  }
}
// loadCodes/config 等の想定外失敗は exit 2。sanitized 1 行のみ、再試行なし。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // 未解決PromiseだけではNodeは生存しない。summaryまで完了する前の終了は失敗。
  process.exitCode = 2;
  try {
    await main();
  } catch (e: unknown) {
    console.error(`ingest-intra fatal: ${sanitizeLogText(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300)}`);
    process.exitCode = 2;
  } finally {
    console.info(JSON.stringify({ notionStats: notionStats(), phase: "vwap-intra" }));
  }
}
