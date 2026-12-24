// JPX 信用残高 (日次 mtall PDF) → Notion 一次データ保管 → R2 保存。
// 一覧に残る 5 営業日分を毎回見て、保存していない日と、訂正版 (`_01`) が出た日も取り込む。
// 5 営業日を過ぎて一覧から消えた日は、人が保存した Internet Archive の写しを
// `--capture=<ファイル>,<写しの URL>` で渡す。前後に保存した日と前日比が全銘柄で合うときだけ使う。
// 週次版は公表廃止のため通常取込では使わない (旧 R2 オブジェクトは残すが読まない)。
import "dotenv/config";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  listPageFiles,
  recordPrimaryData,
} from "../../src/shared/notion-archive/index.js";
import {
  archivedDailyMarginSource,
  dailyMarginArchiveInput,
  dailyMarginFromBytes,
  fetchDailyMargin,
  listDailyMarginSources,
  type DailyMarginSource,
  type MarginDailyData,
} from "../../services/vwap-analysis/lib/margin.js";
import {
  marginChainMismatches,
  validateDailyMarginSnapshot,
  type MarginDailySnapshot,
} from "../../services/vwap-analysis/lib/margin-daily.js";
import { r2GetVersion, r2Put } from "./lib/r2.js";
import { sanitizeLogText } from "./lib/ingest-guard.js";
import { installScheduledDeadline, nativeJobExecutionWindow, parseScheduledAt, scheduledMarginWindow, ScheduledSourceDeadlineError } from "../../src/shared/scheduled-admission.js";
import { sharedEnv } from "../../src/shared/env.js";

export { scheduledMarginWindow };

function marginDeadline(argv: readonly string[]) {
  const args = argv.filter(arg => arg.startsWith("--scheduled-date="));
  if (args.length > 1) throw new Error("信用残の予定日が重複しています");
  if (args.length === 0) {
    const budget = nativeJobExecutionWindow(Date.now(), sharedEnv.BATCH_JOB_STARTED_AT(), 360, 10);
    const assertActive = () => {
      if (budget !== undefined && Date.now() >= budget.deadline) throw new Error("信用残のnative原本閉鎖期限です（未完）");
    };
    const assertSource = () => {
      assertActive();
      if (budget !== undefined && Date.now() >= budget.sourceDeadline)
        throw new ScheduledSourceDeadlineError("信用残の新規取得予算がありません（原本閉鎖へ移行）");
    };
    assertSource();
    return { assertActive, assertSource, restore: budget === undefined ? () => {} : installScheduledDeadline(budget.deadline),
      readOptions: budget === undefined ? undefined : { singleAttempt: true, beforeAttempt: assertActive,
        abortSignal: AbortSignal.timeout(budget.deadline - Date.now()) } };
  }
  if (parseDateArg(argv) !== undefined) throw new Error("定時信用残で手動基準日は指定できません");
  const atArgs = argv.filter(arg => arg.startsWith("--scheduled-at="));
  if (atArgs.length !== 1) throw new Error("scheduled_atが無いかUTC時刻として不正です");
  const admittedAt = parseScheduledAt(atArgs[0].slice("--scheduled-at=".length));
  const window = scheduledMarginWindow(args[0].slice(17));
  if (new Date(admittedAt).toISOString().slice(0, 10) !== args[0].slice(17)) {
    throw new Error("scheduled_atの日付が予定日と一致しません");
  }
  if (admittedAt > Date.now()) throw new Error("予定時刻が未来です");
  if (admittedAt < window.start || admittedAt > window.latestStart) throw new Error("信用残の開始は予定日17:00〜17:10 JSTです（取得前停止）");
  const assertActive = () => {
    if (Date.now() < admittedAt || Date.now() >= window.deadline) throw new Error("信用残の17:30 JST新規IO期限です");
  };
  assertActive();
  const nativeFetch = globalThis.fetch, signal = AbortSignal.timeout(window.deadline - Date.now());
  const guarded: typeof fetch = (input, init) => {
    assertActive();
    const original = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
    return nativeFetch(input, { ...init, signal: original ? AbortSignal.any([original, signal]) : signal });
  };
  globalThis.fetch = guarded;
  return { assertActive, assertSource() {
    assertActive();
    if (Date.now() >= window.sourceDeadline) throw new Error("信用残の17:20 JST新規取得期限です（原本閉鎖へ移行）");
  }, restore() { if (globalThis.fetch === guarded) globalThis.fetch = nativeFetch; },
    readOptions: { singleAttempt: true, beforeAttempt: assertActive, abortSignal: signal } };
}

/** `--date=YYYYMMDD` (基準日) をパースする純関数。未指定なら undefined (最新)。 */
export function parseDateArg(argv: readonly string[]): string | undefined {
  const arg = argv.find((a) => a.startsWith("--date="));
  if (arg === undefined) return undefined;
  const value = arg.slice("--date=".length);
  if (!/^\d{8}$/.test(value)) {
    throw new Error(`margin --date の形式が不正です (YYYYMMDD): ${value}`);
  }
  return value;
}

/**
 * 基準日リスト (`margin/dates.json`) へ今回分を追加する純関数。
 * 形式不正の日付が混ざっていたら throw する (黙って落とさない)。
 */
export function mergeDailyMarginDates(saved: readonly string[], current: string): string[] {
  const fmt = /^\d{4}-\d{2}-\d{2}$/;
  if (!fmt.test(current)) throw new Error(`margin 基準日の形式が不正です (YYYY-MM-DD): ${current}`);
  for (const d of saved) {
    if (!fmt.test(d)) throw new Error(`margin dates.json の日付形式が不正です (YYYY-MM-DD): ${d}`);
  }
  return [...new Set([...saved, current])].sort();
}

/**
 * 保管済み PDF 実体の fullDL 検証 (first/再入共通)。
 * 既存 shared (listPageFiles) を reuse し、Files 添付が今回期待の 1 件
 * (Notion-hosted・同名) と exact 一致することを要求してから実体を落とし、
 * バイト数・SHA256 が今回取得分と一致しなければ throw する。
 * 再入時はこの検証が安全 skip の根拠になる (無限 force/reupload はしない)。
 * 過去に metadata-only で残った保管もここで STOP する (添付なし)。
 * 複数添付・外部リンク・不正添付は STOP する (先頭 1 件だけ見て通さない)。
 */
export async function verifyCustodyEntity(
  pageId: string,
  filename: string,
  expected: Uint8Array,
  expectedSha256: string
): Promise<void> {
  const refs = await listPageFiles(pageId, "Files");
  if (refs.length !== 1) {
    throw new Error(
      `margin custody 添付数が異常です: page=${pageId} の Files が ${refs.length} 件 (1 件であるべき) のため STOP`
    );
  }
  const ref = refs[0] as { name: string; url: string; kind: "file" | "external" };
  if (ref.kind !== "file") {
    throw new Error(`margin custody 外部添付のため STOP します: page=${pageId} name=${ref.name}`);
  }
  if (ref.name !== filename) {
    throw new Error(`margin custody 添付不一致: 期待=${filename} 実際=${ref.name} (page=${pageId})`);
  }
  const buf = await (await fetch(ref.url)).arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.byteLength !== expected.byteLength) {
    throw new Error(
      `margin custody サイズ不一致: 期待=${expected.byteLength} 実際=${bytes.byteLength} (page=${pageId})`
    );
  }
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== expectedSha256) {
    throw new Error(`margin custody SHA 不一致: 期待=${expectedSha256} 実際=${sha} (page=${pageId})`);
  }
}

/**
 * PUT 計画の純関数。同値スナップショット + 同値 index は PUT0
 * (祝日の同原本再入)。部分一致は差分だけ PUT する。
 */
export function planDailyMarginPuts(
  existingSnapshot: string | null,
  snapshotJson: string,
  saved: readonly string[],
  merged: readonly string[]
): { putSnapshot: boolean; putDates: boolean } {
  return {
    putSnapshot: existingSnapshot !== snapshotJson,
    putDates: JSON.stringify(saved) !== JSON.stringify(merged),
  };
}

type MarginGuard = ReturnType<typeof marginDeadline>;

/** 保存済みの基準日リスト (`margin/dates.json`)。形が違えば、何も取得・保存しないうちに止める。 */
async function readMarginDates(guard: MarginGuard): Promise<{ etag: string | null; dates: string[] }> {
  guard.assertActive();
  const version = await r2GetVersion("margin/dates.json", guard.readOptions);
  if (version === null) return { etag: null, dates: [] };
  const dates: unknown = JSON.parse(version.body);
  if (!Array.isArray(dates)) {
    throw new Error(`margin dates.json の形状が不正です (配列でない): ${version.body.slice(0, 80)}`);
  }
  return { etag: version.etag, dates };
}

async function readMarginSnapshot(date: string, guard: MarginGuard): Promise<MarginDailySnapshot> {
  guard.assertActive();
  const version = await r2GetVersion(`margin/daily/${date}.json`, guard.readOptions);
  if (version === null) throw new Error(`margin dates.json にある日の保存がありません: ${date}`);
  return JSON.parse(version.body) as MarginDailySnapshot;
}

/** 一覧のうち、保存していない日と、保存後に別の版へ差し替わった日。 */
async function pendingSources(saved: readonly string[], guard: MarginGuard): Promise<DailyMarginSource[]> {
  const listed = await listDailyMarginSources();
  const pending: DailyMarginSource[] = [];
  for (const source of listed) {
    if (!saved.includes(source.basisDate)
        || (await readMarginSnapshot(source.basisDate, guard)).sourceUrl !== source.url) pending.push(source);
  }
  // 新しい日も訂正も無ければ、最新の 1 日を取り直して保存済みと同じことを確かめる (祝日)。
  return pending.length > 0 ? pending : listed.slice(-1);
}

/** 今回取った日とその前後に保存した日を、前日比で照合する。 */
async function chainProblems(fetched: ReadonlyMap<string, MarginDailyData>, saved: readonly string[], guard: MarginGuard): Promise<string[]> {
  const dates = [...new Set([...saved, ...fetched.keys()])].sort();
  const load = async (date: string): Promise<MarginDailySnapshot> => {
    const data = fetched.get(date);
    return data === undefined ? readMarginSnapshot(date, guard) : data.snapshot;
  };
  const problems: string[] = [];
  for (let i = 1; i < dates.length; i++) {
    const [previous, next] = [dates[i - 1]!, dates[i]!];
    if (!fetched.has(previous) && !fetched.has(next)) continue;
    const codes = marginChainMismatches(await load(previous), await load(next));
    if (codes.length > 0) problems.push(`${previous}→${next} 前日比が${codes.length}銘柄で合いません (例 ${codes.slice(0, 3).join(",")})`);
  }
  return problems;
}

export async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const guard = marginDeadline(argv);
  try {
    guard.assertSource();
    const requested = parseDateArg(argv);
    const captures = argv.filter((arg) => arg.startsWith("--capture=")).map((arg) => archivedDailyMarginSource(arg.slice("--capture=".length)));
    if (captures.length > 0 && requested !== undefined) throw new Error("margin --date と --capture は同時に指定できません");
    const { dates: saved } = await readMarginDates(guard);
    let sources = captures;
    if (requested !== undefined) {
      sources = (await listDailyMarginSources()).filter((source) => source.basisDate.replaceAll("-", "") === requested);
      if (sources.length === 0) throw new Error(`margin 一覧に該当基準日がありません: ${requested}`);
    } else if (captures.length === 0) sources = await pendingSources(saved, guard);

    const fetched = new Map<string, MarginDailyData>();
    const problems: string[] = [];
    for (const source of sources) {
      try {
        guard.assertSource();
        const data = source.capture === undefined ? await fetchDailyMargin(source, guard.assertSource)
          : await dailyMarginFromBytes(source, new Uint8Array(await readFile(source.capture.file)));
        // 全 PUT (R2) より前に検証する — 保管失敗時の部分保存を防ぐため。
        validateDailyMarginSnapshot(data.snapshot);
        fetched.set(data.snapshot.basisDate, data);
      } catch (error) {
        // 読めない 1 日のために、読めた日の保存まで止めない。最後に失敗として知らせる。
        problems.push(`${source.basisDate} ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    problems.push(...await chainProblems(fetched, saved, guard));
    if (captures.length > 0 && problems.length > 0) throw new Error(`margin 写しは保存しません: ${problems.join(" / ")}`);
    for (const data of fetched.values()) await saveDailyMargin(data, guard);
    if (problems.length > 0) throw new Error(`margin 未完 (読めた日は保存済み): ${problems.join(" / ")}`);
  } finally { guard.restore(); }
}

async function saveDailyMargin(data: MarginDailyData, guard: MarginGuard): Promise<void> {
  const basis = data.snapshot.basisDate;

  // dates.json を snapshot 含む全 PUT より前に read/validate する。
  const { etag: datesEtag, dates: saved } = await readMarginDates(guard);
  const merged = mergeDailyMarginDates(saved, basis);

  const input = dailyMarginArchiveInput(data);
  guard.assertActive();
  const archived = await recordPrimaryData(input);
  // first は完全保管を要求する。metadata-only (上限超過) は STOP。
  if (archived.fileTooLarge) {
    throw new Error(
      `margin custody 不完全: ${input.key} は上限超過で metadata-only のため STOP (page=${archived.pageId})`
    );
  }
  await verifyCustodyEntity(
    archived.pageId,
    input.files[0].filename,
    data.pdfBytes,
    data.snapshot.rawSha256
  );

  const snapshotKey = `margin/daily/${basis}.json`;
  const snapshotJson = JSON.stringify({ ...data.snapshot, rawPageId: archived.pageId });
  guard.assertActive();
  const snapshotVersion = await r2GetVersion(snapshotKey, guard.readOptions);
  const existingSnapshot = snapshotVersion === null ? null : snapshotVersion.body;
  const { putSnapshot, putDates } = planDailyMarginPuts(existingSnapshot, snapshotJson, saved, merged);
  guard.assertActive();
  if (!putSnapshot && !putDates) {
    console.info(
      `margin daily ingest: basis=${basis} 同値再入のため PUT0 (rows=${data.snapshot.rows.length} page=${archived.pageId})`
    );
    return;
  }
  if (putSnapshot) {
    guard.assertActive();
    await r2Put(snapshotKey, snapshotJson, snapshotVersion === null ? null : snapshotVersion.etag, undefined, guard.readOptions);
    guard.assertActive();
    const readbackVersion = await r2GetVersion(snapshotKey, guard.readOptions);
    const readback = readbackVersion === null ? null : readbackVersion.body;
    if (readback !== snapshotJson) {
      throw new Error(`margin R2 readback 不一致: ${snapshotKey}`);
    }
  }
  if (putDates) {
    const datesJson = JSON.stringify(merged);
    guard.assertActive();
    await r2Put("margin/dates.json", datesJson, datesEtag, undefined, guard.readOptions);
    guard.assertActive();
    const datesReadbackVersion = await r2GetVersion("margin/dates.json", guard.readOptions);
    const datesReadback = datesReadbackVersion === null ? null : datesReadbackVersion.body;
    if (datesReadback !== datesJson) {
      throw new Error("margin dates.json readback 不一致");
    }
  }
  guard.assertActive();
  console.info(
    `margin daily ingest: basis=${basis} pub=${data.snapshot.publicationDate} rows=${data.snapshot.rows.length} page=${archived.pageId}`
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = 2;
  try {
    await main();
    process.exitCode = 0;
  } catch (e: unknown) {
    // 生 SDK cause (URL 等) を出さず sanitized のみ。
    const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    console.error(`ingest-margin fatal: ${sanitizeLogText(text).slice(0, 300)}`);
    process.exitCode = 2;
  }
}
