/**
 * 自社株買い (自己株式取得) 関連開示のタイトル判定 (決定論的。ルール1/2)。
 *
 * PDF 原本アーカイブ (`ir_buyback_pdf_archive`) の対象選定と種別付けに使う。
 * 判定はタイトルの語だけに基づく。対象でない開示は `null` を返し、
 * それらしい種別を推測で付けない。
 *
 * 対象は「開示した会社自身が買い手になる自己株式の取得」のライフサイクル
 * (決議・状況・結果・終了・変更/中止) に限る:
 * - 自己株式の処分 (譲渡制限付株式報酬・第三者割当等) は買い戻しではない
 * - 自己株式の消却単体は取得ではない (取得決議と同居する場合は対象)
 * - 他社/子会社の自己株式公開買付けへの「応募」は売り手側の開示なので対象外
 *
 * 2026-11-29 に本番 ir_disclosures の直近 45 日の実タイトル
 * (「自己株式」を含む 1,098 件) で規則を検証した。
 */

export const BUYBACK_KINDS = [
  "resolution",
  "status",
  "result",
  "completion",
  "change_cancel",
  "other",
] as const;

export type BuybackKind = (typeof BUYBACK_KINDS)[number];

export interface BuybackTitleClassification {
  kind: BuybackKind;
  isCorrection: boolean;
}

/** NFKC 正規化 + 空白除去 (全角英数・語中スペースの表記揺れ吸収)。 */
export function normalizeBuybackTitle(title: string): string {
  return title.normalize("NFKC").replace(/\s+/g, "");
}

/**
 * 処分が主題のタイトルでも、取得の決定・状況・終了等を併記するものは
 * 取得ライフサイクルの一部として残すための強い取得マーカー。
 */
const STRONG_ACQUISITION_MARKER =
  /取得に係る事項の決定|取得にかかる事項の決定|取得状況|取得終了|取得結果|自己株式の取得及び|自己株式取得に関する|自己株式の取得に関する|買付けに関する|買付に関する/;

/**
 * タイトルがアーカイブ対象 (自己株式取得関連) かを判定する。
 * 対象外は false。境界ケースを「対象らしい」として含めない。
 */
export function isBuybackAcquisitionTitle(title: string): boolean {
  const t = normalizeBuybackTitle(title);
  if (!t.includes("自己株式")) return false;
  const hasAcquisition =
    t.includes("取得") || t.includes("買付") || t.includes("買い付け");
  if (!hasAcquisition) return false;
  // 他社・子会社の買戻しへの応募 (売り手側) は自社株買いではない。
  if (t.includes("応募")) return false;
  // 処分が主題で強い取得マーカーが無いものは買い戻しではない。
  if (t.includes("処分") && !STRONG_ACQUISITION_MARKER.test(t)) return false;
  return true;
}

/**
 * 対象タイトルの種別を決める。優先順位は
 * 終了 > 状況 > 結果 > 変更・中止 > 決議 > その他。
 * 対象外タイトルには `null` を返す (種別を捏造しない)。
 */
export function classifyBuybackTitle(
  title: string
): BuybackTitleClassification | null {
  if (!isBuybackAcquisitionTitle(title)) return null;
  const t = normalizeBuybackTitle(title);
  const isCorrection = t.includes("訂正");
  if (
    t.includes("取得終了") ||
    t.includes("取得の終了") ||
    t.includes("買付けの終了") ||
    t.includes("買付の終了")
  ) {
    return { kind: "completion", isCorrection };
  }
  if (t.includes("取得状況")) return { kind: "status", isCorrection };
  if (
    t.includes("取得結果") ||
    t.includes("買付け結果") ||
    t.includes("買付結果")
  ) {
    return { kind: "result", isCorrection };
  }
  if (
    t.includes("変更") ||
    t.includes("中止") ||
    t.includes("取消") ||
    t.includes("取り消し") ||
    // 取得枠の拡大は既存決議の変更 (実タイトル「自己株式の取得枠拡大…」)。
    t.includes("取得枠拡大")
  ) {
    return { kind: "change_cancel", isCorrection };
  }
  if (
    t.includes("決定") ||
    t.includes("決議") ||
    t.includes("取得に係る事項") ||
    t.includes("取得にかかる事項") ||
    t.includes("買付けに関する") ||
    t.includes("買付に関する") ||
    t.includes("取得に関する") ||
    t.includes("取得及び") ||
    // 「取得(代物弁済)に関する」「取得および…買付けならびに…に関する」
    // のように取得と「に関する」が離れる決議告知。状況・終了・結果・
    // 変更は上で判定済みなので、ここに来る取得告知は決議として扱う。
    ((t.includes("取得") || t.includes("買付け") || t.includes("買付")) &&
      t.includes("に関する"))
  ) {
    return { kind: "resolution", isCorrection };
  }
  return { kind: "other", isCorrection };
}
