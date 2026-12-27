import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseChartResponse } from "../shared/yahoo/client.js";
import { sma } from "../shared/indicators/technical.js";
import { calculateTechnicalScore } from "../shared/scoring.js";

import { groupBenefitDisplaySets, monthlyMaComparison, runMonthlyRebuild } from "./monthly.js";
import { runDateKeys } from "./daily.js";
import type { OverlayCollectFn } from "./universe-overlay.js";
import { fakeOverlayCollect } from "./tests/overlay-batch.js";
import { makeThrowingSender } from "./tests/overlay-test-sender.js";

const fakeCollect: OverlayCollectFn = fakeOverlayCollect;

describe("月次MA25の価格基準資格", () => {
  it("実8303の同一原典調整値を比較し、基準不明時はMAだけHOLDして他の技術点を保持する", () => {
    const fixture = JSON.parse(gunzipSync(readFileSync(new URL("../shared/yahoo/fixtures/stock-daily-scopes-20261014.json.gz", import.meta.url))).toString());
    const bars = parseChartResponse(JSON.parse(fixture["8303-chart"]), "8303").bars.slice(-130);
    const index = bars.findIndex(b => b.date === "2026-05-14");
    const bar = bars[index];
    const ma25 = sma(bars.slice(0, index + 1).map(b => b.adj!), 25)!;
    const point = { latestDate: bar.date, latestAdjustedClose: bar.adj!, sma25: ma25 };
    const proven = monthlyMaComparison(bar.date, point);
    expect(proven).toEqual({ price: 1606.5400390625, holdReason: null });
    const inputs = { price: proven.price, ma25, per: null, pbr: null, dividendYield: null,
      roe: null, yutaiYield: null, rsi14: null, macd: null, macdSignal: null };
    expect(calculateTechnicalScore(inputs).score).toBe(80);
    expect(calculateTechnicalScore({ ...inputs, price: bar.close }).score).toBe(60);
    const faults = [
      [undefined, "missing_indicator"],
      [{ ...point, latestDate: null }, "missing_date"],
      [{ ...point, latestDate: "2026-05-13" }, "date_mismatch"],
      [{ ...point, latestAdjustedClose: null }, "missing_adjusted_close"],
      [{ ...point, latestAdjustedClose: 0 }, "invalid_adjusted_close"],
      [{ ...point, latestAdjustedClose: Infinity }, "invalid_adjusted_close"],
      [{ ...point, sma25: null }, "missing_ma25"],
      [{ ...point, sma25: -1 }, "invalid_ma25"],
    ] as const;
    for (const [candidate, reason] of faults) {
      const held = monthlyMaComparison(bar.date, candidate);
      expect(held).toEqual({ price: null, holdReason: reason });
      const otherScores = { ...inputs, price: held.price, rsi14: 45, macd: 1, macdSignal: 0.5 };
      expect(calculateTechnicalScore(otherScores).score).toBe(60);
    }
  });
});

import * as coreSchema from "../shared/db/core-schema.js";
import {
  listingOfficialEvents,
  universeOverlayState,
} from "../shared/db/universe-events.js";
import * as swingSchema from "../../services/swing-trading/src/db/schema.js";
import * as otakaraSchema from "../../services/otakara-yutai/src/db/schema.js";

/**
 * L-56: 月次 rebuild は表ごとに multi-row upsert で書き戻す。
 *
 * 旧実装は 1 銘柄=2 upsert を db.batch で逐次 (1,615 銘柄で 3,230 往復・
 * 670 秒)。新実装は全行を貯めてチャンク分割の一括 upsert にする。
 *
 * このテストは stub db で insert() 呼び出し回数とチャンク上限を検証する。
 * stub に batch() が無いこと自体が、旧逐次パスを使わないことの保証になる
 * (使えば TypeError で落ちる)。
 */
describe("runMonthlyRebuild batch writes (L-56)", () => {
  const N = 40;
  const active = Array.from({ length: N }, (_, i) => ({
    id: i + 1,
    code: `${1000 + i}`,
  }));
  // scoreStock / calcYutaiYield が例外を出さない穏当な値
  const core = active.map((s) => ({
    stockId: s.id,
    price: 1000,
    per: 10,
    pbr: 1,
    dividendYield: 2,
    eps: 100,
    bps: 1000,
    roe: 8,
    roa: 4,
    marketCap: 100000,
    dataDate: "2026-10-14",
  }));
  const swing = active.map((s) => ({
    stockId: s.id,
    sma5: 1000,
    sma25: 990,
    sma75: 980,
    rsi14: 50,
    macd: 1,
    macdSignal: 0.5,
    latestAdjustedClose: 1000 as number | null,
    latestDate: "2026-10-14",
  }));
  const benefits = active.map((s) => ({
    stockId: s.id,
    minShares: 100,
    estimatedValue: 1000,
    estimateValueSource: "company",
    description: "1,000円相当",
    recordMonth: 3, recordDate: null,
    genreId: 1,
  }));

  type Db = Parameters<typeof runMonthlyRebuild>[0];

  function makeStub(benefitRows: typeof benefits = benefits, allRows: typeof benefits = benefitRows,
    financialRows: typeof core = core, indicatorRows: typeof swing = swing) {
    const calls: { table: unknown; rowCount: number; rows: unknown[] }[] = [];
    const fakeDb = {
      update: () => ({ set: () => ({ where: async () => [] as unknown[] }) }),
      select: () => ({
        from: (t: unknown) => {
          if (t === coreSchema.stocks) {
            // snapshot 読取 (orderBy) は全 11 列の完全行を返す (形状検証つき)。
            const snapshotRows = active.map((s) => ({
              id: s.id,
              code: s.code,
              name: `nm-${s.code}`,
              market: "プライム（内国株式）",
              sector: null,
              isActive: 1,
              isYutai: 1,
              createdAt: 1,
              updatedAt: 1,
              instrumentType: "equity",
              sector33: null,
            }));
            return {
              where: async () => active,
              orderBy: async () => snapshotRows,
              then: (
                resolve: (v: typeof active) => void,
                reject?: (e: unknown) => void
              ) => Promise.resolve(active).then(resolve, reject),
            };
          }
          // overlay 適用済み (完全世代 tuple・events 未適用) の正契約 → no-op。
          if (t === listingOfficialEvents) {
            return { where: async () => [], orderBy: async () => [] };
          }
          if (t === universeOverlayState) {
            const row = {
              id: 1,
              baseAsOf: "2026-08-31",
              eventsFetchedAt: "stub-gen",
              eventsSha: "s",
              eligibilityAsOf: runDateKeys(Date.now()).runDate,
              appliedAt: "stub-applied",
              appliedDelist: 0,
              appliedListing: 0,
              appliedTransfer: 0,
              heldListingCodes: null,
            };
            return {
              where: async () => [row],
              orderBy: async () => [row],
              then: (
                resolve: (v: typeof row[]) => void,
                reject?: (e: unknown) => void
              ) => Promise.resolve([row]).then(resolve, reject),
            };
          }
          if (t === coreSchema.stockFinancials) return financialRows;
          if (t === swingSchema.stockIndicators) return indicatorRows;
          // 同一テーブルに .where() 付き (利回り用) となし (月/ジャンル用) が
          // あるため、await 可能かつ .where() を持つ thenable を返す
          if (t === otakaraSchema.yutaiBenefits) {
            return {
              // .where() 付き = 利回り分子候補 (company + 非 null のみ)。
              // 素通し = 全優待行 (月/ジャンル + recipient context 用)。
              where: async () => benefitRows,
              then: (
                resolve: (v: typeof allRows) => void,
                reject?: (e: unknown) => void
              ) => Promise.resolve(allRows).then(resolve, reject),
            };
          }
          throw new Error("unexpected table in stub select");
        },
      }),
      insert: (t: unknown) => ({
        values: (rows: unknown[]) => ({
          onConflictDoUpdate: async () => {
            calls.push({ table: t, rowCount: rows.length, rows });
            return [] as unknown[];
          },
        }),
      }),
    };
    return { db: fakeDb as unknown as Db, calls };
  }

  it("全 N 銘柄をスコア化する", async () => {
    const { db } = makeStub();
    const result = await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    expect(result.scoredStocks).toBe(N);
    expect(result.maDeviationHolds).toEqual([]);
  });

  it("通常月次も実原典のadjcloseをスコアへ接続し、旧NULLはMAだけHOLD、株価/元日付を保持", async () => {
    const fixture = JSON.parse(gunzipSync(readFileSync(new URL("../shared/yahoo/fixtures/stock-daily-scopes-20261014.json.gz", import.meta.url))).toString());
    const bars = parseChartResponse(JSON.parse(fixture["8303-chart"]), "8303").bars.slice(-130);
    const index = bars.findIndex(b => b.date === "2026-05-14");
    const bar = bars[index];
    const ma25 = sma(bars.slice(0, index + 1).map(b => b.adj!), 25)!;
    const financialRows = core.map(row => ({ ...row, price: bar.close!, dataDate: bar.date }));
    const indicatorRows = swing.map(row => ({ ...row, sma25: ma25, latestAdjustedClose: bar.adj!, latestDate: bar.date }));
    for (const held of [false, true]) {
      const inputRows = indicatorRows.map(row => ({ ...row, latestAdjustedClose: held ? null : row.latestAdjustedClose }));
      const { db, calls } = makeStub(benefits, benefits, financialRows, inputRows);
      const result = await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
      expect(result.maDeviationHolds).toHaveLength(held ? N : 0);
      if (held) expect(result.maDeviationHolds[0].reason).toBe("missing_adjusted_close");
      const savedFin = calls.find(c => c.table === otakaraSchema.stockFinancials)!.rows[0];
      const savedScore = calls.find(c => c.table === otakaraSchema.stockScores)!.rows[0];
      expect(savedFin).toMatchObject({ price: 1616.5, dataDate: "2026-05-14" });
      // MA=80/RSI=40/MACD=60。旧raw比較なら53点となるため、この期待値で配線も固定する。
      expect(savedScore).toMatchObject({ technicalScore: held ? 47.27 : 62 });
    }
  });

  it("insert は ceil(N/5) + ceil(N/16) 回だけ呼ばれる", async () => {
    const { db, calls } = makeStub();
    await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    // 40 銘柄: financials 8 回 (5×8) + scores 3 回 (16+16+8)
    expect(calls).toHaveLength(8 + 3);
    const fin = calls.filter((c) => c.table === otakaraSchema.stockFinancials);
    const scores = calls.filter((c) => c.table === otakaraSchema.stockScores);
    expect(fin).toHaveLength(8);
    expect(scores).toHaveLength(3);
    expect(fin.map((c) => c.rowCount)).toEqual([5, 5, 5, 5, 5, 5, 5, 5]);
    expect(scores.map((c) => c.rowCount)).toEqual([16, 16, 8]);
  });

  it("随時は金額が認定済でも年間利回りと月別母集団へ入れずジャンルを保持する", async () => {
    const rows = benefits.map(b => b.stockId === 1 ? { ...b, recordMonth: 0 } : b);
    const { db, calls } = makeStub(rows);
    await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    const fin = calls.filter(c => c.table === otakaraSchema.stockFinancials)
      .flatMap(c => c.rows as { stockId: number; yutaiYield: number | null }[]);
    const scores = calls.filter(c => c.table === otakaraSchema.stockScores)
      .flatMap(c => c.rows as { stockId: number; yutaiMonths: string | null; yutaiGenreIds: string | null }[]);
    expect(fin.find(r => r.stockId === 1)?.yutaiYield).toBeNull();
    expect(fin.find(r => r.stockId === 2)?.yutaiYield).toBe(1);
    expect(scores.find(r => r.stockId === 1)).toMatchObject({ yutaiMonths: null, yutaiGenreIds: "[1]" });
    expect(scores.find(r => r.stockId === 2)?.yutaiMonths).toBe("[3]");
  });

  it("チャンク行数は D1 bind 上限 (100/文) を超えない", async () => {
    const { db, calls } = makeStub();
    await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    // financials 18 列×行数 ≤ 100 → 5 行まで、scores 6 列×行数 ≤ 100 → 16 行まで
    for (const c of calls) {
      if (c.table === otakaraSchema.stockFinancials) {
        expect(c.rowCount).toBeLessThanOrEqual(5);
      } else if (c.table === otakaraSchema.stockScores) {
        expect(c.rowCount).toBeLessThanOrEqual(16);
      } else {
        throw new Error("unexpected insert target");
      }
    }
    // 合計行数が N ずつ (欠けも重複もなし)
    const finTotal = calls
      .filter((c) => c.table === otakaraSchema.stockFinancials)
      .reduce((a, c) => a + c.rowCount, 0);
    const scoreTotal = calls
      .filter((c) => c.table === otakaraSchema.stockScores)
      .reduce((a, c) => a + c.rowCount, 0);
    expect(finTotal).toBe(N);
    expect(scoreTotal).toBe(N);
  });

  it("書き戻し行の stockId に欠け・重複がない", async () => {
    const { db, calls } = makeStub();
    await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    for (const c of calls) {
      const ids = (c.rows as { stockId: number }[]).map((r) => r.stockId);
      expect(new Set(ids).size).toBe(ids.length);
    }
    const allFinIds = calls
      .filter((c) => c.table === otakaraSchema.stockFinancials)
      .flatMap((c) => (c.rows as { stockId: number }[]).map((r) => r.stockId))
      .sort((a, b) => a - b);
    expect(allFinIds).toEqual(active.map((s) => s.id));
    expect(calls.filter(c => c.table === otakaraSchema.stockFinancials)
      .flatMap(c => c.rows as { dataDate: string }[]).every(row => row.dataDate === "2026-10-14")).toBe(true);
  });

  it("不認定の company 値・source NULL 値は利回りに入れない (null で書く)", async () => {
    const rows = benefits.map((b) =>
      b.stockId === 1
        ? { ...b, description: "抽選で100名様に架空券 5,000円相当", estimatedValue: 5000 }
        : b.stockId === 2
          ? { ...b, estimateValueSource: null as unknown as string }
          : b
    );
    const { db, calls } = makeStub(rows);
    await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    const finRows = calls
      .filter((c) => c.table === otakaraSchema.stockFinancials)
      .flatMap((c) => c.rows as { stockId: number; yutaiYield: number | null }[]);
    // 1: 抽選は額が決まらない → null。2: source NULL → null。3: 正常に算定。
    expect(finRows.find((r) => r.stockId === 1)?.yutaiYield).toBeNull();
    expect(finRows.find((r) => r.stockId === 2)?.yutaiYield).toBeNull();
    expect(finRows.find((r) => r.stockId === 3)?.yutaiYield).toBe((1000 / (1000 * 100)) * 100);
  });

  it("選ぶ物で額が変わる優待は、いちばん低い額で利回りを出す", async () => {
    const rows = benefits.map((b) => b.stockId === 1
      ? { ...b, description: "◇以下より1点を選択\n1、架空券 5,000円相当\n2、架空米 3,000円相当", estimatedValue: 3000 } : b);
    const { db, calls } = makeStub(rows);
    await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    const finRows = calls.filter((c) => c.table === otakaraSchema.stockFinancials)
      .flatMap((c) => c.rows as { stockId: number; yutaiYield: number | null }[]);
    expect(finRows.find((r) => r.stockId === 1)?.yutaiYield).toBe((3000 / (1000 * 100)) * 100);
  });

  it("長く持つ人だけの上乗せ・一回限り・もらえない権利月は利回りに足さない", async () => {
    const extra = [
      { ...benefits[0], stockId: 1, description: "【1年以上保有】\n500円相当", estimatedValue: 500 },
      { ...benefits[0], stockId: 2, description: "特別優待 3,000円相当\n※2027年3月末日限定", estimatedValue: 3000 },
      { ...benefits[0], stockId: 3, description: "2,000円相当(3月末のみ)", estimatedValue: 2000, recordMonth: 3 },
      { ...benefits[0], stockId: 3, description: "2,000円相当(3月末のみ)", estimatedValue: 2000, recordMonth: 9 },
    ];
    const { db, calls } = makeStub([...benefits, ...extra]);
    await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    const finRows = calls.filter((c) => c.table === otakaraSchema.stockFinancials)
      .flatMap((c) => c.rows as { stockId: number; yutaiYield: number | null }[]);
    const yieldOf = (stockId: number) => finRows.find((r) => r.stockId === stockId)?.yutaiYield;
    expect([yieldOf(1), yieldOf(2), yieldOf(3), yieldOf(4)]).toEqual([1, 1, 3, 1]);
  });

  it("同一文言の群に値なしの株数違い兄弟行があれば混在 HOLD (全行 context)", async () => {
    // 分子候補には無い NULL 兄弟行 (1000 株) が context に混ざる。
    const desc = "1,000円相当";
    const all = [
      ...benefits,
      { stockId: 4, minShares: 1000, estimatedValue: null, estimateValueSource: null, description: desc, recordMonth: 3, recordDate: null, genreId: 1 },
    ];
    const { db, calls } = makeStub(benefits, all as typeof benefits);
    await runMonthlyRebuild(db, { collectOverlay: fakeCollect, sendOverlayBatch: makeThrowingSender() });
    const finRows = calls
      .filter((c) => c.table === otakaraSchema.stockFinancials)
      .flatMap((c) => c.rows as { stockId: number; yutaiYield: number | null }[]);
    // 4: 株数混在 (100/1000) の同一文言は 1 つの金額を決めない。
    expect(finRows.find((r) => r.stockId === 4)?.yutaiYield).toBeNull();
    expect(finRows.find((r) => r.stockId === 3)?.yutaiYield).toBe((1000 / (1000 * 100)) * 100);
  });
});

describe("groupBenefitDisplaySets (月次と repair-CAS の共有集計)", () => {
  const AS_OF = "2026-12-26";
  it("8508の過ぎた単発9/2を9月へ入れず、通常6月は保持する", () => {
    const got = groupBenefitDisplaySets([
      { stockId: 8508, recordMonth: 6, recordDate: null, genreId: 1 },
      { stockId: 8508, recordMonth: 9, recordDate: "2026-09-02", genreId: 1 },
    ], AS_OF);
    expect(got.get(8508)?.yutaiMonths).toBe("[6]");
  });
  it("これから基準日が来る一回限りの優待は、当日までその月とジャンルの一覧に載せる", () => {
    const rows = [
      { stockId: 1, recordMonth: 12, recordDate: "2026-12-31", genreId: 3 },
      { stockId: 1, recordMonth: 0, recordDate: null, genreId: 5 },
    ];
    expect(groupBenefitDisplaySets(rows, "2026-12-31").get(1)).toEqual({ yutaiMonths: "[12]", yutaiGenreIds: "[3,5]" });
    expect(groupBenefitDisplaySets(rows, "2027-01-01").get(1)).toEqual({ yutaiMonths: null, yutaiGenreIds: "[5]" });
  });
  it("銘柄ごとに月・ジャンルを昇順・重複なし JSON にする", () => {
    const got = groupBenefitDisplaySets([
      { stockId: 1, recordMonth: 9, recordDate: null, genreId: 3 },
      { stockId: 1, recordMonth: 3, recordDate: null, genreId: 3 },
      { stockId: 1, recordMonth: 9, recordDate: null, genreId: 5 },
      { stockId: 2, recordMonth: 2, recordDate: null, genreId: 7 },
    ], AS_OF);
    expect(got.get(1)).toEqual({ yutaiMonths: "[3,9]", yutaiGenreIds: "[3,5]" });
    expect(got.get(2)).toEqual({ yutaiMonths: "[2]", yutaiGenreIds: "[7]" });
  });

  it("行が無い銘柄は載らない (呼び出し側が null にする)", () => {
    const got = groupBenefitDisplaySets([{ stockId: 1, recordMonth: 3, recordDate: null, genreId: 3 }], AS_OF);
    expect(got.has(2)).toBe(false);
    expect(got.get(2)?.yutaiMonths ?? null).toBeNull();
  });

  it("phantom 削除の post-image で月が縮む (8022 の 9 月幽霊を落とす形)", () => {
    // 3 月行だけ残った post-image → [3]。削除前の [3,9] は残さない。
    const got = groupBenefitDisplaySets([
      { stockId: 1461, recordMonth: 3, recordDate: null, genreId: 10 },
      { stockId: 1461, recordMonth: 3, recordDate: null, genreId: 12 },
    ], AS_OF);
    expect(got.get(1461)).toEqual({ yutaiMonths: "[3]", yutaiGenreIds: "[10,12]" });
  });
});
