/**
 * 会社の適時開示を優待の行へ反映したかどうか。画面 (`app.ts`) と取り込み
 * (`data-scripts/update-from-disclosures.ts`) が同じ対象と状態を使う。
 */

/**
 * 読む対象にする適時開示の起点 (日本時間の公表日)。
 *
 * 2026-10-21 に取得した掲載一覧を 2026-12-25 に突き合わせた結果、それより前の新設・廃止は
 * 掲載側に反映済みだった (新設 97 件中 96 件、廃止 32 件中 29 件)。掲載側の反映が遅れる分を
 * 見込んで 3 週間さかのぼる。
 */
export const DISCLOSURE_BASELINE_DATE = "2026-10-01";

/** 起点の日本時間 0 時。 */
export function disclosureBaseline(): Date {
  return new Date(`${DISCLOSURE_BASELINE_DATE}T00:00:00+09:00`);
}

/** 開示 1 件の扱い。台帳 `yutai_disclosure_reviews.outcome` と同じ値。 */
export type DisclosureOutcome = "reflected" | "no_change" | "held";

/** 台帳に行が無い (まだ読んでいない) 開示は null。 */
export type DisclosureReviewState = { outcome: DisclosureOutcome; recheckOn: string | null } | null;

/** `YYYY-MM-DD` を「YYYY年M月D日」にする。暦日でなければ止める。 */
export function formatJapaneseDate(date: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (parts === null) throw new Error("日付が YYYY-MM-DD ではありません");
  return `${Number(parts[1])}年${Number(parts[2])}月${Number(parts[3])}日`;
}

/** 日時を日本時間の暦日 (YYYY-MM-DD) にする。 */
export function japanDate(at: Date): string {
  return new Date(at.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 画面に出す状態。読んでいない開示を「反映済み」と見せない。 */
export function disclosureReviewLabel(state: DisclosureReviewState): string {
  if (state === null) return "まだ反映していません";
  const next = state.recheckOn === null ? "" : `${formatJapaneseDate(state.recheckOn)}以降に確認し直します`;
  if (state.outcome === "no_change") return "優待の内容は変わりません";
  if (state.outcome === "held") return `まだ始まっていないか、条件がそろっていないため反映していません（${next}）`;
  return next === "" ? "反映済み" : `反映済み（${next}）`;
}
