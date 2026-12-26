/**
 * 見出しに優待の品名があり、本文が額・枚数・保有期間だけの掲載文を、そのまま
 * 「品名 + 量」の説明文にする (決定的。モデルは使わない)。
 *
 * 掲載文の形: `【種別："QUOカード"】` の次に `1,000円相当（年間 2,000円相当）` や
 * `【1年未満保有】` / `500円相当` の組が並び、その後に `■贈呈時期` などの注記が続く。
 * 品名は見出しの中身だけを使い、本文の数字は並びも単位も変えない。注記 (`■` `※` `◇` `《`
 * で始まる段落) の前に読めない行が 1 つでもあれば null を返し、作らない (推測で埋めない)。
 *
 * 注記は説明文に入れない。例外は枚数だけの優待に添えられた `※1枚当たり500円相当`・
 * `※20%割引` で、これが無いと何がもらえるか分からないので品名の後ろに添える。注記に選択・
 * 抽選・申込・保有期間の条件や、受け取れる人を限る言葉があって説明文に書けていないときも null。
 */
import { splitHeadedDescription } from "./estimated-value-guard.js";
import { checkSummary, isSummaryNumbersGrounded, isSummaryPercentGrounded, isVerbatimCopy, itemFixedByShares, missingSummaryConditions } from "./summary-contract.js";

const NUM = "(?:[1-9][0-9]{0,2}(?:,[0-9]{3})+|[1-9][0-9]*)(?:\\.[0-9]+)?";
/** 額・数量の 1 語。`円相当` は `円相当分` とも書かれる。 */
const YEN = `${NUM}\\s*万?円(?:相当分|相当|分|券)?`;
const COUNT = `${NUM}\\s*(?:枚|個|本|冊|袋|箱|缶|セット|kg|g|ポイント|泊|名|人)`;
const TERM = `(?:${YEN}|${COUNT})`;
/** `500円券×2枚`・`1,000円相当 2枚`・`2枚/2,000円相当` のような並び。 */
const TERMS = `${TERM}(?:\\s*[×x/・]?\\s*${TERM})*`;
const MONTH = "(?:1[0-2]|[1-9])月(?:末)?";
const MONTHS = `${MONTH}(?:[・、]\\s*${MONTH})*(?:のみ)?`;
/** 数字も条件も含まない短い中身 (`お菓子` など)。 */
const KIND = "[^()0-9※■【】]{1,14}";
const PAREN = `\\((?:年間?\\s*)?(?:${TERMS}|${MONTHS}|${KIND})\\)`;
/** 量だけの 1 行。`3月末:3,000円相当` のような月の頭書きと、`優待券15枚` の券名は許す。 */
const AMOUNT_LINE = new RegExp(`^(?:${MONTHS}\\s*[:：]\\s*|優待券\\s*)?(?:年間\\s*)?${TERMS}(?:\\s*${PAREN})*$`, "u");
/** `3月分(3,000円相当)` のように、月ごとの額だけを書く行。 */
const MONTH_LINE = new RegExp(`^${MONTH}分\\(${TERMS}\\)$`, "u");
const PAREN_LINE = new RegExp(`^${PAREN}$`, "u");
const PERIOD = "(?:[1-9][0-9]*\\s*(?:年|か月)|半年)";
/** `【1年以上保有株主】`・`【保有期間3年未満】` のような保有期間の見出し。 */
const HOLDING_LINE = new RegExp(`^【(?:保有期間)?(${PERIOD}(?:以上|未満)(?:${PERIOD}未満)?)\\s*(?:継続)?(?:保有)?(?:株主)?】$`, "u");
/** `【初年度付与】`・`【2年目以降進呈】` のように、持ち始めてから何年目かで分ける見出し。 */
const YEAR_LINE = /^【(初年度|[2-9]年目以降)\s*(?:付与|進呈|贈呈)?】$/u;
/** ここから先は説明 (贈呈時期・利用条件など)。 */
const NOTE_LINE = /^(?:[■※◇◆《]|【(?:送付|贈呈|発送|進呈|受取|利用|有効)[^】]*】)/u;
/** 選択・抽選・申込・保有期間のほかに、受け取れる人や内容を変える言い方。説明文に書けないので作らない。 */
const OTHER_CONDITION = /口座|希望|先着|お住まい|在住|別条件|条件あり|別途[^\n]{0,12}[0-9]/u;
/** 1 枚の中身だけを書いた注記の行。`※1、1枚当たり500円相当。` `※25%割引` */
const PIECE_NOTE = new RegExp(`^[※◇■・]\\s*(?:[1-9]、\\s*)?(1枚(?:当たり|につき)?\\s*${NUM}円(?:相当|券|分割引|割引券?|サービス券)|${NUM}%割引券?)。?$`, "u");

/**
 * 品を選ぶ・交換することが注記にだけ書かれているときの、短い言い添え。上から順に最初に当たる 1 つだけ。
 * どれにも当たらない「または」「選択」(使える店・選ぶ範囲など) は、何を選ぶのか決められないので作らない。
 */
const CHOICE_NOTES: readonly (readonly [note: RegExp, item: RegExp, text: string])[] = [
  [/寄付(?:先|を|の|も|など)?[^\n。]{0,24}(?:選択|選べ|選び)|(?:選択|選べ|選び)[^\n。]{0,24}寄付/u, /^(?!.*ポイント)/u, "寄付も選択可"],
  [/(?:商品|グルメ|特産品|優待品|食品ギフト|カタログ)[^\n]{0,160}(?:交換|選択|選べ|選び)/u, /ポイント/u, "商品などを選んで交換"],
  [/好きな(?:商品|ギフト|優待品)(?:を選|と交換)/u, /ギフト|gift/iu, "好きな商品を選べる"],
  [/カタログ(?:ギフト)?(?:の中)?(?:より|から)[^\n。]{0,12}(?:選択|選べ|選び)|◇?商品を(?:1点)?選択|好みの(?:商品|品)を\s*1点/u, /カタログ/u, "商品を選択"],
];

/** 品名に中身を添える。`株主優待券` → `株主優待券(1枚500円相当)`、`優待券(8月末)` → `優待券(8月末・20%割引)`。 */
const annotate = (item: string, note: string): string => (item.endsWith(")") ? `${item.slice(0, -1)}・${note})` : `${item}(${note})`);

/**
 * 見出しから、説明文に書く品名を作る。`QUOカード※9月のみ` や `QUOカード(※長期保有者向け)` の
 * 添え書きは括弧の中へ移し、`※以下の優待を実施` のような本文への前置きは落とす。
 */
export function headingItem(heading: string): string | null {
  // 「割割引」は掲載元の誤記 (株主優待割割引券)。
  const text = heading.normalize("NFKC").replace(/\s+/g, " ").replace("割割引", "割引").trim();
  let main = "", note: string | null = null, depth = 0;
  for (const char of text) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (depth < 0 || "【】■◆◇".includes(char)) return null;
    if (char === "※" && depth === 0 && note === null) { note = ""; continue; }
    const written = char === "※" ? "・" : char;
    if (note === null) main += written; else note += written;
  }
  if (depth !== 0) return null;
  const inner = (part: string) => part.replace(/\(\s*・\s*/g, "(").replace(/\s+([()])/g, "$1").trim();
  main = inner(main).replace(/\((?:以下|下記)[^()]*\)$/, "").trim();
  if (main === "") return null;
  if (note === null || /^(?:以下|下記)の/.test(note.trim())) return main;
  const added = inner(note);
  if (added === "") return null;
  return added.includes("(") ? `${main}・${added}` : annotate(main, added);
}

export type HeadedSummary = {
  /** 説明文。 */
  text: string;
  /** 説明文のうち品名を除いた量 (1 枚の中身を含む)。 */
  quantity: string;
};

/** 掲載文から「品名 + 量」の説明文を作る。対応していない形・要約の契約に合わない文は null。 */
export function compileHeadedSummary(description: string): HeadedSummary | null {
  const headed = composeHeadedSummary(description);
  if (headed === null) return null;
  let { text } = headed;
  if (missingSummaryConditions(description, text).includes("choice_condition_missing")) {
    // 選ぶことだけが抜けているときは言い添える。ほかの条件も抜けていれば、下の検査で落ちる。
    const notes = splitHeadedDescription(description).body.normalize("NFKC").split("\n■継続保有期間について")[0];
    const note = CHOICE_NOTES.find(([pattern, item]) => pattern.test(notes) && item.test(headed.item));
    if (note === undefined) return null;
    text = text.endsWith(")") ? `${text}、${note[2]}` : `${text}(${note[2]})`;
  }
  // 株数は書かないので、受取条件は空でよい (株数が混じれば照合で落ちる)。
  const noRecipient = { minShares: [], recordMonths: [] };
  return checkSummary(text).length > 0 || isVerbatimCopy(text, description) ||
    !isSummaryPercentGrounded(description, text) || !isSummaryNumbersGrounded(description, text, noRecipient) ||
    missingSummaryConditions(description, text).length > 0 ? null : { text, quantity: headed.quantity };
}

/**
 * 品が株数で決まる行 (`QUOカードまたは自社製品` の `QUOカード 1,000円相当`) から、本文に書かれた品名を取り出し、
 * 残りを量だけの行にする。品名は本文の書き方 (`オリジナルQUOカード`) のまま使う。行ごとに違えば null。
 */
function splitFixedItem(lines: readonly string[], fixed: string): { item: string; lines: string[] } | null {
  const items = new Set<string>(), rest: string[] = [];
  for (const line of lines) {
    const at = NOTE_LINE.test(line) || line.startsWith("【") ? -1 : line.indexOf(fixed);
    if (at < 0) { rest.push(line); continue; }
    const found = /^(?:・|[1-9]、)?\s*([^0-9()×]+?)\s*(?:×\s*)?((?:[0-9(].*)?)$/u.exec(line);
    if (found === null || !found[1].includes(fixed)) return null;
    items.add(found[1]);
    if (found[2] !== "") rest.push(found[2]);
  }
  return items.size === 1 ? { item: [...items][0], lines: rest } : null;
}

function composeHeadedSummary(description: string): (HeadedSummary & { item: string }) | null {
  const source = splitHeadedDescription(description);
  if (source.malformed || source.heading === null) return null;
  const fixed = itemFixedByShares(description);
  const read = source.body.normalize("NFKC").replace(/[ヶカヵ]月/g, "か月").split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").replace(/※[0-9]*$/, "").replace(/\[(税抜|税込)\]/g, "($1)").trim())
    // `■3,000円相当` のように、量の行そのものに記号が付くものがある。
    .map((line) => (/^[■・]\s*[0-9優年]/.test(line) && AMOUNT_LINE.test(line.slice(1).trim()) ? line.slice(1).trim() : line))
    .filter((line) => line !== "");
  const split = fixed === null ? null : splitFixedItem(read, fixed);
  const item = split === null ? headingItem(source.heading) : split.item, lines = split === null ? read : split.lines;
  if (item === null || (fixed !== null && split === null) || OTHER_CONDITION.test(lines.join("\n"))) return null;
  const end = lines.findIndex((line) => NOTE_LINE.test(line));
  // 注記の中に量だけの行があるのは、別の優待や段が続いているしるし。
  if (end >= 0 && lines.slice(end).some((line) => AMOUNT_LINE.test(line) || /^[×x]\s*[0-9]/.test(line))) return null;
  const tidy = (line: string) => line.replace(/\s*([×/:])\s*/g, "$1").replace(/(年間?) (?=[0-9])/g, "$1")
    .replace(/(?<=[0-9]) (?=ポイント|万?円|枚)/g, "").replace(/\s+\(/g, "(");
  const groups: { label: string | null; amounts: string[] }[] = [];
  for (const line of end < 0 ? lines : lines.slice(0, end)) {
    const holding = HOLDING_LINE.exec(line), year = YEAR_LINE.exec(line);
    if (holding !== null || year !== null) {
      if (groups.some((group) => group.label === null || group.amounts.length === 0)) return null;
      groups.push({ label: holding !== null ? `${holding[1].replace(/\s+/g, "")}保有` : year![1].replace("以降", "以降(継続保有)"), amounts: [] });
      continue;
    }
    if (groups.length === 0) groups.push({ label: null, amounts: [] });
    const { amounts } = groups[groups.length - 1];
    if (AMOUNT_LINE.test(line) || MONTH_LINE.test(line)) amounts.push(tidy(line));
    else if (!PAREN_LINE.test(line)) return null;
    else if (amounts.length > 0) amounts[amounts.length - 1] += tidy(line);
    else amounts.push(tidy(line.slice(1, -1)));
  }
  if (groups.length === 0 || groups.some((group) => group.amounts.length === 0)) return null;
  // 同じ段に量が 2 行以上あるのは、月ごとの額を書き分けた形だけを読む。
  if (groups.some((group) => group.amounts.length > 1 && !group.amounts.every((amount) => /[0-9]月/.test(amount) || amount.startsWith("年間")))) return null;
  // 段が重なる・段で量が変わらないのは、段の読み違いか別の条件があるしるし。
  const labels = groups.map((group) => group.label), values = groups.map((group) => group.amounts.join("、"));
  if (new Set(labels).size !== labels.length || new Set(values).size !== values.length) return null;
  const text = groups.map((group, index) => `${group.label === null ? "" : `${group.label}は`}${values[index]}`).join("、");
  if ([...text.matchAll(/[0-9][0-9,]*/g)].some((m) => !Number.isSafeInteger(Number(m[0].replaceAll(",", ""))))) return null;
  const pieces = [...new Set(end < 0 || /円|%/.test(text) || !text.includes("枚") ? []
    : lines.slice(end).flatMap((line) => PIECE_NOTE.exec(line)?.[1].replace(/\s+/g, "") ?? []))];
  if (pieces.length !== 1) return { item, text: `${item} ${text}`, quantity: text };
  return { item, text: `${annotate(item, pieces[0])} ${text}`, quantity: `${pieces[0].replace(/^1枚(?:当たり|につき)?/, "")} ${text}` };
}
