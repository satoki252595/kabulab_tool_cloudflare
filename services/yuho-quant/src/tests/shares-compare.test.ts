import { describe, expect, it } from "vitest";
import { summarizeErrors } from "../services/shares-compare.js";

describe("summarizeErrors", () => {
  it("相対誤差の分布と帯域シェアを出す", () => {
    const pairs = [
      { code: "1", periodEnd: "2026-03-31", formalOutstanding: 100, impliedShares: 100, splitWindow: false },
      { code: "2", periodEnd: "2026-03-31", formalOutstanding: 100, impliedShares: 110, splitWindow: false },
      { code: "3", periodEnd: "2026-03-31", formalOutstanding: 100, impliedShares: 200, splitWindow: true },
    ];
    const s = summarizeErrors(pairs);
    expect(s.n).toBe(3);
    expect(s.median).toBeCloseTo(0.1);
    expect(s.within1Pct).toBeCloseTo(1 / 3);
    expect(s.over20Pct).toBeCloseTo(1 / 3);
  });

  it("空なら null 統計を返す (0 で埋めない)", () => {
    const s = summarizeErrors([]);
    expect(s).toEqual({ n: 0, median: null, mean: null, p10: null, p25: null, p75: null, p90: null,
      within1Pct: null, within5Pct: null, over20Pct: null });
  });
});
