/**
 * 掲載の表から、株を買った人が1回に受け取る額を1つ読む純関数群。
 *
 * 厳密判定 (`qualifyCompanyPerGrantValue`) は、額が2つ以上並ぶ文・選ぶ優待・「約」のある文を、使い方の
 * 説明にある額や語 (「1円単位」「カタログから選択」「約6か月」) が理由でもすべて未確定にする。ここでは
 * 掲載文を次の順に読み替え、読み替えた文を同じ厳密判定に通す:
 *   1. 表の折り返しをつなぎ、単価×枚数を1回分の額にし、額の無い手続きの説明を外す
 *   2. 保有期間で内容が変わる優待は、いちばん短い保有期間の区分だけを残す
 *   3. 額だけの行 (「3,000円相当」) が先にあれば、それが受け取る額。続く行は品や使い方の説明
 *   4. 1つを選ぶ優待は、どれを選んでも同じ額ならその額、違えばいちばん低い額の物だけを残す
 *   5. ポイントは、円の換算が書かれているときだけ円で読む
 * 書かれていない額は作らない。読み替えても1つに決まらなければ未確定のまま。人によって違う額になる
 * 優待では、どの額を選んだか (保有期間・選ぶ物・「約」) を `ValueBasis` として額に添える。
 */
import { canonicalGrantText, joinSplitDelivery, normalizeNumeric } from "./grant-amount.js";
import {
  faceAmounts, grantAmountCandidates, headedDescription, isLotteryPrizeAmount, qualifyCompanyPerGrantValue, splitHeadedDescription,
  unavailableHold, type PerGrantContext,
} from "./estimated-value-guard.js";
import type { ValueBasis } from "../src/public-facts.js";

const TERM = String.raw`(?:半年|[0-9]+\s*(?:年|[かカヵケヶ箇ｹ]?月))`;
const LIMIT = "(?:以上|未満|以下|超)";
const COUNTED = String.raw`[0-9]\s*(?:枚|個|口|冊|本|セット|点)`;
/** 額か、額になり得るポイント。 */
const AMOUNT = /[0-9]\s*(?:万|千)?\s*円|[0-9]\s*(?:ポイント|pt|マイル)/i;
/** 補足の始まり。区分の中身はここで終わる。 */
const NOTE_LINE = /^\s*(?:※|＊|\*|■|◇|◆|●|○|《|〈|【|[(（]注)/;
/** 並べた品の印。「1、」「①」「・」「A、」は別の並びとして数える。 */
const LIST_MARKS = [/^\s*[0-9]{1,2}\s*(?:、|[.．)）](?![0-9]))/, /^\s*[①②③④⑤⑥⑦⑧⑨⑩]/, /^\s*・/, /^\s*[(（]?[A-ZＡ-Ｚ]\s*[、.．:：)）]/];
const markOf = (line: string): number => LIST_MARKS.findIndex((mark) => mark.test(line));

/** 見出しの区分が求める最短の保有月数。「3年未満」「初年度」のように買ったばかりでもよい区分は 0。期間が無ければ null。 */
function holdingMonthsOf(label: string): number | null {
  const text = normalizeNumeric(label), months = (term: string): number =>
    term === "半年" ? 6 : Number(/[0-9]+/.exec(term)![0]) * (/年/.test(term) ? 12 : 1);
  const range = new RegExp(String.raw`([0-9]+)\s*[~〜～－-]\s*[0-9]+\s*年\s*(?:未満|以下)`).exec(text);
  if (range !== null) return Number(range[1]) * 12;
  const least = new RegExp(String.raw`(${TERM})[^、,・0-9]{0,6}?(?:以上|超)`).exec(text);
  if (least !== null) return months(least[1]);
  const later = /([0-9]+)\s*年目\s*以降/.exec(text);
  if (later !== null) return (Number(later[1]) - 1) * 12;
  return new RegExp(String.raw`初年度|${TERM}[^、,・0-9]{0,6}?(?:未満|以下)`).test(text) ? 0 : null;
}

// ---- 1. 整える ----

const OR = "または|もしくは|又は|あるいは";
/** 寄付する額 (寄付1,000円相当)。受け取る物の額ではない。 */
const DONATED = /(寄付|寄附|募金)((?:(?!選|から|または)[^0-9、。\n]){0,6})[0-9][0-9,]*\s*円(?:相当分?|分)?/g;
/** 節の見出し。次の見出しまでが同じ節。 */
const SECTION = /^\s*[■◆◇●《＜〈]/;
/** 保有期間の数え方・贈る時期・使える場所の節。額の無い行は、受け取る額を変えない。 */
const PROCEDURE = /^\s*[■◆◇●《＜〈]?\s*(?:継続保有|長期保有|保有(?:期間|年数|継続)|(?:贈呈|送付|発送|発行|進呈|案内|配布|配付|申込|有効|利用|交換)(?:時期|方法|期限|期間|予定|可能|案内))/;
/** 番号で選ぶ文 (「県内在住の場合、1、2より選択可」)。手続きの節にあっても残す。 */
const NUMBERED_CHOICE = /[0-9①-⑩]\s*(?:より|から|または|を|の)[^。\n]{0,6}選/;
/** 額の直後に置かれた税の注記 (4,800円［税込］相当)。 */
const TAX_NOTE = /(?<=円)\s*[[［(（]\s*(?:税込み?|税抜き?|税別|消費税込み?)\s*[\]］)）]\s*(?=相当|分|券|の)/g;

/** 表の折り返し・税の注記・手続きの説明を外し、単価×枚数を1回分の額にする。 */
function tidy(title: string, body: string): string {
  // 「レストラン優待券（1枚3,000円相当）」のように、1枚の額が見出しだけにある表。
  const unit = /1\s*枚\s*(?:当たり|あたり|当り|につき)?\s*[0-9][0-9,]*\s*円(?:相当|分|券)/.exec(normalizeNumeric(title));
  const text = normalizeNumeric(body)
    .replace(/円[^\S\n]*\n[^\S\n]*(?=以上|以下|未満|超|ごと|毎|につき)/g, "円")
    .replace(TAX_NOTE, "")
    // 「500円(年間 1,000円相当)」は「500円相当(年間 1,000円相当)」と同じ。
    .replace(/^([\s■・]*[0-9][0-9,]*\s*円)(?=\s*[(（]年間[^)）\n]*円(?:相当|分)[)）])/gm, "$1相当")
    .replace(/[0-9][0-9,]*\s*円単位/g, "")
    .replace(DONATED, "$1$2")
    .replace(/(?:月額|通常(?:価格|月額|年額|料金)?|参考価格)\s*[:：]?\s*(?:税込\s*)?[0-9][0-9,]*\s*円(?:相当|分)?/g, "");
  let procedure = false;
  return canonicalGrantText(unit === null ? text : `${text}\n※${unit[0]}`).split("\n").filter((line) => {
    if (SECTION.test(line) || PROCEDURE.test(line)) procedure = PROCEDURE.test(line);
    return !procedure || AMOUNT.test(line) || NUMBERED_CHOICE.test(line);
  }).join("\n");
}

// ---- 2. 保有期間 ----

type Tier = { months: number; content: string[] };

const BRACKET = /^\s*【([^】\n]*)】(.*)$/;
const LINE_TIER = new RegExp(
  String.raw`^[\s・◇◆●○■]*(?:継続して\s*)?(?:(?:継\s*続)?保有(?:期間|年数)?\s*[:：]?\s*)?((?:初年度\s*(?:[(（][^)）]*[)）])?)|[0-9]+\s*年目\s*以降\s*(?:[(（][^)）]*[)）])?|(?:[0-9]+\s*[~〜～－-]\s*)?${TERM}\s*${LIMIT}(?:\s*${TERM}\s*(?:未満|以下))?)(?:継続)?(?:保有)?(?:の?株主(?:様|さま)?)?\s*[:：]?\s*(?!とは|は[、,]|の場合)(\S.*)$`);

/** 保有期間の区分を読む。区分の外の文は `before` (最初の区分より前) と `notes` (最後の区分より後の補足)。 */
function readTiers(lines: readonly string[]): { before: string[]; tiers: Tier[]; notes: string[] } | null {
  const bracket = (line: string): { months: number; rest: string } | null => {
    const m = BRACKET.exec(line), months = m === null ? null : holdingMonthsOf(m[1]);
    return m === null || months === null || /^とは/.test(m[2]) ? null : { months, rest: m[2].replace(/^\s*※\s*$/, "") };
  };
  const heads = lines.flatMap((line, at) => { const head = bracket(line); return head === null ? [] : [{ at, ...head }]; });
  if (heads.length > 0) {
    const tiers = heads.map((head, i): Tier & { end: number } => {
      const own = lines.slice(head.at + 1, heads[i + 1]?.at);
      // 最後の区分の中身は、額の行を1つ読んだ後の最初の補足まで。
      const amount = head.rest !== "" && AMOUNT.test(head.rest) ? -1 : own.findIndex((line) => AMOUNT.test(line));
      const note = own.findIndex((line, k) => k > amount && NOTE_LINE.test(line));
      const size = i + 1 < heads.length || note < 0 ? own.length : note;
      return { months: head.months, content: [head.rest, ...own.slice(0, size)].filter((line) => line.trim() !== ""), end: head.at + 1 + size };
    });
    return { before: lines.slice(0, heads[0].at), tiers, notes: lines.slice(tiers[tiers.length - 1].end) };
  }
  const found = lines.flatMap((line, at) => {
    const m = LINE_TIER.exec(line), months = m === null ? null : holdingMonthsOf(m[1]);
    return m === null || months === null || !(AMOUNT.test(m[2]) || new RegExp(COUNTED).test(m[2])) ? [] : [{ at, months, content: [m[2]] }];
  });
  if (found.length === 0) return null;
  const at = new Set(found.map((t) => t.at));
  return { before: lines.slice(0, found[0].at), tiers: found.map(({ months, content }) => ({ months, content })), notes: lines.slice(found[0].at).filter((_line, i) => !at.has(found[0].at + i)) };
}

/** 「【3年未満保有】優待品はありません」の区分は、その区分の人が受け取れないので数えない。 */
const openTiers = (tiers: readonly Tier[]): Tier[] => tiers.filter((t) => !t.content.some((line) => /ありません|対象外|なし$/.test(line)));

/** 長く持つ人だけへの上乗せ (「※3年以上保有の株主様には2,000円相当を加えて贈呈」「1年以上継続保有 1,000円の食事券を増額」)。 */
const LONG_HOLDER = new RegExp(String.raw`${TERM}[^。\n]{0,12}?(?:以上|超)`);
const isAddition = (line: string): boolean => LONG_HOLDER.test(line) && AMOUNT.test(line) && (NOTE_LINE.test(line) || /増額|追加|加算|上乗せ|加えて/.test(line));

/** 保有期間で内容が変わる優待から、いちばん短い期間の区分だけを残す。変わらない優待はそのまま返す。 */
function readShortestHolding(body: string): { body: string; months: number | null } | null {
  const lines = body.split("\n"), read = readTiers(lines);
  if (read === null) {
    const kept = lines.filter((line) => !isAddition(line));
    return kept.length === lines.length ? { body, months: null } : { body: kept.join("\n"), months: 0 };
  }
  const { before, tiers, notes } = read, base = before.some((line) => AMOUNT.test(line));
  const open = openTiers(tiers);
  // 「※5年未満保有は、上記と同様 / 【5年以上保有】 / 30,000円相当」。短く持つ人の額は、別の株数の文にしか無い。
  if (!base && open.length === 1 && tiers.length === 1) return [...before, ...notes].some((line) => /未満[^。\n]{0,8}(?:同様|上記)/.test(line)) ? null : { body, months: null };
  // 条件なしの額と「N年未満」の区分が両方あると、どちらを受け取るのか決まらない。
  const all: Tier[] = [...(base ? [{ months: 0, content: [...before] }] : []), ...open];
  if (all.length === 0) return null;
  const least = Math.min(...all.map((t) => t.months)), shortest = all.filter((t) => t.months === least);
  if (shortest.length !== 1 || !shortest[0].content.some((line) => AMOUNT.test(line) || new RegExp(COUNTED).test(line))) return null;
  const lead = base ? [] : before, content = shortest[0].content;
  // 「1点を選択 / 1、商品券 / 2、特産品 / 【2年未満】 8,000円相当」の額は、最後の選択肢のものではなく、どれを選んでも同じ額。
  const kept = BARE_AMOUNT.test(content[0]) && lead.some((line) => markOf(line) >= 0) ? [...content, ...lead] : [...lead, ...content];
  return { body: [...kept, ...notes.filter((line) => !isAddition(line))].join("\n"), months: least };
}

/**
 * 「1,000株以上を3年以上継続して保有されている株主様を対象」だけの行。数え方の説明 (「3年以上とは、…」) は当てはまらない。
 * 月数の条件は「2回目は3か月以上、以後は6か月以上」のように権利月で変わる書き方があるので、年数だけを読む。
 */
const REQUIRED_YEARS = /^[\s・]*(?:[^、。\n]{0,24}を\s*)?(?:同一の?\s*株主番号で[^、。\n]{0,14}?)?(?:継続して\s*)?([0-9]+)\s*年\s*以上\s*(?:継続して|連続して|の継続)?\s*(?:保有|所有|記載または記録)(?:され(?:ている|た)|する|している)?\s*(?:の?株主(?:様|さま)?)?\s*(?:を対象|が対象|に限る)?[\s。]*$/m;

/**
 * 書かれた額を受け取るのに要る最短の保有月数。条件の記載が無ければ 0。
 * 「長期保有者向け」とだけ書かれ、期間が読めないときは null。
 */
export function minimumHoldingMonths(description: string): number | null {
  const { heading, body } = splitHeadedDescription(description);
  const read = readTiers(tidy(heading ?? "", body).split("\n"));
  if (read !== null) {
    if (read.before.some((line) => AMOUNT.test(line))) return 0;
    const open = openTiers(read.tiers);
    return open.length === 0 ? null : Math.min(...open.map((t) => t.months));
  }
  const title = normalizeNumeric(heading ?? "");
  if (/長期/.test(title) && !/長期[^)）】]{0,8}あり/.test(title)) {
    const stated = new RegExp(String.raw`(${TERM})\s*以上`).exec(normalizeNumeric(body));
    return stated === null ? null : holdingMonthsOf(stated[0]);
  }
  const required = REQUIRED_YEARS.exec(normalizeNumeric(body));
  return required === null ? 0 : Number(required[1]) * 12;
}

// ---- 5. 約・ポイント ----

/** 「1ポイント=1円」「1ポイント≒1円相当」「1ポイント1円相当」「1マイル=1円」。 */
const POINT_RATE = /1\s*(?:ポイント|pt|マイル)\s*(?:[=＝]\s*1\s*[^\s=＝0-9、。]{0,14}ポイント\s*)?(?:[=＝:：は]|当たり|あたり|当り|につき)?\s*(約|≒)?\s*1\s*円(?:相当|分)?/gi;

/** 「約」「≒」の付いた額を、書かれた数字で読む。額に掛からない「約」(約12か月・約500店舗) と、手続きの「別途」は判定から外す。 */
function readApproximate(text: string): string {
  return normalizeNumeric(text)
    .replace(/(?:約|≒|およそ)\s*(?=[0-9][0-9,]*\s*(?:万|千)?\s*円)/g, "")
    .replace(/約(?:束|\s*(?=(?:数|半|[0-9][0-9,.]*\s*(?!(?:枚|個|口|冊|本|セット|回)))))/g, "")
    .replace(/別途(?=\s*(?:必要|ご?案内|お?知らせ|ご?通知|送付|発送|郵送|お送り|ご?連絡|手続))/g, "");
}

/** 円に当たる額が書かれているポイントを円で読む。買い物で付く「ポイント還元」と、交換の刻み (500ポイント単位) は読まない。 */
function readPointsAsYen(text: string): string {
  // 「250ポイント（8,000円相当）」「2,000ポイント＝2,000円相当」
  const stated = text
    .replace(/(?<![0-9.,])(?!1\s*(?:ポイント|pt))[0-9][0-9,]*\s*(?:ポイント|pt)\s*[(（]\s*([0-9][0-9,]*\s*円(?:相当|分))\s*[)）]/gi, "$1")
    .replace(/(?<![0-9.,])(?!1\s*(?:ポイント|pt))([0-9][0-9,]*)\s*(?:ポイント|pt)\s*[=＝]\s*(\1\s*円(?:相当|分))/gi, "$2");
  if (![...stated.matchAll(POINT_RATE)].length) return stated;
  return stated.replace(POINT_RATE, "").replace(/(?<![0-9.,])([0-9][0-9,]*)\s*(?:ポイント|pt|マイル)(?![0-9A-Za-z])(?!.{0,6}(?:還元|倍))(?!\s*(?:単位|ごと|毎|以上|から))/gi, "$1円相当");
}

// ---- 3. 額だけの行 / 4. 選択 ----

const CHOICE = /選択|選べる?|お?選び|どちらか|いずれか|の(?:中|うち)から\s*[1一]/;
const CHOICE_ALL = /(?:お)?(?:選択|選べる?|選び|どちらか|いずれか)|[①②③④⑤⑥⑦⑧⑨⑩]/g;
/** 品名の無い、額だけの行 (「3,000円相当」「2枚/1,100円相当」「1,500円相当 (年間 3,000円相当)」)。 */
const BARE_AMOUNT = new RegExp(String.raw`^[\s■・◇◆●○(（]*(?:${COUNTED.replace("[0-9]", "[0-9]+")}\s*[/／]?\s*)?[0-9][0-9,]*\s*(?:万|千)?\s*円\s*(?:相当分?|分)[\s)）]*(?:[(（]年[^)）]*[)）])?\s*(?:※[0-9]?)?\s*$`);
/** ほかの品と引き換えられるという補足。続く品の一覧は、受け取る額を変えない。 */
const EXCHANGE = /(?:代替|引き?換え|交換|代えて|代わりに).{0,20}(?:可能|でき|出来)/;

/** 受け取る額が額だけの行に書かれていれば、その行までを残す。額の付いた上乗せが後ろに続けば決めない。 */
function readLeadAmount(lines: readonly string[]): string[] | null {
  const at = lines.findIndex((line) => AMOUNT.test(line));
  if (at < 0 || !BARE_AMOUNT.test(lines[at]) || lines.slice(0, at).some((line) => markOf(line) >= 0)) return null;
  const after = lines.slice(at + 1), lead = faceAmounts(lines[at])[0];
  if (after.some((line) => AMOUNT.test(line) && (/^\s*[+＋]|さらに|加えて|併せて|あわせて|追加/.test(line) || (BARE_AMOUNT.test(line) && faceAmounts(line)[0] !== lead)))) return null;
  return lines.slice(0, at + 1);
}

/** 引き換えの補足と品の一覧を外す。前に額が書かれているときだけ。 */
function dropExchange(lines: readonly string[]): string[] {
  const at = lines.findIndex((line, i) => EXCHANGE.test(line) && NOTE_LINE.test(line) && lines.slice(0, i).some((l) => faceAmounts(l).length > 0));
  if (at < 0) return [...lines];
  const next = lines.findIndex((line, i) => i > at && /^\s*■/.test(line));
  return [...lines.slice(0, at), ...(next < 0 ? [] : lines.slice(next))];
}

/** 1行の中で、額の付いた物のほかに額の無い物も選べる (「ギフト券 3,000円分または商品を選択」「1,500円相当、自社商品、寄付」)。 */
const OTHER_GOODS = new RegExp(String.raw`円\s*(?:相当分?|分|券)[\s)）]*(?:の[^、。\n]{0,12}?)?(?:[、,/／]|${OR})[\s、]*(?!寄付|寄附|募金)[^\s、。)）]|(?:${OR})(?![^\n]*(?:選択|選べ|選び)[^\n]*円)[^\n]*円\s*(?:相当|分|券)|円\s*[~〜～－-]\s*[0-9]`);
/** 選んでも品物は届かない物。額は書かれていない。 */
const DEPOSIT = /預金|金利/;
/** 中身の一部にしか額が無い物 (「りんご 5kg＋ギフトカード 3,000円相当」「商品券 1,000円相当とお菓子」)。全体の額は分からない。 */
const PARTLY_PRICED = /[+＋]|円\s*(?:相当分?|分)?\s*と(?!交換|し|な|は)/;
/** 券の一部とだけ引き換える物 (「特産牛肉 15,000円相当（内5枚と交換）」)。残りの券も手元に残るので、単独で受け取る物ではない。 */
const PART_EXCHANGE = /(?:内|うち)\s*[0-9]+\s*枚と\s*(?:交換|引き?換え)/;

/** 1つを選ぶ優待を、受け取る1つだけの文にする。`varies` は選ぶ物で額が変わるか。 */
function readChoice(lines: readonly string[]): { lines: string[]; varies: boolean } | null {
  const faces = (part: readonly string[]): number[] => [...new Set(faceAmounts(part.join("\n")))];
  const plain = (part: readonly string[]): string[] => part.map((line) => line.replace(CHOICE_ALL, ""));
  // 選ぶ文とつながらない並びに額の付いた物があれば (「1、優待券 1,000円相当 / 2、新潟米 3kg」)、どちらをもらうのか決まらない。
  const unclear = (part: readonly string[]): boolean => part.some((line) =>
    markOf(line) >= 0 && faces([line]).length > 0 && part.filter((other) => markOf(other) === markOf(line)).length > 1);
  // 選ぶ物の額が本文に無ければ、見出しの額 (「3,000円券」) がどの選択肢のものか分からない。
  if (faces(lines).length === 0) return null;
  const first = lines.findIndex((line) => CHOICE.test(line)), listed = lines.flatMap((line, i) => markOf(line) >= 0 ? [i] : []);
  // 選択肢の中の箇条書き (「2、優待品 / ・カレー / ・ラーメン」) は選択肢ではないので、最初の印と同じ並びだけを数える。
  const sameMark = (at: number[]): number[] => at.filter((i) => markOf(lines[i]) === markOf(lines[at[0]]));
  let starts = sameMark(listed.filter((i) => i > first));
  // 「1、1,100ポイント / 2、1,000円相当 / 1または2を選択」。選ぶ文が一覧の後にある。
  if (starts.length < 2 && first >= 0 && /どちらか|いずれか|または|1\s*[点つ品]/.test(lines[first])) starts = sameMark(listed.filter((i) => i < first));
  if (starts.length < 2) return unclear(lines) ? null : { lines: plain(lines), varies: lines.some((line) => faces([line]).length > 0 && OTHER_GOODS.test(line)) };
  // 最後の選択肢のすぐ次の行の額 (「2、QUOカード / ■500円相当」) は、その選択肢の額。
  const last = starts[starts.length - 1];
  const end = lines.findIndex((line, i) => i > last && NOTE_LINE.test(line) && !(i === last + 1 && AMOUNT.test(line)));
  const stop = end < 0 ? lines.length : end;
  const options = starts.map((at, i) => lines.slice(at, i + 1 < starts.length ? starts[i + 1] : stop)).filter((option) => !PART_EXCHANGE.test(option.join("")));
  const lead = lines.slice(0, starts[0]), outside = [...lead, ...lines.slice(stop)], common = faces(lead);
  if (options.some((option) => faces(option).length > 1 && !/または|もしくは/.test(option.join(""))) || common.length > 1 || unclear(lead)) return null;
  // 1つの選択肢の中の「AまたはB」も選択肢として数える。寄付は受け取る物ではない。
  const amounts = options.map((option) => PARTLY_PRICED.test(option.join("\n")) ? [] : faces(option));
  const known = amounts.flat(), goods = options.filter((option, i) => amounts[i].length > 0 || !/寄付|寄附|募金/.test(option.join("")));
  const picked = /([2-9])\s*[点つ品](?:を)?\s*選/.exec(lead.join("\n")), picks = picked === null ? 1 : Number(picked[1]);
  if (common.length === 1) {
    // 「3,000円相当 / どちらかを選択 / 1、自社商品 / 2、食事券」。額の行に品名があれば、その品と選ぶ品の両方をもらう優待かもしれない。
    const stated = lead.some((line) => faces([line]).length > 0 && (BARE_AMOUNT.test(line) || CHOICE.test(line)));
    return known.every((v) => v === common[0] || v * picks === common[0]) && (known.length === 0 || stated)
      ? { lines: plain(outside), varies: goods.some((option) => DEPOSIT.test(option.join(""))) } : null;
  }
  // 「コースの中から2つ選択」。2つ分の額は、組み合わせで変わる。
  if (known.length === 0 || picks > 1) return null;
  const lowest = Math.min(...known), chosen = options[amounts.findIndex((a) => a.includes(lowest))];
  // 同じ物の説明に、もっと低い合計額がある (一覧は「20,000円分」、説明は「合計10,000円分」)。どちらが正しいか決まらない。
  if ([...lines.join("\n").matchAll(/合計\s*([0-9][0-9,]*)\s*円/g)].some((m) => Number(m[1].replace(/,/g, "")) < lowest)) return null;
  const only = chosen.flatMap((line) => line.split(/または|もしくは/)).filter((part) => faces([part]).every((v) => v === lowest));
  const kept = [only[0].replace(LIST_MARKS[markOf(chosen[0])], ""), ...only.slice(1)];
  return { lines: plain([...lead, ...kept, ...lines.slice(stop)]), varies: goods.length > known.length || new Set(known).size > 1 };
}

/** 額が1つに決まらない書き方: 制度の変更の前と後が並ぶ文、1株あたりのポイント (100ポイント/株)。 */
const UNREADABLE = /変更前[\s\S]*変更後|(?:ポイント|pt)\s*[/／]\s*(?:1\s*)?株/i;
/** 「カレー2個セット / または、申込（2,000円相当）」。前の行の、額の無い物とどちらかを受け取る。 */
const OR_LINE = new RegExp(String.raw`^[\s・]*(?:${OR})`);
const offersOther = (text: string): boolean => text.split("\n").some((line) => OR_LINE.test(line) && faceAmounts(line).length > 0);
/** 並べた物をすべて受け取る (「※1、2のいずれも贈呈」)。見出しに「選択制」とあっても選ぶ優待ではない。 */
const ALL_GIVEN = /いずれも(?:贈呈|進呈)/;
/** 「前年の12月末、及び翌6月末に連続して株主名簿に記載されている株主にのみ贈呈」。1回目の権利日だけでは受け取れない。 */
const TWO_RECORDS = /([0-9]{1,2})\s*月末[^。\n]{0,4}(?:及び|と)[^。\n0-9]{0,3}([0-9]{1,2})\s*月末に連続して[^。\n]{0,24}のみ/;

export type AmountReading = { description: string; holdingMonths: number | null; choiceVaries: boolean };

/** 額が1つに決まらない掲載文を、株を買った人が受け取る1つの額の文へ読み替える。読み替えられなければ null。 */
export function readShareholderAmount(description: string): AmountReading | null {
  const { heading, body, malformed } = splitHeadedDescription(description);
  if (malformed || UNREADABLE.test(body)) return null;
  const tier = readShortestHolding(tidy(heading ?? "", body)), records = TWO_RECORDS.exec(normalizeNumeric(body));
  if (tier === null) return null;
  const between = records === null ? 0 : (Number(records[2]) - Number(records[1]) + 12) % 12;
  const holdingMonths = between > 0 ? Math.max(between, tier.months === null ? 0 : tier.months) : tier.months;
  const title = readApproximate(heading ?? "").replace(CHOICE_ALL, "");
  const lines = dropExchange(canonicalGrantText(readPointsAsYen(readApproximate(tier.body))).split("\n"));
  const reading = (kept: readonly string[], choiceVaries: boolean): AmountReading =>
    ({ description: headedDescription(title, kept.join("\n")), holdingMonths, choiceVaries });
  const lead = readLeadAmount(lines);
  if (lead !== null) return reading(lead.map((line) => line.replace(CHOICE_ALL, "")), false);
  if (!CHOICE.test(`${heading ?? ""}\n${lines.join("\n")}`) || ALL_GIVEN.test(body)) {
    // 選ぶとは書かれていない ①② は、両方もらえる品の番号。額が1つのときだけ番号を外して読む。
    return new Set(faceAmounts(lines.join("\n"))).size > 1 ? null
      : reading(lines.map((line) => line.replace(CHOICE_ALL, "")), offersOther(lines.join("\n")));
  }
  const choice = readChoice(lines);
  return choice === null ? null : reading(choice.lines, choice.varies);
}

/** 権利確定月ごとの内容 (3月分・9月末：・※3月のみ)。月で額が変わるかもしれない。 */
const BY_MONTH = /[0-9]{1,2}\s*月\s*(?:分|のみ|実施|割当|基準|末?\s*(?:[:：]|[)）]))/;
/** 受け取る物の額ではなく、払わずに済む費用や、使うときに払う料金 (入会金 25,000円相当・5,500円相当を無料・優待料金 800円)。 */
const PAID = /(?:入会金|入会費|年会費|登録料|手数料|送料|料金)[^0-9\n]{0,6}[0-9][0-9,]*\s*円|円[^0-9\n]{0,8}(?:無料|免除)/;
/** 決まった会社の口座に株を預けた人や、決まった額の預金がある人だけの優待。申込み・契約をした人だけの額と同じ扱い。 */
const ACCOUNT_ONLY = /口座に[^。\n]{0,24}預け|残高が\s*[0-9][0-9,]*\s*万?円以上/;
/** 応募して抽選で当たる物 (「架空券 3,000円分または商品を選択し応募。抽選あり」)。 */
const CONTEST = /応募[^\n]*抽選|抽選[^\n]*応募/;
/** 「6月：10,000円相当」。届く月ごとの額。 */
const DELIVERY = /^[\s■・◇◆●○]*翌?\s*([0-9]{1,2})\s*月[^0-9\n]{0,6}[:：]/;

/** 読み替えた額が、書かれた額そのものと違う点。無ければ空。 */
function basisOf(description: string, value: number, reading: AmountReading): ValueBasis[] {
  const written = normalizeNumeric(description), yen = [...written.matchAll(/(?:約|≒|およそ)\s*([0-9][0-9,]*)\s*(万|千)?\s*円/g)];
  // 換算率が「≒」なら、ポイントから読んだ額はおおよその額。
  const approximate = yen.some((m) => Number(m[1].replace(/,/g, "")) * (m[2] === "万" ? 10000 : m[2] === "千" ? 1000 : 1) === value)
    || ([...written.matchAll(POINT_RATE)].some((m) => m[1] !== undefined) && !faceAmounts(written).includes(value));
  return [
    ...(reading.holdingMonths === null ? [] : [{ kind: "shortest_holding" as const, months: reading.holdingMonths }]),
    ...(reading.choiceVaries ? [{ kind: "lowest_choice" as const }] : []),
    ...(approximate ? [{ kind: "approximate" as const }] : []),
  ];
}

/** 額の判定。採れるときは、人によって違う額のうちどれを選んだかを `basis` に添える (1つに決まる額なら空)。 */
export type CompanyValueVerdict = { qualified: true; basis: readonly ValueBasis[] } | { qualified: false; code: string; detail: string };

/**
 * company の額として採れるか。要約の取込・全件取込・利回り・公開条件のすべてがこの1関数を使う。
 * 厳密判定を先に見て、落ちたときだけ読み替えた文を同じ厳密判定に通す。
 */
export function qualifyCompanyValue(source: string, value: number | null, context: PerGrantContext): CompanyValueVerdict {
  const description = joinSplitDelivery(source, context.recordMonths);
  const exact = qualifyCompanyPerGrantValue(description, value, context);
  if (exact.qualified) return { qualified: true, basis: offersOther(normalizeNumeric(description)) ? [{ kind: "lowest_choice" }] : [] };
  if (value === null) return exact;
  const reading = readShareholderAmount(description);
  if (reading === null || ACCOUNT_ONLY.test(description) || unavailableHold(normalizeNumeric(description)) !== null || isLotteryPrizeAmount(description, value)) return exact;
  const lines = reading.description.split("\n").filter((line) => AMOUNT.test(line));
  if (lines.some((line) => (PAID.test(line) || CONTEST.test(line)) && faceAmounts(line).includes(value))) return exact;
  // 権利月と違う月に分けて届く優待 (3月の権利で6月と9月) は、1か月分の額が1回の額ではない。
  const delivered = lines.flatMap((line) => { const m = DELIVERY.exec(line); return m === null ? [] : [Number(m[1])]; });
  if (delivered.length > 1 && !(new Set(delivered).size === delivered.length && delivered.every((month) => context.recordMonths.includes(month)))) return exact;
  // 使い方の説明にしか無い額 (1円単位・購入条件) は読み替えで落ちている。月ごとの内容が無ければ、どの月も同じ額。
  const verdict = qualifyCompanyPerGrantValue(reading.description, value, {
    minShares: context.minShares,
    recordMonths: BY_MONTH.test(reading.description) ? context.recordMonths : context.recordMonths.slice(0, 1),
    headings: context.headings?.map((heading) => readApproximate(heading).replace(CHOICE_ALL, "")),
  });
  if (verdict.qualified) return { qualified: true, basis: basisOf(description, value, reading) };
  return reading.choiceVaries ? { qualified: false, code: "choice", detail: "選ぶ物で額が変わるか、額の無い物も選べる" } : exact;
}

/** 読み替えた文にだけ現れる額の候補 (単価×枚数、ポイント×換算率)。 */
export function readingCandidates(description: string): number[] {
  const reading = readShareholderAmount(description), written = grantAmountCandidates(description);
  return reading === null ? [] : grantAmountCandidates(reading.description).filter((value) => !written.includes(value));
}

/**
 * 利回り・スコア計算に使う額。company の非 null 値を取込と同じ判定にかけ、通過分だけ返す。
 * 裸の company スタンプ (旧経路の未認定値) は落とす。不認定・不明は null (no-data) にし、0 にはしない。
 * 公開面は使わない (公開は `trusted-value.ts` の最小境界だけ。判定を bundle に入れない)。
 */
export function trustedCompanyYieldValue(
  row: { description: string; estimatedValue: number | null; estimateValueSource: string | null },
  group: { minShares: readonly number[]; recordMonths: readonly number[] },
): number | null {
  if (row.estimateValueSource !== "company" || row.estimatedValue === null) return null;
  return qualifyCompanyValue(row.description, row.estimatedValue, group).qualified ? row.estimatedValue : null;
}
