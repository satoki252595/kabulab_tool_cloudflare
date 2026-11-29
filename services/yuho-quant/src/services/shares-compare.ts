/**
 * 「純利益 ÷ EPS」代用値と EDINET 正式値 (発行済−自己株式) の誤差集計。
 * 純粋関数のみ (取得は CLI 側)。代用値は期中平均・分割調整後の株数であり、
 * 正式値は期末の実株数なので、両者の差は定義差を含む — ここでは分布として
 * そのまま出す (どちらかへ寄せた補正はしない)。
 */
export interface ComparePair {
  code: string;
  periodEnd: string;
  /** 正式値: 期末の発行済 (普通株) − 自己株式等合計 */
  formalOutstanding: number;
  /** 代用値: 純利益 ÷ EPS */
  impliedShares: number;
  /** 期末→提出日の間に分割/併合らしい段差 (提出日現在/期末現在の比) がある */
  splitWindow: boolean;
}

export interface ErrorSummary {
  n: number;
  median: number | null;
  mean: number | null;
  p10: number | null;
  p25: number | null;
  p75: number | null;
  p90: number | null;
  within1Pct: number | null;
  within5Pct: number | null;
  over20Pct: number | null;
}

function percentile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[idx];
}

export function summarizeErrors(pairs: readonly ComparePair[]): ErrorSummary {
  const errs = pairs
    .map((p) => p.impliedShares / p.formalOutstanding - 1)
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (errs.length === 0) {
    return { n: 0, median: null, mean: null, p10: null, p25: null, p75: null, p90: null, within1Pct: null, within5Pct: null, over20Pct: null };
  }
  const share = (pred: (v: number) => boolean) => errs.filter(pred).length / errs.length;
  return {
    n: errs.length,
    median: percentile(errs, 0.5),
    mean: errs.reduce((s, v) => s + v, 0) / errs.length,
    p10: percentile(errs, 0.1),
    p25: percentile(errs, 0.25),
    p75: percentile(errs, 0.75),
    p90: percentile(errs, 0.9),
    within1Pct: share((v) => Math.abs(v) <= 0.01),
    within5Pct: share((v) => Math.abs(v) <= 0.05),
    over20Pct: share((v) => Math.abs(v) > 0.2),
  };
}
