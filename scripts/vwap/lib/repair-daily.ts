/**
 * Daily whole-post rebuild (純関数。VWAP adj demotion 済み)。
 *
 * 対象: 保存済み daily object の再構築 (7944/8303/8919 を含む)。
 * fresh Yahoo 10y (既存 fetchDaily 全 guard 済み) で whole post を再構築する。
 * 既存 schema/merge/identity/finite guard のみ reuse し、新規検証枠は作らない。
 * adj は金融入力に使わない (旧 bytes の adj は原文保管として温存し検証しない)。
 *
 * 契約:
 * - range {from,to} は要求 10y の frozen 明示指定 (既定なし。fresh 先頭日
 *   からの導出は禁止)。range 外の旧 bar は明示破棄 (件数+端を報告)。
 *   range 内旧 bar は qualified fresh で完全置換するまで保護する:
 *   実在旧 in-range 日付が fresh に欠ければ HOLD (throw)。
 *   旧不良行も除外しない (修復対象日の silent drop 防止)。
 * - 例外は、配信元が古い履歴を返さなくなった銘柄だけ (例: 8303 は 2026-11-24 より前が
 *   返らなくなった)。欠けたのが fresh の先頭より前だけで、重なる全日の四本値と出来高が
 *   一致するときに限り、古い日を保存済みの値のまま残して retainedHistory に出所を記録する。
 *   重なりが無い・1日でも違うときは、分割などで価格の基準が変わった疑いがあるので HOLD。
 * - fresh 不合格 (OHLCV 非有限・非正・欠落・契約外・重複・splits 不正) は HOLD。
 * - 候補 post は既存 assertSavedDailyShape で最終証明する。
 * - 価格値は出さない (件数・日付・成否のみ)。
 */
import {
  assertSavedDailyShape,
  findInvalidBars,
  isCalendarDate,
  type DiscardedOutOfRange,
  type SavedDaily,
  bodyPin,
} from "./ingest-guard.js";
import type { DailyBar, DailyResult } from "../../../src/shared/yahoo/client.js";
import type { RetainedHistory } from "../../../src/shared/vwap/proof.js";
import { assertCorporateEventsShape, assertEventSourceProof, corporateEventPins, currentEventRevisions,
  mergeCorporateEvents, priceSnapshotJson, type CorporateEvents } from "../../../src/shared/yahoo/corporate-events.js";

export type RepairRange = { from: string; to: string };

export type RepairPost = {
  post: SavedDaily;
  postJson: string;
  freshFirst: string;
  freshLast: string;
  discardedOutOfRange: DiscardedOutOfRange;
  supersededInRange: number;
};

const hold = (why: string): never => {
  throw new Error(`repair HOLD: ${why}`);
};

const samePrices = (a: DailyBar, b: DailyBar): boolean =>
  a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && a.v === b.v;

/** 引き継げるときだけ記録を返す。引き継げない理由があれば undefined (呼び出し側が HOLD)。 */
function retainTruncatedHistory(
  old: Partial<SavedDaily>, missing: readonly DailyBar[], overlapping: readonly DailyBar[], fresh: DailyResult
): RetainedHistory | undefined {
  const freshByDate = new Map(fresh.bars.map((b) => [b.date, b]));
  const until = missing.at(-1)?.date;
  if (until === undefined || missing.some((b) => b.date >= fresh.bars[0].date) || overlapping.length === 0 ||
      !overlapping.every((b) => samePrices(b, freshByDate.get(b.date)!))) return undefined;
  // 出所は、その日足を最初に保存した応答。境界が動いたら出所が2つになるので引き継がない。
  const source = old.retainedHistory === undefined ? old.proof : old.retainedHistory;
  if (source === undefined || (old.retainedHistory !== undefined && old.retainedHistory.until !== until)) return undefined;
  return { until, bars: missing.length, observedAt: source.observedAt, rawSha: source.rawSha };
}

export function buildRepairPost(args: {
  code: string;
  oldRaw: string;
  fresh: DailyResult;
  range: RepairRange;
  updatedAt: string;
}): RepairPost {
  const { code, oldRaw, fresh, range, updatedAt } = args;
  if (!isCalendarDate(range.from) || !isCalendarDate(range.to) || range.from > range.to) {
    hold(`range 契約不正 from=${range.from} to=${range.to}`);
  }
  if (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) {
    hold("updatedAt 不正");
  }
  let old: unknown;
  try {
    old = JSON.parse(oldRaw) as unknown;
  } catch {
    hold("old parse 不能");
  }
  const o = old as Record<string, unknown>;
  if (o === null || typeof o !== "object" || Array.isArray(o)) hold("old 非 object");
  if ((o as { code?: unknown }).code !== code) hold("old code 不一致");
  const oldBars = (o as { bars?: unknown }).bars;
  if (!Array.isArray(oldBars)) hold("old bars 非配列");

  // fresh 全 bar の有限・正値 (既存 guard reuse。adj は金融入力に使わない)。
  const bad = findInvalidBars(
    fresh.bars.map((b) => ({ o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }))
  );
  if (bad.length > 0) {
    const fams = [...new Set(bad.flatMap((b) => b.reasons.map((r) => r.split(":")[0])))].sort();
    hold(`fresh 不合格 ${bad.length} 件 (${fams.join(",")})`);
  }
  // fresh 日付: 暦有効・昇順一意・契約内。
  const freshDates = fresh.bars.map((b) => b.date);
  for (const d of freshDates) {
    if (!isCalendarDate(d)) hold(`fresh 日付不正 ${d}`);
    if (d < range.from || d > range.to) hold(`fresh 契約外 ${d}`);
  }
  const freshSet = new Set(freshDates);
  if (freshSet.size !== freshDates.length) hold("fresh 日付重複");
  if (freshDates.length === 0) hold("fresh 空");
  const sorted = [...freshDates].sort();
  if (sorted.some((d, i) => d !== freshDates[i])) hold("fresh 非昇順");

  // 旧 bar の会計: range 外は明示破棄、range 内有効で fresh 欠落は HOLD。
  let discarded = 0;
  let discardedFirst: string | null = null;
  let discardedLast: string | null = null;
  let superseded = 0;
  const missingOld: DailyBar[] = [];
  const overlapping: DailyBar[] = [];
  for (const b of oldBars as Array<unknown>) {
    const r = b as Record<string, unknown> | null;
    const d = r !== null && typeof r === "object" ? (r as { date?: unknown }).date : undefined;
    if (typeof d !== "string" || !isCalendarDate(d)) hold("old 日付配置不能");
    if ((d as string) < range.from || (d as string) > range.to) {
      discarded += 1;
      if (discardedFirst === null || (d as string) < discardedFirst) discardedFirst = d as string;
      if (discardedLast === null || (d as string) > discardedLast) discardedLast = d as string;
      continue;
    }
    superseded += 1;
    // 旧 bar の良否を問わず、実在 in-range 日付の欠落を数える。
    // (旧不良行は修復対象であり、除外は silent drop になる)
    (freshSet.has(d as string) ? overlapping : missingOld).push(b as DailyBar);
  }
  const retained = retainTruncatedHistory(o as Partial<SavedDaily>, missingOld, overlapping, fresh);
  if (missingOld.length > 0 && retained === undefined) {
    const head = missingOld.map((b) => b.date).sort().slice(0, 10).join(",");
    hold(`in-range 旧 ${missingOld.length} 件が fresh に欠落 (${head}${missingOld.length > 10 ? "…" : ""})`);
  }
  const bars = retained === undefined ? fresh.bars : [...missingOld, ...fresh.bars];

  // イベントは価格のwhole置換と異なり、当該応答に無い過去日を消さない。
  const oldSplits = (o as { splits?: unknown }).splits;
  if (!Array.isArray(oldSplits)) hold("old splits 非配列");
  const splitByDate = new Map<string, { date: string; ratio: number }>();
  for (const split of [...oldSplits as unknown[], ...fresh.splits] as Array<{ date: string; ratio: number }>) {
    if (!isCalendarDate(split?.date) || !Number.isFinite(split.ratio) || split.ratio <= 0) hold("splits 不正");
    splitByDate.set(split.date, { date: split.date, ratio: split.ratio });
  }
  let corporateEvents: CorporateEvents | undefined;
  if (fresh.corporateEvents !== undefined) {
    const previous = (o as { corporateEvents?: unknown }).corporateEvents;
    if (previous !== undefined) assertCorporateEventsShape(previous, fresh.proof.symbol);
    corporateEvents = mergeCorporateEvents(previous as CorporateEvents | undefined, fresh.corporateEvents,
      oldSplits as Array<{ date: string; ratio: number }>);
    assertEventSourceProof(corporateEvents, fresh.proof);
    if (bodyPin(priceSnapshotJson(fresh.bars)) !== corporateEvents.source.priceSnapshotSha256 ||
      corporateEventPins(corporateEvents).some((pin) => bodyPin(pin.json) !== pin.sha256)) hold("corporate events SHA 不一致");
    const observed = currentEventRevisions(fresh.corporateEvents.splits).map(({ value }) => ({ date: value.date, ratio: value.ratio }));
    if (JSON.stringify(observed) !== JSON.stringify(fresh.splits)) hold("corporate splits/proof 不一致");
    // 保存物の照合用 SHA は、保存する日足全体に対する値にする。
    if (retained !== undefined) corporateEvents = { ...corporateEvents, source: { ...corporateEvents.source,
      priceSnapshotSha256: bodyPin(priceSnapshotJson(bars)) } };
  } else if (o.corporateEvents !== undefined) hold("取得済みイベントを未取得へ戻せません");

  // 候補 post を既存保存形状で最終証明する。fresh の proof をそのまま継承する。
  const candidate = JSON.stringify({
    code,
    updated: updatedAt,
    bars,
    splits: [...splitByDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    proof: fresh.proof,
    ...(corporateEvents === undefined ? {} : { corporateEvents }),
    ...(retained === undefined ? {} : { retainedHistory: retained }),
  });
  const post = assertSavedDailyShape(candidate, `daily/${code}.json`, code);
  return {
    post,
    postJson: candidate,
    freshFirst: freshDates[0],
    freshLast: freshDates[freshDates.length - 1],
    discardedOutOfRange: { count: discarded, first: discardedFirst, last: discardedLast },
    supersededInRange: superseded,
  };
}
