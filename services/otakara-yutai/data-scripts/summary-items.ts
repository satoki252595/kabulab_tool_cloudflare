/**
 * 説明文 (`short_summary`) に「何がもらえるか」が掲載文どおりに書かれているかを見る。
 *
 * 2026-12-26 に全 5,902 文を掲載文と突き合わせたところ、`3,000円相当` のように品名の無い
 * 説明が 711 文、QUOカードを「カタログギフト」「商品とポイントを交換できる」と書くような
 * 取り違えが 60 文以上あった。見出し (`【種別："QUOカード"】`) を持たない古い掲載文から作った
 * 要約が、見出しが付いた後も残っていたため。数字の照合だけでは見つからないので、ここで品名を見る。
 *
 * 見るのは 4 つ:
 *   - `item_missing`: 品名が無い。数字・単位・条件を除くと何も残らないか、見出しの品名と
 *     1 語も重ならない。見出しに品名が並ぶときは、その株数でもらえるのが一部だけのことが
 *     あるので、並んだうちの 1 つか、本文に書かれた品名があればよい。
 *   - `item_ungrounded`: 掲載文に無い種類の品 (QUOカード・カタログ・乗車券など) を書いている。
 *   - `amount_missing`: 掲載文から機械的に「品名 + 量」を作れるのに、その量が抜けている。
 *   - `amount_mismatch`: 決まった額 (画面で説明の隣に出る額) を、説明の数字で説明できない。
 *     1,500株は「2セット(2,400円相当)」なのに、100株の「300円相当×4枚(1,200円相当)」と
 *     同じ文になっていた例があった (数字はどちらも掲載文にあるので、照合だけでは通る)。
 */
import { splitHeadedDescription } from "./estimated-value-guard.js";
import { compileHeadedSummary, headingItem } from "./headed-summary.js";
import { isSummaryNumbersGrounded } from "./summary-contract.js";

export type SummaryItemIssue = "item_missing" | "item_ungrounded" | "amount_missing" | "amount_mismatch";

const normalize = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[ヶカヵ]月/g, "か月").replace(/\s+/g, "");

/** 品名に数えない、数量と条件の言い方。 */
const QUANTITY = /[0-9][0-9,.]*(?:万|千|百)?(?:円|ポイント|枚|個|袋|セット|冊|kg|g|年|か月|月末|月|日|回|名|人|点|口|株|%|箱|本|食|部|件|缶)?/g;
const CONDITION = /相当|年間|以上|未満|継続|保有|期間|株主|優待(?!券)|贈呈|受取|権利|ごと|毎|分|または|又は|および|及び|に応じ[てた]?|選択制?|から|いずれか|半年|長期|段階|上限|各|計|合計|一律/g;
const PUNCTUATION = /[、。・,()（）/／「」『』【】:：~〜\-+×x&]/g;

/** 数字・単位・条件を除いて残る語が 1 字以下なら、品名の無い説明。 */
function hasNoun(text: string): boolean {
  return text.replace(QUANTITY, "").replace(CONDITION, "").replace(PUNCTUATION, "").length > 1;
}

/** 見出しの品名のうち、それだけでは何の品か分からない語。 */
const GENERIC = /株主|優待|ご|長期|継続|保有者?|向け|自社|当社|会社|グル[ー―]プ|関連|取扱|オリジナル|限定|特別|各種|商品(?!券)|製品|選択制?|詰め?合わ?せ|セット|サービス|制度|利用|内容|など|等|または|又は|以下の?|下記の?/g;

/** 語の重なりを見るための 2 文字組。 */
function pairs(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.replace(GENERIC, " ").replace(QUANTITY, " ").replace(PUNCTUATION, " ").split(/\s+/)) {
    for (let i = 0; i + 1 < word.length; i++) out.add(word.slice(i, i + 2));
  }
  // 「商品券」の前半。これだけでは「優待商品」のような一般語とも重なる。
  out.delete("商品");
  return out;
}

/** 見出しに並んだ品名。`QUOカード、優待品(長期保有者向け)` は 2 つ。 */
const listedItems = (item: string): string[] =>
  item.replace(/\([^()]*\)/g, "").split(/[、,・]|または|又は|および|及び/).map(normalize).filter((part) => part.length > 1);

/** 本文のうち、最初の注記 (`■贈呈時期` など) より前。その株数でもらえる物が書いてある。 */
const leadText = (body: string): string => normalize(body.split(/\n(?=[■《※◆◇])/)[0]).replace(CONDITION, " ");

/** 見出しの品名が説明文に出ているか。見出しだけでは何の品か分からないときは true。 */
function namesItem(item: string, text: string, body: string): boolean {
  const listed = listedItems(item);
  if (listed.length > 1 && (listed.some((part) => text.includes(part)) || [...pairs(leadText(body))].some((pair) => text.includes(pair)))) return true;
  // 括弧の外の品名で見る。`自社製品(砂糖等)` のように外が一般語だけのときは括弧の中で見る。
  const outer = pairs(normalize(item.replace(/\([^()]*\)/g, " ")));
  const wanted = outer.size > 0 ? outer : pairs(normalize([...item.matchAll(/\(([^()]*)\)/g)].map((m) => m[1]).join(" ")).replace(/[0-9年月日末よりのみ実施以降適用]+/g, " "));
  return wanted.size === 0 || [...wanted].some((pair) => text.includes(pair));
}

/** 種類を取り違えやすい品と、掲載文でそれを裏づける言い方。 */
const KINDS: readonly (readonly [RegExp, RegExp])[] = [
  [/quo|クオカード/, /quo|クオ/],
  [/図書カード|図書券/, /図書/],
  [/ギフトカード/, /ギフトカード|ギフト券|giftcard/],
  [/商品券/, /商品券|買い?物券|買い?物優待券/],
  [/おこめ券|お米券/, /おこめ券|お米券|おこめギフト|お米ギフト|米.*券/],
  [/食事/, /食事|飲食|ディナー|ランチ|グルメ|レストラン|ビール/],
  [/乗車/, /乗車/],
  [/宿泊/, /宿泊|泊|ホテル|旅館/],
  [/(?<!カン|グロー)バス(?!ケット|タ)/, /バス|bus/],
  [/カタログ/, /カタログ/],
  [/カレンダー/, /カレンダー/],
  [/寄付|寄附/, /寄付|寄附|社会貢献|募金/],
  [/旅行/, /旅行|ツアー|トラベル|クルーズ/],
  [/映画/, /映画|シネマ|劇場|鑑賞/],
  [/ゴルフ/, /ゴルフ/],
  [/株主優待券/, /優待/],
];

/** 量 (額・枚数・ポイント・重さなど) を「値 + 単位」で取り出す。年間の合計は数えない。 */
function amounts(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.normalize("NFKC").replace(/\s+/g, "").replace(/\(年間[^()]*\)/g, "").replace(/年間[0-9,]+(?:円相当|枚|ポイント)/g, "")
    .matchAll(/([0-9][0-9,]*(?:\.[0-9]+)?)(万|千)?(円|ポイント|枚|個|本|冊|袋|箱|缶|セット|kg|g|泊|%)/g)) {
    out.add(`${Number(m[1].replaceAll(",", "")) * (m[2] === "万" ? 10000 : m[2] === "千" ? 1000 : 1)}${m[3]}`);
  }
  return out;
}

/**
 * 全文を固定した定型句だけが通る掲載文か (`*-source.ts`・`holding-structure.ts`)。
 * 数字の無い文まで照合で落ちるのは、定型句と一字一句同じ要約だけを認める掲載文に限られる。
 */
const isFixedText = (description: string): boolean => !isSummaryNumbersGrounded(description, "優待", { minShares: [], recordMonths: [] });

/**
 * 決まった額を、説明文の数字で説明できるか。書いてある額そのもの・枚数との積・別々に書いた 2 つの額の和・
 * 全部の額の和のどれかになればよい。年間の合計だけの文と、額の無い文 (`優待券 50枚`) は調べられないので true。
 */
function explainsValue(summary: string, value: number): boolean {
  const text = normalize(summary).replace(/([0-9]),(?=[0-9]{3})/g, "$1").replace(/\(年間[^()]*\)/g, "").replace(/年間[0-9]+(?:万|千)?(?:円|ポイント)/g, "");
  const money = [...text.matchAll(/([0-9]+(?:\.[0-9]+)?)(万|千)?(?:円|ポイント|マイル|pt)/g)]
    .map((m) => Number(m[1]) * (m[2] === "万" ? 10000 : m[2] === "千" ? 1000 : 1));
  if (money.length === 0) return true;
  const counts = [1, ...[...text.matchAll(/([0-9]+)(?:枚|個|本|冊|セット|箱|袋|缶|食|回|点|商品|品(?!目|種)|口|つ|名|人|か月)/g)].map((m) => Number(m[1]))];
  // 「300円相当×4枚を2セット」のように、枚数と組数の両方を掛ける書き方まで見る。
  if (money.some((amount) => counts.some((a) => counts.some((b) => amount * a * b === value)))) return true;
  // 「300円相当×4枚(1,200円相当)」の 1,200円は言い直しなので、別の品の額として足さない。
  const restated = (a: number, b: number) => a !== b && counts.some((count) => a * count === b || b * count === a);
  const pair = money.some((a, i) => money.slice(i + 1).some((b) => !restated(a, b) && counts.some((m) => counts.some((n) => a * m + b * n === value))));
  return pair || money.reduce((sum, amount) => sum + amount, 0) === value;
}

/**
 * 説明文の品名と量を掲載文に照らし、直すべき点を返す。問題が無ければ空配列。
 * `companyValue` は会社の開示から 1 つに決まった額 (決まらない行は null)。
 */
export function summaryItemIssues(description: string, summary: string, stockName = "", companyValue: number | null = null): SummaryItemIssue[] {
  if (isFixedText(description)) return [];
  const issues: SummaryItemIssue[] = [];
  const source = splitHeadedDescription(description);
  const item = source.malformed || source.heading === null ? null : headingItem(source.heading);
  const text = normalize(summary), grounds = normalize(`${description}${stockName}`);
  // 見出しの品名をそのまま書いた説明は、それが一般的な語でも (`株主優待品(選択制)`) 掲載文どおり。
  if (item === null ? !hasNoun(text) : !text.includes(normalize(item)) && (!hasNoun(text) || !namesItem(item, text, source.body))) issues.push("item_missing");
  if (KINDS.some(([kind, evidence]) => kind.test(text) && !evidence.test(grounds))) issues.push("item_ungrounded");
  const compiled = compileHeadedSummary(description);
  if (compiled !== null) {
    const have = amounts(summary);
    if ([...amounts(compiled.quantity)].some((amount) => !have.has(amount))) issues.push("amount_missing");
  }
  if (companyValue !== null && !explainsValue(summary, companyValue)) issues.push("amount_mismatch");
  return issues;
}
