/**
 * 題名に「優待」が無い適時開示から、本文で優待の変更を知らせているものを見つける。
 *
 * 優待の変更は、題名に出ないことがある。配当や株式分割のお知らせの一節で知らせる、「株主プレミアム」の
 * ような別の名前で始める、題名が長くて「優待」の手前で切れている、の 3 通り。選ぶのは機械で、優待の行が
 * 変わるかどうかを決めるのは読み手 (`docs/disclosure-update-task.md`)。
 */
import { foldText } from "./disclosure-update.js";

/** 発表済みの内容をまとめ直す資料。変更そのものは、別の開示で知らされている。 */
const REFERENCE_TITLE = /決算短信|決算の?(?:ハイライト|概要|説明|補足)|資料|説明会|動画|書き起[こし]|質疑|質問|FAQ|Q&(?:amp;)?A|成長可能性|資本コスト|上場維持|月次|中期経営計画|統合報告/u;
/** ほかの開示を題名で指しているだけの部分。 */
const CITED_TITLE = /「[^「」]*優待[^「」]*」/gu;
/** 優待のことを書いた文の中の、変更を表す言葉まで。 */
const CHANGE = /優待[^。]{0,40}?(?:変更|廃止|導入|新設|拡充|見直|再開|休止|中止|終了|縮小|取りやめ|影響|適用|実施)/gu;
/** 会計の話 (引当金や費用が増えた) は、優待の内容の変更ではない。 */
const ACCOUNTING = /引当金|費用/u;

/** 発表済みの内容をまとめ直す資料 (決算短信・説明資料・質問への回答など) の題名か。 */
export const isReferenceTitle = (title: string): boolean => REFERENCE_TITLE.test(foldText(title));

/** 本文で、優待制度の変更や、変更が無いことを知らせているか。 */
export function reportsBenefitChange(text: string): boolean {
  const matches = foldText(text).replace(CITED_TITLE, "").match(CHANGE);
  return matches !== null && matches.some((match) => !ACCOUNTING.test(match));
}

/** これより長い開示は、読み手に全文を渡さない (文字)。 */
const LONG_TEXT = 8_000;
/** 優待に触れている箇所の前後に残す長さ (文字)。 */
const CONTEXT = 1_000;

/**
 * 公開買付けや合併のように長い開示から、優待に触れている箇所を前後の文ごと抜き出す。
 * 短い開示は全文のまま返す。
 */
export function benefitPassages(text: string): string {
  if (text.length <= LONG_TEXT) return text;
  const passages: { start: number; end: number }[] = [];
  for (const { index } of text.matchAll(/優待/gu)) {
    const start = Math.max(0, index - CONTEXT), end = Math.min(text.length, index + CONTEXT), last = passages.at(-1);
    if (last !== undefined && start <= last.end) last.end = end;
    else passages.push({ start, end });
  }
  return passages.map(({ start, end }) => text.slice(start, end)).join("\n\n（中略）\n\n");
}
