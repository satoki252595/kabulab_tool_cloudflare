/** 配信元が返さなくなった古い日足を引き継いだ保存物を、画面のAPIが正しく扱うこと。架空コード1000。 */
import { describe, expect, it } from "vitest";
import { parseDailyChart } from "../../src/shared/yahoo/client.js";
import { buildRepairPost } from "../../scripts/vwap/lib/repair-daily.js";
import app from "./app.js";

const DAYS = ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"];
const ts = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;
const response = (days: string[]) => parseDailyChart("1000.T", "10y", new TextEncoder().encode(JSON.stringify({
  chart: { error: null, result: [{
    meta: { symbol: "1000.T", currency: "JPY", exchangeTimezoneName: "Asia/Tokyo", range: "10y", dataGranularity: "1d" },
    timestamp: days.map(ts),
    indicators: { quote: [{ open: days.map(() => 100), high: days.map(() => 110), low: days.map(() => 90),
      close: days.map(() => 105), volume: days.map(() => 1000) }] },
  }] },
})), "2026-09-04T13:00:00.000Z");
const build = async (days: string[], oldRaw = JSON.stringify({ code: "1000", bars: [], splits: [] })) => buildRepairPost({
  code: "1000", oldRaw, fresh: await response(days), range: { from: "2016-09-04", to: "2026-09-04" },
  updatedAt: "2026-09-04T14:00:00.000Z",
});
const request = (path: string, daily: unknown) => app.request(path, {}, { BUCKET: { get: async (key: string) => ({
  text: async () => key === "daily/1000.json" ? JSON.stringify(daily) : JSON.stringify({ code: "1000", updated: null,
    bars: DAYS.map((day) => ({ ts: ts(day), o: 100, h: 110, l: 90, c: 105, v: 10 })) }),
}) } } as never);

describe("古い日足を引き継いだ保存物", () => {
  it("全日を配信し、引き継いだ日を含む5分足の窓も適格にする", async () => {
    const { post } = await build(DAYS.slice(2), (await build(DAYS.slice(0, 3))).postJson);
    expect(post.retainedHistory).toMatchObject({ until: DAYS[1], bars: 2 });
    const daily = await request("/api/daily?code=1000", post);
    expect(daily.status).toBe(200);
    expect((await daily.json()).bars).toHaveLength(4);
    const intra = await request("/api/intra?code=1000", post);
    expect((await intra.json()).basis).toMatchObject({ qualified: true, sessions: DAYS });
  });

  it("引き継ぎの記録が無い・日足と合わない保存物は適格にしない", async () => {
    const { post } = await build(DAYS.slice(2), (await build(DAYS.slice(0, 3))).postJson);
    const { retainedHistory, ...unmarked } = post;
    const intra = await request("/api/intra?code=1000", unmarked);
    expect((await intra.json()).basis).toMatchObject({ qualified: false, reason: "span-mismatch" });
    expect((await request("/api/daily?code=1000", { ...post, retainedHistory: { ...retainedHistory, bars: 3 } })).status).toBe(500);
  });
});
