import { describe, expect, it } from "vitest";
import { parseDailyChart, type DailyResult } from "../../../src/shared/yahoo/client.js";
import { intraWindowOf, zeroSplitCovered } from "../../../src/shared/vwap/proof.js";
import { assertSavedDailyShape } from "./ingest-guard.js";
import { buildRepairPost } from "./repair-daily.js";

/** STRUCTURAL fixtures (形状・分岐の証明用。観測値の主張ではない)。 */
const bar = (date: string, over: Record<string, unknown> = {}) => ({
  date, o: 100, h: 110, l: 90, c: 105, v: 1000, ...over,
});
const old = (bars: Array<Record<string, unknown>>) =>
  JSON.stringify({ code: "7944", updated: "2026-09-29T00:00:00.000Z", bars, splits: [] });
const RANGE = { from: "2026-09-20", to: "2026-09-29" };
/** 配管用 canned proof (形状のみ。観測値の主張ではない)。 */
const FAKE_PROOF = {
  observedAt: "2026-01-01T00:00:00.000Z",
  rawSha: "0".repeat(64),
  requestedRange: "1mo",
  symbol: "TEST.T",
  firstTs: 1,
  lastTs: 2,
  splits: [],
};

describe("buildRepairPost", () => {
  it("有効 fresh で whole post を再構築し range 外旧を明示破棄する", () => {
    const r = buildRepairPost({
      code: "7944",
      oldRaw: old([bar("2016-06-20"), bar("2026-09-25"), bar("2026-09-26", { adj: -1 })]),
      fresh: { bars: [bar("2026-09-25"), bar("2026-09-26")], splits: [], proof: FAKE_PROOF },
      range: RANGE,
      updatedAt: "2026-09-30T10:00:00.000Z",
    });
    expect(r.post.code).toBe("7944");
    expect(r.freshFirst).toBe("2026-09-25");
    expect(r.freshLast).toBe("2026-09-26");
    expect(r.discardedOutOfRange).toEqual({ count: 1, first: "2016-06-20", last: "2016-06-20" });
    expect(r.supersededInRange).toBe(2);
    const body = JSON.parse(r.postJson) as { bars: unknown[]; splits: unknown[] };
    expect(body.bars).toHaveLength(2);
    expect(body.splits).toEqual([]);
  });

  // VWAP demotion により fresh adj の HOLD 前提は削除 (Root 承認)。
  // adj 無視は parser 側 (chart-bars demotion + 実 7944 bytes) で証明する。

  it("in-range 有効旧が fresh に欠ければ HOLD (silent drop 禁止)", () => {
    expect(() =>
      buildRepairPost({
        code: "7944",
        oldRaw: old([bar("2026-09-25"), bar("2026-09-26")]),
        fresh: { bars: [bar("2026-09-25")], splits: [], proof: FAKE_PROOF },
        range: RANGE,
        updatedAt: "2026-09-30T10:00:00.000Z",
      })
    ).toThrow(/2026-09-26/);
  });

  it("旧 adj<=0 行の日付が fresh に欠けても HOLD (修復対象の silent drop 禁止)", () => {
    expect(() =>
      buildRepairPost({
        code: "7944",
        oldRaw: old([bar("2026-09-25", { adj: -2 })]),
        fresh: { bars: [bar("2026-09-26")], splits: [], proof: FAKE_PROOF },
        range: RANGE,
        updatedAt: "2026-09-30T10:00:00.000Z",
      })
    ).toThrow(/2026-09-25/);
  });

  it("old code 不一致・fresh 契約外・重複・splits 不正・range 不正是 HOLD", () => {
    const base = {
      code: "7944",
      oldRaw: old([bar("2026-09-25")]),
      fresh: { bars: [bar("2026-09-25")], splits: [] as Array<{ date: string; ratio: number }>, proof: FAKE_PROOF },
      range: RANGE,
      updatedAt: "2026-09-30T10:00:00.000Z",
    };
    expect(() => buildRepairPost({ ...base, code: "8303" })).toThrow(/old code 不一致/);
    expect(() =>
      buildRepairPost({ ...base, fresh: { bars: [bar("2026-09-19")], splits: [], proof: FAKE_PROOF } })
    ).toThrow(/契約外/);
    expect(() =>
      buildRepairPost({ ...base, fresh: { bars: [bar("2026-09-25"), bar("2026-09-25")], splits: [], proof: FAKE_PROOF } })
    ).toThrow(/重複/);
    expect(() =>
      buildRepairPost({ ...base, fresh: { bars: [bar("2026-09-25")], splits: [{ date: "2026-09-25", ratio: 0 }], proof: FAKE_PROOF } })
    ).toThrow(/splits/);
    expect(() => buildRepairPost({ ...base, range: { from: "xx", to: "2026-09-29" } })).toThrow(/range 契約不正/);
  });
});

describe("配信元が古い履歴を返さなくなった銘柄", () => {
  // 形状と分岐の確認用。架空コード1000で、市場の値ではない。
  const DAYS = ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04", "2026-09-07", "2026-09-08", "2026-09-09"];
  const ts = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;
  const response = (from: number, to: number, change: { close?: Record<string, number>; split?: string } = {}): Promise<DailyResult> => {
    const days = DAYS.slice(from, to);
    const price = (day: string) => 100 + DAYS.indexOf(day);
    const bytes = new TextEncoder().encode(JSON.stringify({ chart: { error: null, result: [{
      meta: { symbol: "1000.T", currency: "JPY", exchangeTimezoneName: "Asia/Tokyo", range: "10y", dataGranularity: "1d" },
      timestamp: days.map(ts),
      ...(change.split === undefined ? {} : { events: { splits: {
        [ts(change.split)]: { date: ts(change.split), numerator: 2, denominator: 1, splitRatio: "2:1" } } } }),
      indicators: { quote: [{ open: days.map(price), high: days.map(d => price(d) + 5), low: days.map(d => price(d) - 5),
        close: days.map(d => change.close?.[d] ?? price(d) + 1), volume: days.map(() => 1000) }] },
    }] } }));
    return parseDailyChart("1000.T", "10y", bytes, `${days.at(-1)}T13:00:00.000Z`);
  };
  const build = (oldRaw: string, fresh: DailyResult) => buildRepairPost({ code: "1000", oldRaw, fresh,
    range: { from: "2016-09-09", to: "2026-09-09" }, updatedAt: "2026-09-09T14:00:00.000Z" });
  const EMPTY = JSON.stringify({ code: "1000", bars: [], splits: [] });
  const saved = async () => build(EMPTY, await response(0, 5, { split: DAYS[1] }));

  it("重なる日がすべて一致すれば、古い日を残して新しい日をつなぎ、出所を記録する", async () => {
    const old = await saved();
    const post = build(old.postJson, await response(3, 6));
    expect(post.post.bars.map((b) => b.date)).toEqual(DAYS.slice(0, 6));
    expect(post.post.bars.slice(0, 3)).toEqual(old.post.bars.slice(0, 3));
    expect(post.post.splits).toEqual([{ date: DAYS[1], ratio: 2 }]);
    expect(post.post.retainedHistory).toEqual({ until: DAYS[2], bars: 3,
      observedAt: old.post.proof!.observedAt, rawSha: old.post.proof!.rawSha });
    // 翌日も同じ境界で続けられ、出所は最初の応答のまま。
    const next = build(post.postJson, await response(3, 7));
    expect(next.post.bars.map((b) => b.date)).toEqual(DAYS);
    expect(next.post.retainedHistory).toEqual(post.post.retainedHistory);
    // 5分足の窓に古い側の分割が入れば不適格、入らなければ適格。
    const dates = next.post.bars.map((b) => b.date as string), splits = next.post.splits as Array<{ date: string; ratio: number }>;
    const basis = (from: string) => zeroSplitCovered(next.post.proof!, intraWindowOf([ts(from), ts(DAYS[6])]), dates, splits, next.post.retainedHistory);
    expect(basis(DAYS[2])).toEqual({ ok: true });
    expect(basis(DAYS[1])).toEqual({ ok: false, reason: "in-window-split" });
    expect(basis("2026-08-31")).toEqual({ ok: false, reason: "sessions-uncovered" });
  });

  it("全履歴が戻れば通常どおり全置換し、引き継ぎの記録は消える", async () => {
    const kept = build((await saved()).postJson, await response(3, 6));
    const full = build(kept.postJson, await response(0, 7, { split: DAYS[1] }));
    expect(full.post.bars).toHaveLength(7);
    expect(full.post.retainedHistory).toBeUndefined();
  });

  it.each([
    ["重なる日の終値が違う", 3, 6, { close: { "2026-09-07": 55 } }],
    ["重なる日が無い (上場直後の夕方の応答など)", 5, 6, {}],
  ] as const)("%s なら従来どおり保留する", async (_name, from, to, change) => {
    const old = (await saved()).postJson, fresh = await response(from, to, change);
    expect(() => build(old, fresh)).toThrow(/repair HOLD: in-range 旧 \d+ 件が fresh に欠落/);
  });

  it("応答の途中の日が抜けている・引き継ぎの境界が動いたときも保留する", async () => {
    const old = (await saved()).postJson;
    const fresh = await response(3, 6);
    const gapped = { ...fresh, bars: fresh.bars.filter((b) => b.date !== DAYS[4]) };
    expect(() => build(old, gapped)).toThrow(/repair HOLD/);
    const kept = build(old, fresh).postJson, moved = await response(4, 7);
    expect(() => build(kept, moved)).toThrow(/repair HOLD: in-range 旧 4 件/);
  });

  it("保存物の引き継ぎ記録が日足の並びと合わなければ拒否する", async () => {
    const post = build((await saved()).postJson, await response(3, 6));
    const broken = (change: Record<string, unknown>) => JSON.stringify({ ...post.post,
      retainedHistory: { ...post.post.retainedHistory, ...change } });
    expect(assertSavedDailyShape(post.postJson, "daily/1000.json", "1000").bars).toHaveLength(6);
    for (const change of [{ until: DAYS[1] }, { bars: 2 }, { rawSha: "x" }, { observedAt: "2026-09-07" }]) {
      expect(() => assertSavedDailyShape(broken(change), "daily/1000.json", "1000")).toThrow("retainedHistory 不正");
    }
  });
});
