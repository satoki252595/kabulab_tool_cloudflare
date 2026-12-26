/**
 * 公開表示用要約 (`yutai_benefits.short_summary`) が満たすべき契約。
 *
 * この列は**公開面に出る唯一の優待内容テキスト**で、出典サイトの掲載文
 * `description` は公開しない (app.ts の `publicSummary()` 参照)。したがって
 * 要約は「掲載文から抜き出した事実」でなければならず、掲載文の注記ブロックや
 * 説明文をそのまま持ち込んではいけない。
 *
 * 要約は決定的な定型処理、固定ローカルMLXモデルまたは外部エージェントが作る
 * (`docs/llm-summary-task.md`)。LLM の出力は信用しない前提なので、DB へ書く
 * 唯一の経路 `import-summary-results.ts` が**公開面に一番近いここを最終ゲート**
 * にする (ルール2: 黙って切り詰めず、違反は明示的にはじく)。
 * 以前のローカル LLM 経路は生成側に `lenientLength` の退路があり、実測で 35 行が
 * 60 字上限をすり抜けていた。生成側の自己申告に頼らないのはそのため。
 *
 * **ここの規則を変えたら `SUMMARY_CONTRACT_VERSION` を上げ、作業仕様書
 * `services/otakara-yutai/docs/llm-summary-task.md` も同時に直すこと。**
 * 版が合わない結果は取り込み側がはじくので、古い規則で作られた要約は入らない。
 *
 * 2026-09-12 の本番実測 (8,314 行) での違反内訳:
 *   注記記号の取り込み 38 行 / 60 字超 35 行 / です・ます調 5 行 (重複あり計 ~70 行)
 */

import { compileArclandsOfficialLiteral } from "./arclands-source.js";
import { createHash } from "node:crypto";
import { compileMusashinoOfficialLiteral } from "./musashino-source.js";
import { compileNoteOfficialLiteral } from "./note-source.js";
import { compileKawasakiOfficialLiteral } from "./kawasaki-source.js";
import { HEADED_MARK, splitHeadedDescription } from "./estimated-value-guard.js";
import { compileAnnualGiftHistoryLiteral, compileBankDepositChoiceLiteral, compileBankHoldingHistoryLiteral, compileDepartmentHoldingLiteral, compileEqualAllocationHoldingLiteral, compileHoldingGiftChoiceLiteral, compileHoldingPointCarryLiteral, compileHotelHoldingLiteral, compileMealTicketSplitLiteral, compilePointExchangeLiteral, compilePremiumClubCarryLiteral, compileRegistryTierLiteral, compileSkiTicketBundleLiteral, compileVenueAdmissionLiteral } from "./holding-structure.js";

/**
 * 要約契約の版。タスクファイルと結果ファイルの各行に載り、取り込み時に
 * 一致しない行ははじく。規則 (下の上限・記号・文体) や作業仕様書の要約規則を
 * 変えたら上げる。日付 + 連番にしているのは、外部エージェントの作業ログと
 * 突き合わせやすくするため。
 */
export const SUMMARY_CONTRACT_VERSION = "2026-12-26.20";

/** 比較時だけ同じ月期間の表記を揃え、数値・比較条件・保存文面は変えない。 */
function normalizeMonthPeriods(text: string): string {
  return text.normalize("NFKC").replace(/[ヶケカヵ]月/g, "か月");
}

const periods = (s: string): string[] => [...s.matchAll(/(?<![0-9.,])([0-9]+|半)\s*(年|か月|ヶ月|カ月|ヵ月)\s*(以上|未満|以下|超)/g)].map(m => `${m[1]}${m[2]}${m[3]}`);

/**
 * 選ぶ・抽選・応募の言い方。`お好みの品` `好きな商品` `対象商品より1点` `商品の中から交換` も、株主が品を選ぶ話
 * (2026-12-26 に掲載文を全部見直すと、この言い方だけの23社・88組が「選択の記載なし」になっていた)。
 * `食事券もしくは菓子` は本文だけで数える。見出しでは、もらえる品が株数で変わるという意味のことがある。
 * `1,000円相当選択` の「当選」は抽選ではない。
 */
const CHOICE = new RegExp(["選[択べんぶび]", "いずれか", "または", "又は", "好み(?!焼)", "好きな",
  "(?:の中|のうち|商品|種類)(?:から|より)\\s*[0-9一]+\\s*(?:点|つ|品|個|セット)", "(?:の中|のうち)(?:から|より)\\s*(?:商品を\\s*)?(?:交換|希望)",
  "(?:券|カード|商品|品|ギフト)\\s*、?\\s*(?:もしくは|若しくは)(?![^\\n]*】)"].join("|"));
const LOTTERY = /抽選|(?<!相)当選/;
const APPLICATION = /応募|申\s*し?\s*込/;
/**
 * もらう物の選択肢ではない言い方。名簿への「記載又は記録」、制度の「変更または廃止」、案内の「同封または別途郵送」、
 * 「6月末及び12月末のいずれかの株主名簿」と、`『手段を選んでいられない…』` のような長い作品名。
 */
const EITHER = "(?:または|又は|もしくは|若しくは)";
const EITHER_WORDING = new RegExp([...["記載|記録|登録|掲載", "変更|中止|廃止|延期|終了|休止", "(?:別途)?(?:同封|郵送|送付|発送)"]
  .map(words => `(?:${words})\\s*、?\\s*${EITHER}\\s*(?:${words})`), "いずれかの(?:当社)?(?:株主)?名簿", "『[^』\\n]{16,}』"].join("|"), "g");
const HOLDING_NOTE = "\n■継続保有期間について";
/** 「■継続保有期間について」の欄の範囲。無ければ null。 */
function holdingNote(source: string): { start: number; end: number } | null {
  const start = source.indexOf(HOLDING_NOTE);
  if (start < 0) return null;
  const next = source.indexOf("\n■", start + 1);
  return { start, end: next < 0 ? source.length : next };
}
/** 名簿の数え方の欄にある「または」を外す (`100株または200株を下回らず`)。選ぶ物が書かれた文は残す。 */
function withoutCountingEither(source: string): string {
  const note = holdingNote(source);
  if (note === null) return source;
  const goods = /選|商品|ギフト|カタログ|優待品|寄付|ポイント|コイン|コース|カード|券|円/;
  const kept = source.slice(note.start, note.end).split(/(?<=[。\n])/).map(sentence => goods.test(sentence) ? sentence : sentence.replace(/または|又は|いずれか/g, "")).join("");
  return source.slice(0, note.start) + kept + source.slice(note.end);
}

const PERIOD = "(?:[0-9]+|半)\\s*(?:年|か月)\\s*(?:以上|未満|以下|超)";
/** 持っている長さで、もらえる物や対象が変わることを表す言い方。利用できる期間の「権利保有期間」は数えない。 */
const HOLDING_LENGTH = new RegExp([PERIOD, "(?<!権利)保有期間", "(?:継続|長期)(?:して)?\\s*(?:保有|所有|記載|記録)", "長期(?:継続|株主)", "初年度",
  "[0-9]+\\s*(?:年(?:目|ごと|毎|経過)|期(?:以上)?保有|(?:年|か月)(?:間)?(?:の)?(?:継続)?保有)", "(?:連続(?:して)?|直近)\\s*[0-9]+\\s*回|[0-9]+\\s*回(?:以上)?\\s*連続"].join("|"));
const CARRY_OVER = /繰\s*[りり]?\s*越/;
/**
 * 持っている長さの話が「■継続保有期間について」の欄にしか無い掲載文か。
 *
 * 欄には会社の優待の全部の行に同じ文が付く。どの株数の行に当てはまるかは、見出しの `【3年以上保有】`
 * `(長期保有者向け)` で示される。見出しに何も無い行の欄は「3年以上とは、名簿に7回以上…」という言葉の
 * 説明で、その株数でもらうための条件ではない (2026-12-26 に有価証券報告書と突き合わせて確かめた)。
 * 公式資料から固定した全文 (8336) は見出しを使わず、欄に条件そのものを書くので除く。
 */
export function isHoldingOnlyDefined(description: string): boolean {
  const source = normalizeMonthPeriods(description), note = holdingNote(source);
  return note !== null && !HOLDING_LENGTH.test(source.slice(0, note.start) + source.slice(note.end)) &&
    compileMusashinoOfficialLiteral(description) === null;
}

/** 優待の選択肢ではない「または」(`EITHER_WORDING` と、名簿の数え方) を除いた文。 */
const choiceText = (source: string): string => withoutCountingEither(source.replace(EITHER_WORDING, ""));

/** 額・枚数だけの行 (`1,000円相当(年間 2,000円相当)`)。 */
const QUANTITY_LINE = /^[・(]?\s*(?:年間\s*)?[0-9][0-9,]*(?:\.[0-9]+)?\s*(?:円|ポイント|枚|個|本|点|袋|箱|冊|セット|kg|g)/;
/**
 * 見出しに品が「A、またはB」と並び、その株数の本文に書かれた品が1つだけのとき、その品名を返す。無ければ null。
 *
 * 掲載サイトの表は会社の優待に1つの見出しを付け、株数ごとの欄に実際にもらえる品を書く。`QUOカードまたは自社製品` の
 * 500株の欄に `QUOカード 1,000円相当` とだけあれば、「または」は株数で品が変わるという意味で、株主は選べない
 * (2026-12-26 に掲載文と照らし、選べない品を「選択」と書いた説明文が24組・14社見つかった)。
 * 本文が量だけの行・品が2つ以上の行・注記に選ぶ話やほかの品がある行・引き換えの話は、選べるかを決められないので null。
 */
export function itemFixedByShares(description: string): string | null {
  const { heading, body, malformed } = splitHeadedDescription(description);
  if (heading === null || malformed) return null;
  const title = normalizeMonthPeriods(heading), text = `\n${normalizeMonthPeriods(body)}`;
  if (/選択/.test(title) || CHOICE.test(choiceText(text))) return null;
  const listed = title.replace(/\([^()]*\)|※.*$/g, "").split(new RegExp(`[、,\\s]*${EITHER}[、,\\s]*|[、,]`)).map(item => item.trim()).filter(item => item.length > 1);
  if (listed.length < 2 || listed.some(item => /引換|交換|付与/.test(item))) return null;
  const goods: string[] = [];
  let note = false;
  for (const line of text.split("\n").map(part => part.trim())) {
    // 注記は次の段の見出しまで続く。
    if (/^(?:[※◇◆■□《]|【[^】]*(?:時期|期間|方法)】)/.test(line)) note = true;
    else if (line.startsWith("【")) note = false;
    else if (!note && line !== "") goods.push(line);
  }
  const named = listed.filter(item => goods.some(line => line.includes(item)));
  // ほかの品が注記にでも出てくれば、選べる・交換できる話かもしれない。
  if (named.length !== 1 || listed.some(item => item !== named[0] && text.includes(item))) return null;
  return goods.every(line => line.includes(named[0]) || QUANTITY_LINE.test(line)) ? named[0] : null;
}

/** 重要語・期間表記を検出し、要約での脱落を防ぐ。対象・必要性の確定や原文返却は行わない。 */
export function sourceSummaryConditions(description: string) {
  const source = normalizeMonthPeriods(description);
  const choice = CHOICE.test(choiceText(source)) && itemFixedByShares(description) === null;
  const conditions = (holding: boolean, holdingPeriods: string[]) =>
    ({ choice, holding, holdingPeriods, lottery: LOTTERY.test(source), application: APPLICATION.test(source) });
  // 欄が言葉の説明だけの行で保有が関わるのは、ポイントを次の回へ繰り越すときだけ。
  if (isHoldingOnlyDefined(description))
    return conditions(CARRY_OVER.test(source), [...new Set(source.split("\n").filter(line => CARRY_OVER.test(line)).flatMap(periods))]);
  let periodSource = source;
  const noteStart = source.indexOf("\n■継続保有期間について");
  if (noteStart >= 0) {
    // 実対象の期間見出しと定義欄が双方明示された場合だけ、別tierの
    // 独立定義ラベルを条件に数えない。本文・例外・曖昧な説明は残す。
    const headings = [...source.slice(0, noteStart).matchAll(/^【((?:[0-9]+|半)\s*(?:年|か月)\s*(?:以上|未満|以下|超))\s*(?:継続)?保有(?:株主)?】$/gm)];
    const headingPeriods = [...new Set(headings.flatMap(m => periods(m[1])))];
    if (headingPeriods.length === 1) {
      const noteEnd = source.indexOf("\n■", noteStart + 1);
      const end = noteEnd < 0 ? source.length : noteEnd;
      const definition = /^((?:[0-9]+|半)\s*(?:年|か月)\s*(?:以上|未満|以下|超))\s*(?:継続)?保有(?:株主)?\s*(?:とは(?=[、,]?[ \t]*株主名簿(?:\(毎年[0-9]+月[0-9]+日(?:及び|および|・)[0-9]+月[0-9]+日\))?に[0-9]+株以上の保有が同一株主番号で[0-9]+回以上連続して(?:記録|記載)されたことをいいます[。]?[ \t]*$)|:(?=[ \t]*連続(?:して)?[ \t]*[0-9]+[ \t]*回以上[。]?[ \t]*$))/gm;
      let note = source.slice(noteStart, end);
      if ([...note.matchAll(definition)].some(m => periods(m[1])[0] === headingPeriods[0])) {
        note = note.replace(definition,
          (label, threshold: string) => periods(threshold)[0] === headingPeriods[0] ? label : label.slice(threshold.length));
      }
      periodSource = source.slice(0, noteStart) + note + source.slice(end);
    }
  }
  const requiredPeriods = [...new Set(periods(periodSource))];
  return conditions(/(?<!権利)保有期間|継続保有|長期保有/.test(source) || requiredPeriods.length > 0, requiredPeriods);
}

/** 期間を「何か月」と「以上の側か」に分ける。`半年以上` と `6か月以上`、`3年超` と `3年以上` は同じ段。 */
function periodBound(period: string): { months: number; lower: boolean } {
  const found = /^([0-9]+|半)(年|か月)(以上|未満|以下|超)$/.exec(period);
  if (found === null) throw new Error(`保有期間として読めない: ${period}`);
  return { months: found[1] === "半" ? 6 : Number(found[1]) * (found[2] === "年" ? 12 : 1), lower: found[3] === "以上" || found[3] === "超" };
}
/** `3年以上継続保有:連続して7回以上記載`・`「3年以上」とは、…記録されていること` のように、期間の数え方だけを書いた文。 */
const DEFINITION = new RegExp(`^[・※「『【(]*\\s*(?:また、|なお、)?[「『【]*\\s*(?:\\([0-9,]+株以上[0-9,]+株未満の保有期間が\\))?` +
  `(?:(?:株式|継続)?保有(?:継続)?期間|継続(?:して)?保有|長期保有|継続(?:して)?)?[がは]?[「『]?\\s*(${PERIOD}(?:\\s*[~〜]?\\s*${PERIOD})?)` +
  "\\s*(?:継続(?:して)?)?\\s*(?:の?(?:保有|所有))?\\s*(?:の?株主(?:さま|様)?)?[」』】]*\\s*(?:とは|の判定は|は、|:)(.*)$", "u");
/** もらえる物・例外・経過措置の話。数え方と同じ行にあれば、その行の期間はどれも条件として残す。 */
const NOT_COUNTING = /[0-9]\s*(?:円|ポイント|枚|%|個|点)|特典|贈呈|進呈|商品|抽選|応募|選択|ただし|対象外|限り|初回|経過措置|特例/;
/** `(1年以上 3回以上、3年以上 7回以上)` のように、期間と回数の組だけを並べた行。 */
const COUNT_LIST = new RegExp(`^\\(?(?:${PERIOD}\\s*:?\\s*[0-9]+回以上[、,\\s]*){2,}\\)?$`, "u");

/**
 * 要約に書かせる保有期間。本文が `【1年以上保有】` のような段で分かれているとき、その株数で
 * もらえるかどうかは段の見出しで決まる。後ろの「■継続保有期間について」にだけ出る期間のうち、
 * 段の区切りの言い直し (`1年以上2年未満` の 2年未満) と、別の株数の段の数え方だけを書いた行の
 * 期間は求めない。求めると、受け取れない条件を「3年以上でも同じ」などと書き足すことになり、
 * かえって分かりにくい。もらえる物・例外・経過措置に添えられた期間はそのまま求める。
 */
function requiredHoldingPeriods(description: string, all: readonly string[]): string[] {
  const source = normalizeMonthPeriods(description), note = holdingNote(source);
  if (note === null) return [...all];
  const headings = [...source.slice(0, note.start).matchAll(/^【([^】\n]*)】(?:※[0-9]*)?$/gm)].flatMap(m => periods(m[1])).map(periodBound);
  if (headings.length === 0) return [...all];
  // `2年以上` の段があれば、`2年未満` はその手前の段の終わりを言い直しただけ。逆は別の段があるしるし。
  const isHeading = (period: string, orBefore: boolean) => {
    const bound = periodBound(period);
    return headings.some(heading => heading.months === bound.months && (heading.lower === bound.lower || (orBefore && heading.lower)));
  };
  const elsewhere = new Set(periods(source.slice(0, note.start) + source.slice(note.end)));
  const counted: string[] = [], stated: string[] = [];
  for (const line of source.slice(note.start + HOLDING_NOTE.length, note.end).split("\n")) {
    if (NOT_COUNTING.test(line)) { stated.push(...periods(line)); continue; }
    for (const sentence of line.split(/(?<=。)/).map(part => part.trim())) {
      const found = DEFINITION.exec(sentence), own = found === null ? [] : periods(found[1]);
      if (COUNT_LIST.test(sentence)) counted.push(...periods(sentence));
      else if (found === null || !/[0-9]回|名簿|基準日/.test(found[2])) stated.push(...periods(sentence));
      else {
        counted.push(...own);
        stated.push(...periods(found[2]).filter(period => !own.includes(period)));
      }
    }
  }
  // 段そのものの数え方も並んでいるときだけ、ほかの期間の文を別の株数の段の定義と読む。
  const others = counted.some(period => isHeading(period, false)) ? counted.filter(period => !stated.includes(period)) : [];
  return all.filter(period => elsewhere.has(period) || !(isHeading(period, true) || others.includes(period)));
}

/** 要約が、もらうために持ち続けることを求める言い方。 */
const HOLDING_CLAIM = new RegExp(`${HOLDING_LENGTH.source}|同一?(?:の)?株主番号`);
/** `3年以上保有の上乗せは、より多い株数から` `1年以上保有の条件はなし` のように、この株数には関わらないと書いた言い方。 */
const HOLDING_UNRELATED = /より多い株数から|なし|対象外|問わない/;
/**
 * もらうのに要らない保有期間を、要約が条件として書いているか。欄が言葉の説明だけの行 (`isHoldingOnlyDefined`) で、
 * 繰越の話でも「この株数には関わらない」という話でもない保有の言い方があれば true。文と括弧の切れ目ごとに見る。
 */
function claimsUnfoundedHolding(description: string, text: string): boolean {
  if (!isHoldingOnlyDefined(description)) return false;
  const carried = CARRY_OVER.test(description.normalize("NFKC"));
  return text.split(/[。()]/).some(part => {
    const claim = HOLDING_CLAIM.exec(part);
    return claim !== null && !HOLDING_UNRELATED.test(part.slice(claim.index)) && !(carried && CARRY_OVER.test(part));
  });
}

/** 選べる・選んで申し込むことを裏づける掲載文の言い方。カタログとデジタルギフトは、品や交換先を選ぶ優待。 */
const CHOICE_GROUNDS = /選|いずれ|どちらか|または|又は|もしくは|若しくは|好み|好きな|希望|交換|カタログ|デジタルギフト|寄付|寄附|のうち|(?:から|より)\s*[0-9一]+\s*(?:点|つ|品|個|商品|セット)/;
const LOTTERY_GROUNDS = /抽選|抽せん|(?<!相)当選|当せん|当たる|くじ/;
const APPLICATION_GROUNDS = /応募|申\s*し?\s*込|エントリー|登録|手続|請求|返送|返信|予約|希望|入会|アクセス|入力|専用(?:の)?(?:web)?\s*(?:サイト|ページ|フォーム)/i;
/** `(QUOカードとの選択は不可)` `選択できるのは、より多い株数から` のように、この株数では選べないと書いた言い方。 */
const NOT_CHOOSABLE = /不可|選べない|できない|ではない|対象外|より多い株数から|株数で決まる/;
/**
 * 掲載文に無い 選択・抽選・応募 を、要約が書いているか。会社の優待に無い条件や選択肢を足した説明文は、
 * 数字の照合では見つからない (2026-12-26 に、抽選でない優待を「抽選」と書いた2組などが見つかった)。
 */
function unfoundedConditions(description: string, text: string): string[] {
  // 品が株数で決まる行では、見出しの「または」は選べる根拠にならない。
  const source = normalizeMonthPeriods(itemFixedByShares(description) === null ? description : splitHeadedDescription(description).body);
  const chosen = choiceText(text).split(/[。()]/).some(part => CHOICE.test(part) && !NOT_CHOOSABLE.test(part));
  return [
    ...(chosen && !CHOICE_GROUNDS.test(choiceText(source)) ? ["choice_condition_unfounded"] : []),
    ...(LOTTERY.test(text) && !LOTTERY_GROUNDS.test(source) ? ["lottery_condition_unfounded"] : []),
    ...(APPLICATION.test(text) && !APPLICATION_GROUNDS.test(source) ? ["application_condition_unfounded"] : []),
  ];
}

/** 全生成・取込経路で、選択・保有・抽選・応募条件の欠落と、掲載文に無い条件の書き足しを保留する。 */
export function missingSummaryConditions(description: string, summary: string): string[] {
  const facts = sourceSummaryConditions(description);
  const text = normalizeMonthPeriods(summary);
  const missing: string[] = [];
  if (facts.choice && !CHOICE.test(text)) missing.push("choice_condition_missing");
  const requiredPeriods = requiredHoldingPeriods(description, facts.holdingPeriods);
  const claimedPeriods = periods(text);
  const generalHolding = /保有期間(?:に応じ|別|により|によって)/.test(text) && !/[0-9]+[,.0-9]*\s*(?:万|千|百)?\s*(?:円|ポイント)/.test(text);
  if (facts.holding &&
      ((!/保有|継続|長期/.test(text) && claimedPeriods.length === 0) ||
       (requiredPeriods.some(p => !claimedPeriods.includes(p)) && !(requiredPeriods.length > 1 && generalHolding)))) {
    missing.push("holding_condition_missing");
  }
  if (claimsUnfoundedHolding(description, text)) missing.push("holding_condition_unfounded");
  if (facts.lottery && !LOTTERY.test(text)) missing.push("lottery_condition_missing");
  if (facts.application && !APPLICATION.test(text)) missing.push("application_condition_missing");
  return [...missing, ...unfoundedConditions(description, text)];
}

/**
 * 要約の % 表現が掲載文に裏づけられているか。
 *
 * 別群の割引要約が貼り付いた行 (2026-09-28 監査の 8508・7075: 抽選や定額の
 * 掲載文に「○○の20%割引」の要約) は、% が掲載文のどこにも無い。要約の %
 * (`%` `％`) は掲載文の % で裏づけられていなければならず、そうでない結果は
 * 取り込まない。raw の人数 (20 名) で要約の率 (20%) を根拠づけられないのと
 * 同じく、単位の意味が違うものは根拠にならない。さらに数値も一致すること:
 * 掲載文の「10%」で要約の「20%」は根拠づけられない (単位つき数値の一致)。
 * 2026-09-28 時点の % 要約 621 行で検証し、数値一致 615 行・不一致 0 行・
 * 掲載文に % なし 6 行 (既知の 8508・7075 群で修復計画に収録済み)。
 * 割表記 (2割→20%) の読み替えはしない — 実在 0 行のため。
 */
export function isSummaryPercentGrounded(description: string, shortSummary: string): boolean {
  const percents = (s: string): number[] =>
    [...s.normalize("NFKC").matchAll(/([0-9]+(?:\.[0-9]+)?)\s*%/g)].map((m) =>
      Number(m[1])
    );
  const wanted = percents(shortSummary);
  if (wanted.length === 0) return true;
  const have = percents(description);
  return wanted.every((w) => have.some((h) => h === w));
}

/** 要約の額・数量・条件を単位付きで照合する。桁表現だけ正規化し、計算はしない。 */
export function isSummaryNumbersGrounded(
  description: string,
  shortSummary: string,
  context: { minShares: readonly number[]; recordMonths: readonly number[]; recordDates?: readonly (string | null)[] },
): boolean {
  const normalized = shortSummary.normalize("NFKC").trim();
  const arclands = compileArclandsOfficialLiteral(description);
  if (arclands !== null || normalized.startsWith("アークランズ共通優待券")) return arclands !== null && normalized === arclands.shortSummary.normalize("NFKC") &&
    context.minShares.length > 0 && context.minShares.length <= 2 && context.minShares.every(value => value === arclands.minShares) &&
    context.recordMonths.length === context.minShares.length && context.recordMonths.every(value => value === 2 || value === 8) &&
    new Set(context.recordMonths).size === context.recordMonths.length && context.recordDates?.length === context.minShares.length && context.recordDates.every(value => value === null);
  const kawasaki = compileKawasakiOfficialLiteral(description);
  if (kawasaki !== null || normalized.startsWith("カワサキ公式:")) return kawasaki !== null && normalized === kawasaki.shortSummary.normalize("NFKC") &&
    context.minShares.length > 0 && context.minShares.length <= 2 && context.minShares.every(value => value === kawasaki.minShares) &&
    context.recordMonths.length === context.minShares.length && context.recordMonths.every(value => value === 2 || value === 8) &&
    new Set(context.recordMonths).size === context.recordMonths.length &&
    context.recordDates?.length === context.minShares.length && context.recordDates.every(value => value === null);
  const registryTier = compileRegistryTierLiteral(description);
  // 完全な原文・定型句・現在tierだけ。歴史株数/画像例/公演数を現在の受取条件へ移さない。
  if (registryTier !== null || /^(?:カタログ1点選択:|OSK先着観劇券:|ASNOVA×monotomoiギフト:|三越伊勢丹カード:|阪急阪神選択:)/u.test(normalized))
    return registryTier !== null && normalized === registryTier.shortSummary.normalize("NFKC") &&
      context.minShares.length > 0 && context.minShares.length <= registryTier.recordMonths.length &&
      context.minShares.every(value => value === registryTier.minShares) &&
      context.recordMonths.length === context.minShares.length &&
      context.recordMonths.every(value => registryTier.recordMonths.includes(value)) &&
      new Set(context.recordMonths).size === context.recordMonths.length &&
      context.recordDates?.length === context.minShares.length && context.recordDates.every(value => value === null);
  const note = compileNoteOfficialLiteral(description);
  if (note !== null || normalized.startsWith("note公式:")) return note !== null && normalized === note.shortSummary.normalize("NFKC") &&
    context.minShares.length === 1 && context.minShares[0] === note.minShares &&
    context.recordMonths.length === 1 && context.recordMonths[0] === 11 &&
    context.recordDates?.length === 1 && context.recordDates[0] === null;
  const holdingGift = compileHoldingGiftChoiceLiteral(description);
  // 翌年条件・全選択肢を完全句へ束縛し、既存1000株tierへ転用しない。
  if (holdingGift !== null || normalized.startsWith("2026年10月末の優待:")) return holdingGift !== null && normalized === holdingGift &&
    context.minShares.length === 1 && context.minShares[0] === 100 &&
    context.recordMonths.length === 1 && context.recordMonths[0] === 10 &&
    context.recordDates?.length === 1 && context.recordDates[0] === null;
  const equalAllocation = compileEqualAllocationHoldingLiteral(description);
  // 均等割・初回別枠・実加算額2倍は一般の額/倍率へ降格させない。全文・完全句・実recipientだけ。
  if (equalAllocation !== null || normalized.startsWith("QUOカードPay:基本枠")) return equalAllocation !== null && normalized === equalAllocation &&
    context.minShares.length === 1 && context.minShares[0] === 1000 &&
    context.recordMonths.length === 1 && context.recordMonths[0] === 1 &&
    context.recordDates?.length === 1 && context.recordDates[0] === null;
  const mealTicket = compileMealTicketSplitLiteral(description);
  // 分割比率・歴史100株を現在tierへ転用しない。全文・完全句・実recipientだけ。
  if (mealTicket !== null || normalized.includes("分割前表示")) return mealTicket !== null && normalized === mealTicket.shortSummary &&
    (context.minShares.length === 1 || context.minShares.length === 2) && context.minShares.every(value => value === mealTicket.minShares) &&
    context.recordMonths.length === context.minShares.length && context.recordMonths.every(value => value === 5 || value === 11) &&
    new Set(context.recordMonths).size === context.recordMonths.length &&
    context.recordDates?.length === context.minShares.length && context.recordDates.every(value => value === null);
  const bankDeposit = compileBankDepositChoiceLiteral(description);
  // ステップは回数ではない。預金上限・優遇と歴史的名簿条件を完全句へ束縛する。
  if (bankDeposit !== null || normalized.includes("ひまわりポイントサービス")) return bankDeposit !== null && normalized === bankDeposit.shortSummary &&
    context.minShares.length === 1 && context.minShares[0] === bankDeposit.minShares &&
    context.recordMonths.length === 1 && context.recordMonths[0] === 3 &&
    context.recordDates?.length === 1 && context.recordDates[0] === null;
  const musashino = compileMusashinoOfficialLiteral(description);
  // 公式採用後の年次/初回全文・完全句・単一実recipientだけ。初回を年次9月へ変えない。
  if (musashino !== null || normalized.startsWith("武蔵野銀行公式:")) return musashino !== null && normalized === musashino.shortSummary.normalize("NFKC") &&
    context.minShares.length === 1 && context.minShares[0] === musashino.minShares &&
    context.recordMonths.length === 1 && context.recordMonths[0] === musashino.recordMonth &&
    context.recordDates?.length === 1 && context.recordDates[0] === musashino.recordDate;
  const skiTickets = compileSkiTicketBundleLiteral(description);
  // 人数・季節・割引対象を別券へ移さない。全文・完全句・単一実recipientだけ。
  if (skiTickets !== null || normalized.includes("日本スキー場開発グループ")) return skiTickets !== null && normalized === skiTickets &&
    context.minShares.length === 1 && context.minShares[0] === 100 &&
    context.recordMonths.length === 1 && context.recordMonths[0] === 7 &&
    context.recordDates?.length === 1 && context.recordDates[0] === null;
  const hotelHolding = compileHotelHoldingLiteral(description);
  // 歴史100株・100株毎加算・初年度比は現在tierではない。全文/完全句/単一実recipientだけ。
  if (hotelHolding !== null || normalized.includes("継続条件:毎年")) return hotelHolding !== null && normalized === hotelHolding.shortSummary &&
    context.minShares.length === 1 && context.minShares[0] === hotelHolding.minShares &&
    context.recordMonths.length === 1 && context.recordMonths[0] === 8 &&
    context.recordDates?.length === 1 && context.recordDates[0] === null;
  const bankHistory = compileBankHoldingHistoryLiteral(description);
  // 全文1件・完全句・全recipientだけ。歴史1000株で現在3000株を置き換えない。
  if (bankHistory !== null || normalized.includes("継続条件:通常")) return bankHistory !== null && normalized === bankHistory.shortSummary &&
    context.minShares.length > 0 && context.minShares.every(value => value === 3000) &&
    context.recordMonths.length === context.minShares.length && context.recordMonths.every(value => value === 3) &&
    context.recordDates?.length === context.minShares.length && context.recordDates.every(value => value === null);
  const annualGift = compileAnnualGiftHistoryLiteral(description);
  // 明示scopeだけを新しい全文資格で読む。通常100株の旧要約は従来の照合を維持する。
  if (annualGift !== null && normalized.includes("継続条件")) return normalized === annualGift.shortSummary &&
    context.minShares.length > 0 && context.minShares.every(value => Number.isSafeInteger(value) && value >= 100) &&
    context.recordMonths.length > 0 && context.recordMonths.every(value => value === 2 || value === 8);
  const departmentHolding = compileDepartmentHoldingLiteral(description);
  // 歴史的100株は現在tierではない。完全な全文と定型句だけを別scopeで照合する。
  if (departmentHolding !== null || normalized.includes("3年判定:")) return departmentHolding !== null && normalized === departmentHolding &&
    context.minShares.length > 0 && context.minShares.every(value => Number.isSafeInteger(value) && value >= 100) &&
    context.recordMonths.length > 0 && context.recordMonths.every(value => value === 2 || value === 8);
  const holdingPointCarry = compileHoldingPointCarryLiteral(description);
  // 600株は保有期間/繰越の定義。既知全文と完全な定型句以外を一般株数へ降格させない。
  if (holdingPointCarry !== null || normalized.includes("繰越条件")) return holdingPointCarry !== null && normalized === holdingPointCarry &&
    context.minShares.length > 0 && context.minShares.every(value => Number.isSafeInteger(value) && value >= 600) &&
    context.recordMonths.length > 0 && context.recordMonths.every(value => value === 12);
  const clubCarry = compilePremiumClubCarryLiteral(description);
  // 繰越の株数を現tierへ転用しない。既知全文＋完全な定型句だけを別scopeで照合する。
  if (clubCarry !== null || normalized.includes("繰越:")) return clubCarry !== null && normalized === clubCarry &&
    context.minShares.length > 0 && context.minShares.every(value => Number.isSafeInteger(value) && value >= 1000) &&
    context.recordMonths.length > 0 && context.recordMonths.every(value => Number.isInteger(value) && value >= 1 && value <= 12);
  const pointExchange = compilePointExchangeLiteral(description);
  if (pointExchange !== null && shortSummary.normalize("NFKC").trim() !== pointExchange.shortSummary.normalize("NFKC")) return false;
  const admission = compileVenueAdmissionLiteral(description);
  if (admission !== null && normalized !== admission.normalize("NFKC")) return false;
  // 全文資格と施設・枚数・利用制限の同値が成立した場合だけ、固有施設名の
  // 「六本」を数量に数えない。原文・公開要約自体は変更しない。
  const withoutVenue = admission === null ? normalized : normalized.replace("六本木・西麻布店", "");
  // 実製品語2つと正準の正整数N周年は、原文の同一literalだけを照合する。
  // 周年を金額・株数・年数へ転用せず、後続の額や数量も通常どおり検証する。
  // `POTT20` `4℃` のような、英字か ℃ と一体の型番・ブランド名と、`2,500〜3,000円` のような幅、
  // `200株ごと` のような増え方の単位も、掲載文に同じ字句があるときだけ、ばらさずに通す。
  const numericTerm = /(?<![0-9A-Za-z.,\-万千百億兆])(?:(?<!\+)(?:3Dプリンター住宅|1デーパスポート|[1-9][0-9]*周年|[A-Za-z]+[0-9]+(?=$|[、。・()「」]|\s+(?![円枚個袋本箱株年月日回名人点口泊食冊%×x~ポセ]))|[1-9]°C|[1-9][0-9,]*~[1-9][0-9,]*(?:円|%|個|枚|本|袋|ポイント))|[1-9][0-9,]*株(?:ごと|超))/g;
  const literalText = (text: string) => text.normalize("NFKC").replace(/([0-9])\s*[~〜]\s*([0-9][0-9,]*)\s*(?=円|%|個|枚|本|袋|ポイント)/g, "$1~$2").replace(/株\s*毎(?=に)/g, "株ごと");
  const sourceNumericTerms = new Set(literalText(description).match(numericTerm));
  let normalizedSummary = literalText(withoutVenue).replace(numericTerm, term =>
    sourceNumericTerms.has(term) && (!term.endsWith("周年") || Number.isSafeInteger(Number(term.slice(0, -2))))
      ? term.replace(/[0-9]/g, "") : term);
  // 継続保有の定義にある株数は現tierの株数ではない。既知の完全句と明示scopeだけを束縛する。
  if (normalizedSummary.includes("継続条件")) {
    const source = splitHeadedDescription(description);
    if (source.malformed || source.heading === null) return false;
    const body = source.body.normalize("NFKC").replace(/\r\n/g, "\n");
    const sections = body.split("\n■継続保有期間について\n");
    if (sections.length !== 2) return false;
    const clause = sections[1].split("\n■")[0].trim();
    const numbers = clause.match(/[0-9]+/g);
    if (numbers === null || numbers.length !== 5 || numbers.some(value =>
      !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))) return false;
    // 実原文の転載を避け、数値slot以外の定義文全体を固定する。例外・名義交換もHOLD。
    if (createHash("sha256").update(clause.replace(/[0-9]+/g, "#")).digest("hex") !==
        "85f8a4cac6c0c3a82472df66d06424c4a9f197e68baf7ca55d4627fd1eb84ffe") return false;
    const [years, firstMonth, secondMonth, records, shares] = numbers.map(Number);
    const headings = body.match(/^【.*保有.*】$/gm);
    if (headings?.length !== 1 || headings[0] !== `【${years}年以上保有】` || !sections[0].split("\n").includes(headings[0]) ||
        firstMonth > 12 || secondMonth > 12 || firstMonth === secondMonth ||
        context.minShares.length === 0 || context.minShares.some(value => !Number.isSafeInteger(value) || value < shares) ||
        context.recordMonths.length === 0 || context.recordMonths.some(value => ![firstMonth, secondMonth].includes(value))) return false;
    const literal = `継続条件:${years}年以上・${firstMonth}月末/${secondMonth}月末同一株主番号${shares}株以上${records}回連続記録`;
    const scoped = new RegExp(`(^|[(、])${literal}(?=$|[)、])`, "u");
    // scopeの不一致を一般数値照合へ降格させない。句外の株数は従来のrecipient照合へ残す。
    if (normalizedSummary.split("継続条件").length !== 2 || !scoped.test(normalizedSummary)) return false;
    normalizedSummary = normalizedSummary.replace(scoped, (_match, boundary: string) => boundary);
  }
  // 同一(の)株主番号の「一株」は数量ではない。この同義2表記だけを
  // 原文で確認して比較時に外し、実際の株数・保有期間・金額には触れない。
  const identityTerm = /同一(?:の)?株主番号/g;
  const sourceHasIdentityTerm = description.normalize("NFKC").match(identityTerm) !== null;
  if (!sourceHasIdentityTerm && normalizedSummary.match(identityTerm) !== null) return false;
  const summaryWithoutIdentityNumber = sourceHasIdentityTerm
    ? normalizedSummary.replace(identityTerm, "株主番号") : normalizedSummary;
  // 上限株数はrecipientの下限ではない。原文と同じ完全な範囲だけを
  // 下限recipientに結び付け、上限単体や別tierを根拠にしない。
  const shareRange = /(?<![0-9.,+\-万千百億兆])([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)\s*株\s*以上\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)\s*株\s*未満/g;
  const ranges = [...description.normalize("NFKC").matchAll(shareRange)].map((m) =>
    [Number(m[1].replaceAll(",", "")), Number(m[2].replaceAll(",", ""))]);
  let rangesGrounded = true;
  const summaryWithoutRanges = summaryWithoutIdentityNumber.replace(shareRange, (_, low: string, high: string) => {
    const lower = Number(low.replaceAll(",", ""));
    const upper = Number(high.replaceAll(",", ""));
    if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || lower <= 0 || lower >= upper ||
        context.minShares.length === 0 || !context.minShares.every((value) => value === lower) ||
        !ranges.some(([sourceLower, sourceUpper]) => sourceLower === lower && sourceUpper === upper)) {
      rangesGrounded = false;
    }
    return "";
  });
  if (!rangesGrounded) return false;
  const facts = (text: string, strict: boolean): { value: number; unit: string }[] | null => {
    // Unicode省略記号は数値前の区切りだけで扱い、小数・桁区切りの
    // 直後や数値間の省略を別の数値の根拠へ変えない。
    // `①3枚` の丸数字は項目の番号。NFKC のまま読むと 13枚 になる。
    // 「万年筆」の「万年」は数ではない。
    const normalized = normalizeMonthPeriods(text.replace(/[①-⑳]/gu, " ").replace(/万年筆/g, "ペン").replace(/(?<![0-9０-９.,．，〇零一二三四五六七八九十百千万億兆])…(?=[0-9０-９])/g, " "));
    // 1万5千円の末尾5千円だけ、1億円の一部などを根拠にしない。
    const pattern = /(?<![0-9.,万千百億兆])((?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?)\s*(万|千|百)?\s*(円|ポイント|コイン|枚|個|袋|包|パック|セット|冊|ケース|リットル|室|杯|台|箱|ロール|輪|倍|割|歳|スマイル|マイル|pt|組|路線|球|級(?!品)|着|尾|GB|公演|ステージ|棟|ゲーム|ホール|商品|品(?!目|種)|缶(?!目|詰(?!め))|足(?!目|袋)|親等|種類|株|年|か月|月|日|回|名|人|点|口|泊|食|本|部|件|時間|分(?!の)|kg|Kg|g|ml|L|%)/g;
    const matches = [...normalized.matchAll(pattern)];
    const remainder = normalized.replace(pattern, "");
    if (strict && (/[0-9]/.test(remainder) ||
      /[〇零一二三四五六七八九十百千万億兆]+\s*(円|ポイント|コイン|枚|個|袋|包|パック|セット|冊|ケース|リットル|室|杯|台|箱|ゲーム|ホール|商品|品(?!目|種)|缶(?!目|詰(?!め))|足(?!目|袋)|親等|種類|株|年|か月|月|日|回|名|人|点|口|泊|食|本|件|時間|kg|Kg|g|ml|L|%)/.test(remainder))) return null;
    return matches.map((m) => ({ value: Number(m[1].replaceAll(",", "")) * (m[2] === "万" ? 10000 : m[2] === "千" ? 1000 : m[2] === "百" ? 100 : 1),
      unit: m[3] === "名" ? "人" : m[3] === "Kg" ? "kg" : m[3] === "pt" ? "ポイント" : m[3] }));
  };
  const have = facts(description, false);
  const wanted = facts(summaryWithoutRanges, true);
  if (have === null || wanted === null) return false;
  return wanted.every((wanted) => {
    if (!Number.isFinite(wanted.value)) return false;
    if (wanted.unit === "株") return context.minShares.length > 0 && context.minShares.every((value) => value === wanted.value);
    // 暦の月だけを権利月で裏づける。期間「か月」は掲載文の同じ単位を要する。
    if (wanted.unit === "月" && wanted.value === 0) return false;
    if (wanted.unit === "月" && context.recordMonths.includes(wanted.value)) return true;
    return have.some((source) => source.value === wanted.value && source.unit === wanted.unit);
  });
}

/**
 * `contractVersion` の形式 (日付 + 連番)。結果ファイル側のスキーマ検証に使う —
 * ここを外すと、結果行のフィールドを取り違えた入力 (掲載文が `contractVersion` に
 * 入る等) がスキーマを通ってしまい、契約違反の dry-run 出力に本文が乗る。
 */
export const CONTRACT_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}\.\d+$/;

/** 数量と重要条件を省略せず保持する上限。作業仕様書の上限と同じ値。 */
export const SUMMARY_MAX_CHARS = 256;

/** 取り込み前に揃える表記揺れ。 */
export function normalizeSummary(summary: string): string {
  // NFKC で全角英数字を半角に揃える (`１,０００円` → `1,000円`)。同じ意味の
  // 表現揺れの吸収で、内容は変えない (ルール2 の例外節: 入力の正規化)。
  // ローカル LLM 経路でも同じ正規化を後段で掛けていた。
  return (summary ?? "").normalize("NFKC").trim();
}

/**
 * 掲載文側の注記ブロックを導く記号。
 * `■贈呈時期` `◇保有する株式数に応じて…` `※ポイントは…` のように、
 * 出典サイトが説明文を始めるときに使う。要約に現れたら掲載文の取り込み。
 */
const ANNOTATION_MARKS = ["※", "■", "◆", "◇"] as const;

/** 事実の列挙ではなく説明文になっている兆候。 */
const POLITE_ENDINGS = ["です。", "ます。", "ください", "いたします"] as const;

export type SummaryViolation = {
  rule: "annotation" | "too_long" | "prose" | "empty" | "internal";
  detail: string;
};

/** 1 件の要約を検査する。違反が無ければ空配列。 */
export function checkSummary(summary: string): SummaryViolation[] {
  const text = (summary ?? "").trim();
  const out: SummaryViolation[] = [];
  if (text === "") {
    out.push({ rule: "empty", detail: "要約が空" });
    return out;
  }
  // タスク掲載文の先頭にある内部 headed marker を写した要約は、公開面に
  // 内部 encoding が漏れるので落とす (読みやすい条件文言自体は落とさない)。
  // 取り込み側は NFKC 済み (：→:) で来るため両形を見る。書き出し側の
  // checkSummary (素文) と取り込み側 (正規化済み) のどちらからも漏らさない。
  if (text.includes(HEADED_MARK) || text.normalize("NFKC").includes(HEADED_MARK.normalize("NFKC"))) {
    out.push({ rule: "internal", detail: "内部 headed marker を含む" });
  }
  const marks = ANNOTATION_MARKS.filter((m) => text.includes(m));
  if (marks.length > 0) {
    out.push({
      rule: "annotation",
      detail: `掲載文の注記記号 ${marks.join(" ")} を含む`,
    });
  }
  if (text.length > SUMMARY_MAX_CHARS) {
    out.push({
      rule: "too_long",
      detail: `${text.length} 字 (上限 ${SUMMARY_MAX_CHARS})`,
    });
  }
  const polite = POLITE_ENDINGS.filter((p) => text.includes(p));
  if (polite.length > 0) {
    out.push({
      rule: "prose",
      detail: `説明文調の表現 ${polite.join(" ")} を含む`,
    });
  }
  return out;
}

/** 要約が掲載文の逐語コピーになっていないか (事実の最小表現は除外する)。 */
export function isVerbatimCopy(summary: string, description: string): boolean {
  const s = (summary ?? "").trim();
  const d = (description ?? "").trim();
  if (s === "" || d === "") return false;
  // 事実そのもの (「1,000円相当」「5kg」「優待券2枚」等) は言い換えようが無く、
  // 一致しても掲載文の"表現"を写したことにはならない。実測では掲載文1行目と
  // 一致する 759 行の中央値が 8 字・最大 34 字で、全て事実の記述だった。
  // 長い一致だけを逐語コピーとして扱う。
  const VERBATIM_MIN_CHARS = 40;
  if (s.length < VERBATIM_MIN_CHARS) return false;
  return d.includes(s);
}

/** 違反を 1 行の可読文字列にする (ログ出力用)。 */
export function formatViolations(v: SummaryViolation[]): string {
  return v.map((x) => `${x.rule}: ${x.detail}`).join(" / ");
}
