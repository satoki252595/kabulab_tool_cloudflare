/**
 * 掲載文を「1回の付与で受け取る額」がそのまま読める形へ整える純関数群。
 *
 * 会社の表は、同じ1つの優待を「3,000円相当(500円券×6枚)」「2枚 ※1枚500円相当」のように
 * 単価・枚数・総額で書き分ける。単価だけを全体額として拾うと少なく、総額と単価を
 * 別々の優待と数えると「額が複数ある」として落ちる。ここでは次の2つだけを行う:
 *   - 書かれた総額と「単価×枚数」か「品ごとの額の合計」がぴったり一致するときに、総額1つへまとめる
 *   - 総額が書かれていないときに、同じ優待の単価と枚数を掛けた額へ置き換える
 *     (「3,500円相当の品の中から2商品を選択」の、品の額と選べる数も同じ)
 * 推定・端数・概算は扱わない。一致しない表記は触らず、後段の判定 (額が複数・単価のみ) に
 * 落とさせる。数字以外の語 (年間・約・選択 など) は元の位置に残すので、後段の判定に効く。
 */

const COUNTER = "枚|個|口|セット|点|回|冊|本";
const YEN = String.raw`(?<![0-9.．,])([0-9][0-9,]*)\s*(万|千)?\s*円`;
const TAX = String.raw`(?:\s*[\[［(（]\s*税込\s*[\]］)）])?`;
const TIMES = "[×x✕✖]";
const OPEN = "[(（]", CLOSE = "[)）]", SLASH = "[/／]";
/** 割引券は額面にしない。「1,000円割引券」「3,000円引き券」は後段でも額面候補から外れる。 */
const TICKET = String.raw`(?:相当|分)?(?:の)?(?!引|割|値引|オフ|off|以|未|超)[^\s0-9。、,(（)）/／×✕✖]{0,8}?(?:券|クーポン)`;
const COUNT = String.raw`([0-9][0-9,]*)\s*(${COUNTER})(?:分(?!割))?`;
/** 単価×枚数の1項。「500円×2枚」「500円相当[税込]×2枚」「500円券2枚」「5,000円相当2点」。 */
const PRODUCT = String.raw`(?<!(?:当たり|あたり|当り|につき)\s*)${YEN}(?:(?:${TICKET}|相当|分)?${TAX}\s*${TIMES}\s*|${TICKET}\s*|相当\s?(?=[0-9][0-9,]*\s*点))${COUNT}(?!\s*(?:当たり|あたり|当り|につき|ごと|毎|綴|入|組))`;
const PRODUCTS = String.raw`${PRODUCT}(?:[\s、,+＋]+${PRODUCT})*`;
const TOTAL = String.raw`(?:(?:合計|計)\s*)?${YEN}\s*(?:相当分|相当|分)`;

const ITEM_WORTH = String.raw`${YEN}\s*(?:相当分|相当|分)`;
/** 「A 2,500円相当とB 2,500円相当 合計5,000円相当」。品は別でも、会社が合計を書いていればその額を受け取る。 */
const JOINED_ITEMS = String.raw`${ITEM_WORTH}(?:\s*(?:と|及び|および|並びに|ならびに|[+＋])[^\n。、0-9]{0,30}?${ITEM_WORTH})+`;

/** 全角の数字と桁区切りだけを半角にする (文字数は変えない)。 */
export function normalizeNumeric(s: string): string {
  // fromCharCode が正。String(数値) は十進文字列化なので「４」(0xFF14) が
  // "52" (0x34 の十進) になる誤変換だった (2026-09-28 修正。#29 以前から
  // 全角の金額・数量が壊れていた: 「４万円」→ 520,000 円、「２枚」→ 50 枚)。
  return s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/，/g, ",");
}

const number = (digits: string): number => Number(digits.replace(/,/g, ""));
const yen = (digits: string, scale: string | undefined): number => number(digits) * (scale === "万" ? 10000 : scale === "千" ? 1000 : 1);
const worth = (value: number): string => `${value.toLocaleString("en-US")}円相当`;

/** 文中の「単価×枚数」を順に読む。 */
function products(text: string): { unit: number; total: number }[] {
  return [...text.matchAll(new RegExp(PRODUCT, "gi"))].map((m) => ({ unit: yen(m[1], m[2]), total: yen(m[1], m[2]) * number(m[3]) }));
}

/** 総額と内訳の併記を、足し算・掛け算が一致するときだけ総額1つにする。 */
function mergeRestatedTotals(text: string): string {
  const units = new Set<number>();
  const merge = (whole: string, inner: string, total: number): string => {
    const parts = products(inner);
    if (parts.reduce((sum, p) => sum + p.total, 0) !== total) return whole;
    for (const p of parts) units.add(p.unit);
    return worth(total);
  };
  const merged = text
    // 1,000円相当 / 2枚(2,000円相当)、2,000円相当の名産品等を2点 (4,000円相当)
    .replace(new RegExp(String.raw`${YEN}(?:相当|分)(?:の[^\s0-9。、(（/／]{1,14}?を?)?\s*${SLASH}?\s*${COUNT}\s*${OPEN}\s*${TOTAL}\s*${CLOSE}`, "g"),
      (whole: string, u: string, us: string | undefined, q: string, _c: string, t: string, ts: string | undefined) =>
        yen(u, us) * number(q) === yen(t, ts) ? worth(yen(t, ts)) : whole)
    // 3,000円相当(500円券×6枚)、6,400円相当(600円相当×4枚、1,000円相当×4枚)
    .replace(new RegExp(String.raw`${TOTAL}\s*${OPEN}\s*(${PRODUCTS})\s*${CLOSE}`, "gi"),
      (whole: string, t: string, ts: string | undefined, inner: string) => merge(whole, inner, yen(t, ts)))
    // 2,000円券×2枚(4,000円相当)、1,000円券10枚+10,000円券2枚/30,000円相当
    .replace(new RegExp(String.raw`(${PRODUCTS})\s*(?:${OPEN}\s*${TOTAL}\s*${CLOSE}|${SLASH}\s*${TOTAL})`, "gi"),
      (whole: string, ...groups: (string | undefined)[]) => {
        const inner = groups[0]!, tail = whole.slice(inner.length), total = new RegExp(TOTAL).exec(tail)!;
        return merge(whole, inner, yen(total[1], total[2]));
      })
    .replace(new RegExp(String.raw`(${JOINED_ITEMS})\s*${OPEN}?\s*(?:合計|計)\s*(${ITEM_WORTH})\s*${CLOSE}?`, "g"), (whole: string, items: string, ...groups: (string | undefined)[]) => {
      const amounts = (part: string): number[] => [...part.matchAll(new RegExp(ITEM_WORTH, "g"))].map((m) => yen(m[1], m[2]));
      const total = amounts(groups[4]!)[0];
      return amounts(items).reduce((sum, value) => sum + value, 0) === total ? worth(total) : whole;
    });
  // 内訳として説明の済んだ券種の名前 (600円相当:3,000円以上の購入で1枚利用) は、別の優待ではない。
  return units.size === 0 ? merged : merged.replace(new RegExp(String.raw`${YEN}(?:相当|分|券)(?=\s*[:：])`, "g"),
    (whole: string, u: string, us: string | undefined) => units.has(yen(u, us)) ? "" : whole);
}

/** 「1枚当たり500円相当」「1枚:500円券」「1,000円毎に1枚(100円券)」「22,000円相当分を1枚として」。 */
const DECLARED_UNIT = new RegExp(
  String.raw`(?<![0-9.．,])1\s*(${COUNTER})\s*(?:当たり|あたり|当り|につき)?\s*[:：]?\s*(?:[^\s0-9。、,(（)）/／×✕✖:：]{1,12}?)?${YEN}(?:相当分|相当|分(?!割引|の割引)|券)`
  + String.raw`|(?<=(?:ごと|毎)に、?各?)1\s*(${COUNTER})\s*${OPEN}\s*${YEN}(?:相当分|相当|分(?!割引|の割引)|券)`
  + String.raw`|${YEN}(?:相当分|相当|分)を1\s*(${COUNTER})として`, "g");
/** 枚数だけの行。「2枚」「■10枚(年間 20枚)」「1、株主優待券 20枚」「100株ごとに1枚 ※」。 */
const countLine = (counter: string) => new RegExp(
  String.raw`^([\s■・◇◆●○]*(?:[0-9]{1,2}\s*[、.．)）]\s*)?(?:[^\s0-9。、,(（)）/／:：]{0,12}(?:券|チケット|クーポン)\s*)?(?:100株(?:ごと|毎)に\s*)?)([0-9][0-9,]*)\s*(?:${counter})(?=[^\S\n]*(?:${OPEN}[^\S\n]*年間[^)）\n]*${CLOSE})?[^\S\n]*※?[0-9]?[^\S\n]*$)`, "gm");
const halfLine = (counter: string) => new RegExp(
  String.raw`^(\s*上期\s*)([0-9][0-9,]*)\s*(?:${counter})(\s*${SLASH}\s*下期\s*)([0-9][0-9,]*)\s*(?:${counter})(?=[^\S\n]*$)`, "gm");
/** 保有年数などの区分の見出し行。 */
const BLOCK_HEAD = /^【[^】\n]*】/gm;

/** 別の場所に書かれた単価を、枚数・総額と突き合わせて消化する。 */
function resolveDeclaredUnit(text: string): string {
  const declared = [...text.matchAll(DECLARED_UNIT)].map((m) => m[1] !== undefined ? { at: m.index, counter: m[1], unit: yen(m[2], m[3]) }
    : m[4] !== undefined ? { at: m.index, counter: m[4], unit: yen(m[5], m[6]) } : { at: m.index, counter: m[9], unit: yen(m[7], m[8]) });
  if (declared.length === 0 || new Set(declared.map((d) => `${d.counter}${d.unit}`)).size !== 1) return text;
  const { counter, unit } = declared[0];
  // 同じ長さの空白で伏せ、位置を変えない。
  const rest = text.replace(DECLARED_UNIT, (whole) => " ".repeat(whole.length));
  // 「2枚/1,000円相当」「10枚(5,000円相当)」「10枚 1,000円相当」と「5,000円相当(10枚)」。
  const countFirst = new RegExp(String.raw`(年間\s*)?(?<![0-9.．,])([0-9][0-9,]*)\s*${counter}\s*(?:${SLASH}|${OPEN})?\s*${TOTAL}${CLOSE}?`, "g");
  const totalFirst = new RegExp(String.raw`(年間\s*)?${TOTAL}\s*${OPEN}\s*([0-9][0-9,]*)\s*${counter}\s*${CLOSE}`, "g");
  const stated = [
    ...[...rest.matchAll(countFirst)].map((m) => ({ at: m.index, annual: m[1] !== undefined, quantity: number(m[2]), total: yen(m[3], m[4]) })),
    ...[...rest.matchAll(totalFirst)].map((m) => ({ at: m.index, annual: m[1] !== undefined, quantity: number(m[4]), total: yen(m[2], m[3]) })),
  ];
  if (stated.some((s) => s.quantity * unit !== s.total)) return text;
  const lines = [...rest.matchAll(countLine(counter)), ...rest.matchAll(halfLine(counter))].map((m) => m.index);
  // 単価の説明は枚数や総額より後ろに来る。先頭にある「1枚 1,000円相当」は短期保有の区分の額で、単価ではない。
  const first = Math.min(...stated.map((s) => s.at), ...lines);
  if (declared.some((d) => d.at < first)) return text;
  if (stated.some((s) => !s.annual)) {
    return rest
      .replace(countFirst, (whole: string, annual: string | undefined, _q: string, t: string, ts: string | undefined) => annual === undefined ? worth(yen(t, ts)) : whole)
      .replace(totalFirst, (whole: string, annual: string | undefined, t: string, ts: string | undefined) => annual === undefined ? worth(yen(t, ts)) : whole);
  }
  // 総額が書かれていない。枚数だけの行が、区分ごとに1つずつあるときだけ掛ける。
  const heads = [...rest.matchAll(BLOCK_HEAD)].map((m) => m.index);
  const block = (at: number) => heads.filter((h) => h <= at).length;
  if (lines.length === 0 || new Set(lines.map(block)).size !== lines.length) return text;
  return rest
    .replace(halfLine(counter), (_w: string, a: string, x: string, b: string, y: string) => `${a}${worth(number(x) * unit)}${b}${worth(number(y) * unit)}`)
    .replace(countLine(counter), (_w: string, lead: string, q: string) => `${lead}${worth(number(q) * unit)}`);
}

const SPLIT_DELIVERY = /(?<![0-9.,])([0-9][0-9,]*)\s*円相当を\s*年\s*([0-9]{1,2})\s*回\s*[(（]\s*年間?\s*([0-9][0-9,]*)\s*円相当\s*[)）]/;

/**
 * 1回の権利を何回かに分けて届ける優待を、受け取る合計の文にする。「3,000円相当を年6回（年18,000円相当）」で
 * 権利月が1つなら、1回の権利で受け取るのは 18,000円相当。権利月が2つ以上ある優待と、掛け算の合わない文は触らない。
 */
export function joinSplitDelivery(description: string, recordMonths: readonly number[]): string {
  if (new Set(recordMonths).size !== 1) return description;
  const text = normalizeNumeric(description), found = SPLIT_DELIVERY.exec(text);
  return found === null || number(found[1]) * number(found[2]) !== number(found[3]) ? description : text.replace(found[0], worth(number(found[3])));
}

/** 決まった額の品から2つ以上を選ぶ書き方。「3,500円相当の地元商品の中から2商品を選択」。 */
const CHOSEN_GOODS = new RegExp(String.raw`${YEN}(?:相当分|相当|分)(の[^\s0-9。、,(（)）]{1,16}?から)\s*([2-9])\s*(?:商品|品|点|つ|個)を?(?=お?選)`, "g");

/**
 * 「N円相当の品の中から M 商品を選択」を、受け取る合計 (N×M) の文にする。品の額が1つだけ書かれ、合計が
 * 書かれていない文に限る。ほかに円の額があれば、それが合計や別の優待かもしれないので触らない。
 */
function multiplyChosenGoods(text: string): string {
  return [...text.matchAll(new RegExp(YEN, "g"))].length !== 1 ? text
    : text.replace(CHOSEN_GOODS, (_w: string, u: string, us: string | undefined, goods: string, q: string) => `${worth(yen(u, us) * number(q))}${goods}`);
}

/**
 * 1回の付与の額が読める形へ整える。金額と枚数の結び付きが式で確かめられた部分だけを
 * 「○円相当」に置き換え、ほかの文字は変えない。
 */
export function canonicalGrantText(descRaw: string): string {
  const text = mergeRestatedTotals(normalizeNumeric(descRaw))
    .replace(new RegExp(PRODUCT, "gi"), (_w: string, u: string, us: string | undefined, q: string) => worth(yen(u, us) * number(q)));
  return resolveDeclaredUnit(multiplyChosenGoods(text));
}
