/**
 * 優待 1 行の分野 (`genres.ts`) を、見出しの品名と説明文から決める純関数。
 *
 * もとは会社ごとに 1 つだけ、掲載文を全部つないだ文に最初に当たったキーワードで決めていた。
 * QUOカードと自社製品を出す会社の全部の行が QUOカード になり、「デジタルギフト」のように表に
 * 無い品は「その他」に落ちていた。分野の一覧と絞り込みは行ごとの分野を集めて作るので、行ごとに
 * 「投資を始めたばかりの人が、その分野の一覧にあるはずと思うか」で決める。
 *
 * 見る順番:
 * 1. 見出しの品名。複数あるときは、その行の説明文に先に出てくるもの (株数や月でもらえる物が違う)。
 * 2. 品名が中身を表さないとき (「株主優待券」「自社製品」) は、説明文に最初に出てくる品。
 * 3. 説明文にも無いときは、会社ごとの表 (`COUPON_OF`・`GOODS_OF`)、本文、業種の順。
 *
 * 分からないものを近い分野へ寄せない。「買い物・サービスの券」と「食べ物以外の自社製品」までは
 * 見出しの語で決まる。それも無ければ「その他」。
 */

import { splitHeadedDescription } from "./estimated-value-guard.js";
import type { GenreSlug } from "./genres.js";
import { headingItem } from "./headed-summary.js";

/** 全角半角・大小文字・空白の違いを消す。以下の語はすべてこの形で書く。 */
const fold = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

/** 身に着ける物。服の店の割引券は、美容・ファッションではなく買い物の券に入れる。 */
const CLOTHES: readonly [GenreSlug, RegExp] = ["beauty", /衣料|肌着|シャツ|紳士服|婦人服|スーツ|ファッション|アパレル|ジュエリー|ネクタイ|靴|ワンピース/];

/** 品名に当てる語。1 つの品名には上から順に当てる (「美術館カレンダー」は暦、「ホテル食事券」は食事)。 */
const KINDS: readonly (readonly [GenreSlug, RegExp])[] = [
  ["living", /カレンダー|手帳|ダイアリー/],
  ["quo-card", /quo|クオ・?カード/],
  ["other", /宝くじ|nft|ラウンジ(?:会員|の?利用)|会員資格|会員ステージ|入会資格|紹介(?:特典|制度)|cluboff|クラブオフ|ベネフィット|利用特典|利用権|ランチの権利|写真撮影|住宅ブランド|マイホーム|tierプログラム/],
  ["voucher", /(?:優待|特別|割引|特典|株主)(?:価格)?(?:での)?(?:カタログ)?(?:販売|購入)|カタログ販売|販売価格(?:割引|優待)|(?:商品|製品|サービス|用品|カートリッジ)の?(?:優待|株主)?割引/],
  ["financial", /暗号資産|ビットコイン|預金|金利|証券(?!取引所|新聞|コード)|(?:取引|売買|口座)(?:管理)?(?:手数)?料|手数料無料|ipo|(?<![クド])ローン(?!チ)|投資信託/],
  ["point", /ポイント|マイル(?![ドズア])|プレミアム優待倶楽部|コイン(?!パーキング|ランドリー)/],
  ["rice", /おこめ|お米|新米|白米|精米|無洗米|玄米|米穀|ブランド米|こしひかり|コシヒカリ|あきたこまち|つや姫|ゆめぴりか|(?<=[産のた])米(?!菓|粉|国|沢|麹)|^米$|米(?=[(]?[0-9]+(?:kg|キロ|合))/],
  ["dining", /食事(?!クーポン)|飲食(?!施設(?:で|での))|グルメカード|レストラン|ディナー|ランチ|ラーメン(?:無料)?券|ラーメン[^、]{0,6}杯|外食|居酒屋|茶屋|茶寮|カフェ(?!テリア|イン|プレート)|cafe|ビュッフェ|すかいらーく|お食い初め|マックカード|ソフトドリンク|コーヒー(?:無料)?券/],
  ["leisure", /映画|シネマ/],
  ["gift-card", /ギフトカード|デジタルギフト|電子ギフト|ギフトコード|(?:amazon|アマゾン|uc|jcb|vja|visa|電子|花とみどりの?)ギフト券|^ギフト券$|e-?gift|giftee|amazon|アマゾン|電子マネー|paypay|えらべるpay|選べるpay|デジコ|majica|gyomuca|図書カード|(?<!王国)図書券|プリペイドカード|プリカ|wallet/],
  ["leisure", /博物館|美術館|水族|動物園|ミュージアム|劇場|歌舞伎|歌劇|演劇|観劇|観戦|観覧|鑑賞|公演|番組(?!.{0,8}グッズ)|収録|視聴|動画配信|hulu|試聴会|体験(?!プラン|\(10万)|見学|説明会|招待券|ペアチケット|花火|ドーム(?!型)/],
  ["travel", /乗車|乗船|搭乗|航空|国内線|国際線|国内定期路線|鉄道|電車|バス(?!ケット|タ|ト|ソルト|グッズ|セット|ハーブ|&|ボ|用)|全線|運賃|優待番号|上級会員|クルーズ|フェリー|海賊船|宿泊|試泊|ホテル(?!入浴)|旅館|客室|室料|オーベルジュ|旅行|ツアー|リゾート|レンタカー|カーシェア|タイムズカー|タクシー|駐車|グランピング|ロープウェ|ケーブルカー/],
  ["leisure", /(?<!優先)入場|入園|入館|入浴(?!剤)|遊園|テーマパーク|フリーパス|(?<!株主|優待)パスポート|ピューロランド|ゴルフ(?!5|ショップ|用品)|カン[トツ]リー|(?<!ウイ)スキー|リフト|リシャフト|ボウリング|カラオケ|ダジュール|快活club|スポーツ(?!デポ|オーソリティ|ショップ|用品)|フィットネス|スイム|トレーニング|競馬|(?<!ド)ライブ|コンサート|マラソン|音楽|温浴|温泉(?!.{0,6}(?:ホテル|旅館|宿))|サウナ|レジャー|遊戯|遊び場|遊覧|ライン下り|天望|庭園|サマーランド|イベント|expo招待|しのびの里|gigo|ファンクラブ|ゲーム/],
  ["beauty", /化粧|コスメ|美容|エステ(?!ー)|ヘア|スキンケア|ボディケア|ローション|シャンプー|リラクゼーション|ファッションレンタル/],
  CLOTHES,
  ["medical", /人間ドック|脳ドック|健診|検診|健康診断|健康管理|検査|医療|介護|老人ホーム|クリニック|施術|漢方|機能改善|メンタル/],
  ["catalog", /カタログ|選べるギフト/],
  ["food", /食品|飲料|飲食施設|菓子|グルメ|水産|海産|鮮魚|ホタテ|いくら|明太子|うなぎ|精肉|ミートギフト|食料|牛(?!乳石鹸|革)|ハム(?!スタ)|海苔|茶(?!碗|道)|酒|ワイン|ビール|ウイスキー|ドリンク|ジュース|ネクター|秘水|水素水|ウォーター(?!ズ)|麺|そうめん|うどん|そば|カレー|バーモント|バモント|調味|味噌|醤油|ドレッシング|ふりかけ|ジャム|サプリ|青汁|コラーゲン|アラプラス|青果|果物|果実|フルーツ|りんご|みかん|ピオーネ|ブルーベリー|はちみつ|野菜|キノコ|きのこ|パン(?!フ|ツ|ダ|チ)|鶏卵|たまご|びん詰|缶詰|コーヒー|ラーメン|そうざい|惣菜|チョコ|スープ|レトルト|冷凍|なめ茸|梅|もち|アイス(?!ホ|タ)|ソフトクリーム|ハーゲンダッツ|乳製品|ヨーグルト|チーズ|砂糖|小麦|(?<!エンジン)オイル|食用油/],
  ["catalog", /特産|名産|県産(?:品|商品)|地場/],
  ["living", /タオル|洗剤|文具|筆記具|万年筆|シース|雑貨|食器|ティッシュ|トイレットペーパー|マスキング|マスク|入浴剤|傘|ミニチュア|ぬいぐるみ|家電|家具|寝具|防災|花とみどり|植物|雑誌|新聞/],
];

/** 買い物・サービスの券を表す語。見出しの品名がこれだけなら、何に使う券かを説明文から探す。 */
const COUPON = /割引|値引|優待券|商品券|買い?物|金券|クーポン|引換|利用券|無料券|ギフト券|セール|優待カード|オーナーズカード|特典カード|優待証|サービス券|チケット|会員(?!アプリ|サイト)|(?<!証)券|カード|%/;
/** 説明文の中で「買い物・サービスの割引」を表す語。ほかの品より先に出てきたら、買い物の券とみなす。 */
const SHOPPING = /買い?物|商品券|百貨店|ストア|通販|オンライン(?:ショップ|サイト|販売)|ショップ|ecサイト|セール|割引(?:クーポン)?コード|[0-9]%引|リフォーム|工事|仲介|内装|婚礼|ウエ?ディング|和装|入会券/;
/** 食べ物とは限らない物。 */
const GOODS = /製品|商品|優待品|限定品|企画品|日用|グッズ|詰め?合わ?せ|ギフト|セット|box|ボックス/;
const GIVE = /寄付|寄附|募金|社会貢献/;
/** 物そのものの分野。券で「割引」になっていれば、もらえるのは物ではなく買い物の割引。 */
const THINGS: ReadonlySet<GenreSlug> = new Set(["catalog", "food", "rice", "living", "gift-card"]);
/** 券の使い道として説明文から読む分野。食品や、対象外の品の名前は、使い道とは限らない。 */
const COUPON_KINDS: ReadonlySet<GenreSlug> = new Set(["dining", "travel", "leisure", "beauty", "medical", "financial", "voucher"]);
/** 自社製品の中身として説明文から読む分野。「3,000ポイント分の商品」のポイントは中身ではない。 */
const GOODS_KINDS: ReadonlySet<GenreSlug> = new Set(["quo-card", "gift-card", "rice", "food", "dining", "beauty", "living", "catalog", "medical", "voucher"]);

/** 説明文に使い道が無い券で、注記 (「当社グループの飲食店でご利用いただけます」) から読む語。 */
const USED_AT: readonly (readonly [GenreSlug, RegExp])[] = [
  ["dining", /レストラン|飲食店|お食事|居酒屋/],
  ["leisure", /カラオケ|カン[トツ]リー|ゲームセンター|アミューズメント|遊園地|映画館/],
  ["travel", /鉄道|ホテル|宿泊/],
];

/** 何の店・施設で使う券かが掲載文に書かれていない会社。会社の事業そのものなので、行の文からは決められない。 */
const COUPON_OF: Readonly<Record<string, GenreSlug>> = {
  // 飲食店
  "2694": "dining", "2705": "dining", "2798": "dining", "3087": "dining", "3175": "dining", "3193": "dining", "3196": "dining",
  "3224": "dining", "3317": "dining", "3372": "dining", "3397": "dining", "3418": "dining", "3543": "dining", "3561": "dining",
  "3563": "dining", "428A": "dining", "7562": "dining", "7604": "dining", "7611": "dining", "7621": "dining", "7918": "dining",
  "8153": "dining", "8179": "dining", "9861": "dining", "9936": "dining",
  // 鉄道、ホテル、旅行会社
  "5261": "travel", "9020": "travel", "9022": "travel", "9603": "travel", "9616": "travel",
  // 遊び場、ボウリング場、ゲームセンター
  "4343": "leisure", "4680": "leisure", "6570": "leisure",
  // 人間ドックの予約サイト
  "5619": "medical",
};
/** 何の製品かが掲載文に書かれていない会社。業種 (化学・卸売業など) からも分からない。 */
const GOODS_OF: Readonly<Record<string, GenreSlug>> = {
  "2198": "food", "2750": "food", "4524": "food", "4559": "food", "6222": "food", "7185": "food", "7413": "food", "7481": "food", "8045": "food",
  "3726": "beauty", "4922": "beauty", "4923": "beauty", "4926": "beauty", "7872": "beauty",
  "7780": "living", "7839": "living",
};

const kindOf = (item: string): GenreSlug | null => {
  const kind = KINDS.find(([, pattern]) => pattern.test(item))?.[0] ?? null;
  return kind !== null && (THINGS.has(kind) || CLOTHES[1].test(item)) && /割引|値引|クーポン/.test(item) ? "voucher" : kind;
};

type Found = { slug: GenreSlug; at: number };

/** 語の並びのうち、文に最初に出てくるもの。`allowed` に無い分野の語は読み飛ばす。 */
function firstOf(text: string, words: readonly (readonly [GenreSlug, RegExp])[], allowed: ReadonlySet<GenreSlug> | null): Found | null {
  let best: Found | null = null;
  for (const [slug, pattern] of words) {
    if (allowed !== null && !allowed.has(slug)) continue;
    const at = text.search(pattern);
    if (at >= 0 && (best === null || at < best.at)) best = { slug, at };
  }
  return best;
}
const WITH_SHOPPING: typeof KINDS = [...KINDS, ["voucher", SHOPPING]];

/** 見出しの品名 1 つ。`slug` は品名だけで決まる分野 (決まらなければ null)。 */
type Item = { name: string; slug: GenreSlug | null };

/** 見出しの品名が、説明文のどこに出てくるか。「自社グループ株主優待券」は「優待券」と書かれることがある。出てこなければ -1。 */
function positionOf(name: string, text: string): number {
  const plain = name.replace(/^「[^」]*」/, "").replace(/^(?:自社|当社)?(?:グループ)?(?:株主)?ご?/, "");
  const ticket = name.match(/(?:優待|割引|利用|引換|商品)券$/)?.[0] ?? name;
  const at = [name, plain, plain.replace(/^優待/, ""), ticket].filter((part) => part.length >= 3).map((part) => text.indexOf(part)).filter((found) => found >= 0);
  return at.length === 0 ? -1 : Math.min(...at);
}

/** 品名が並ぶ見出しから、この行の品を選ぶ。説明文に先に出てくるもの。どれも出てこなければ null。 */
function pickItem(items: readonly Item[], text: string, company: GenreSlug | undefined): Item | null {
  if (items.length <= 1) return items[0] ?? null;
  const others = new Set([...GOODS_KINDS].filter((slug) => slug !== "voucher" && !items.some((item) => item.slug === slug)));
  const shown = items.flatMap(({ name, slug }): { item: Item; at: number }[] => {
    const at = positionOf(name, text);
    if (slug !== null) {
      const words = KINDS.filter(([kind]) => kind === slug).map(([, pattern]) => text.search(pattern));
      if (slug === "voucher") words.push(text.search(/割引|優待価格|特別価格/));
      if (slug === "dining") words.push(text.search(/電子チケット/));
      const seen = [at, ...words].filter((position) => position >= 0);
      return seen.length === 0 ? [] : [{ item: { name, slug }, at: Math.min(...seen) }];
    }
    if (at >= 0 && (GOODS.test(name) || COUPON.test(name))) return [{ item: { name, slug }, at }];
    // 「自社製品」とだけある品は、説明文に中身の名前 (カレー、飲料) で書かれている。
    const thing = GOODS.test(name) && !COUPON.test(name) ? firstOf(text, KINDS, others) : null;
    return thing === null ? [] : [{ item: { name, slug: company ?? thing.slug }, at: thing.at }];
  });
  if (shown.length === 0) return null;
  const first = shown.reduce((best, one) => (one.at < best.at ? one : best)).item;
  // カタログに載った自社製品を割引価格で買えるもの。もらえるのはカタログの品ではない。
  return first.slug === "catalog" ? (shown.find(({ item }) => item.slug === "voucher")?.item ?? first) : first;
}

/** 分野を決めた手がかり。突き合わせと試験のために返す。 */
export type GenreBasis = "heading" | "summary" | "body" | "company" | "coupon" | "goods" | "give" | "none";

/** 掲載文 (見出し付き) と説明文から、分野とその手がかりを返す。 */
export function benefitGenre(input: {
  code: string;
  description: string;
  /** 自社の説明文。まだ無い行は null。 */
  summary: string | null;
  /** EDINET の提出者業種 (`core_stocks.sector33`)。無ければ null。 */
  industry: string | null;
}): { slug: GenreSlug; basis: GenreBasis } {
  const split = splitHeadedDescription(input.description);
  const heading = (split.malformed || split.heading === null ? "" : (headingItem(split.heading) ?? split.heading)).normalize("NFKC");
  // 括弧の中 (「優待券(3月末)」「販売(食品(サプリメント)、化粧品)」) は品名に数えない。
  const inner: string[] = [];
  let outer = heading;
  while (/\([^()]*\)/.test(outer)) outer = outer.replace(/\(([^()]*)\)/g, (_, note: string) => { inner.push(note); return ""; });
  const items = fold(outer).split(/[、,・|/]|または|又は|もしくは|および|及び/)
    .filter((name) => name !== "").map((name): Item => ({ name, slug: kindOf(name) }));
  const notes = fold(inner.join(" "));
  // 注記 (※・■・◇) より前が、その株数でもらえる物。説明文がまだ無い行はここを読む。
  const text = fold(input.summary ?? split.body.split(/\n(?=\s*[※■◇◆《])/)[0]);
  const company = GOODS_OF[input.code];
  const ownGoods: GenreSlug = company ?? (input.industry === "食料品" || input.industry === "水産・農林業" ? "food" : "living");

  const item = pickItem(items, text, company);
  if (item !== null && item.slug !== null) {
    if (item.slug === "gift-card" && /自社(?:製品|商品)と引/.test(notes)) return { slug: ownGoods, basis: "goods" };
    // その会社の店だけで使えるプリペイドカードとポイント。
    const ownCard = (item.slug === "gift-card" && item.name.includes("プリペイド")) || (item.slug === "point" && /アプリ|カード/.test(item.name));
    if (ownCard && COUPON_OF[input.code] !== undefined) return { slug: COUPON_OF[input.code], basis: "company" };
    return { slug: item.slug, basis: "heading" };
  }
  if (items.length > 0 && items.every(({ name }) => GIVE.test(name))) return { slug: "social", basis: "give" };

  const names = item === null ? items.map(({ name }) => name).join(" ") : item.name;
  const coupon = COUPON.test(names), goods = GOODS.test(names);
  if (company !== undefined && goods && (item === null || !coupon)) return { slug: company, basis: "company" };
  const choosable = /選択|選べ|選ぶ/.test(text);
  if (item === null && choosable && names.includes("カタログ")) return { slug: "catalog", basis: "heading" };

  // 「金券」と「優待品」は、QUOカードやポイントのこともある。
  const allowed = item === null || names.includes("金券") ? null : coupon ? COUPON_KINDS : goods && /自社|当社|グループ|オリジナル/.test(names) ? GOODS_KINDS : null;
  const words = coupon ? WITH_SHOPPING.filter((entry) => entry !== CLOTHES) : WITH_SHOPPING;
  const read = firstOf(text, words, allowed) ?? firstOf(notes, words, allowed);
  if (read !== null && read.slug !== "voucher") return { slug: read.slug, basis: "summary" };
  if (coupon && COUPON_OF[input.code] !== undefined) return { slug: COUPON_OF[input.code], basis: "company" };
  // 自社製品と書かれていない「商品」「優待品」から選ぶものは、カタログから選ぶ優待と同じ。
  if (choosable && ((item === null ? items : [item]).some(({ name }) => /^(?:自社選定の)?(?:優待)?(?:商品|品)$|特選ギフト$/.test(name)) ||
      (item === null && /相当の商品/.test(text)))) return { slug: "catalog", basis: "goods" };
  if (item === null) {
    const named = items.find(({ slug }) => slug !== null)?.slug ?? null;
    if (named !== null && !(read !== null && SHOPPING.test(names))) return { slug: named, basis: "heading" };
  }
  // 「自社商品の通販で使えるクーポン」は券。「自社商品か、施設の商品券」は商品。
  const at = item === null || coupon || !goods ? -1 : text.indexOf(item.name);
  if (at >= 0 && !/^(?:券|の.{0,6}(?:通販|割引|販売|価格))/.test(text.slice(at + names.length))) return { slug: ownGoods, basis: "goods" };
  if (read !== null) return { slug: read.slug, basis: "summary" };
  if (coupon) {
    const used = firstOf(fold(split.body), USED_AT, null);
    return used === null ? { slug: "voucher", basis: "coupon" } : { slug: used.slug, basis: "body" };
  }
  if (goods || GOODS.test(text)) return { slug: ownGoods, basis: "goods" };
  if (COUPON.test(text)) return { slug: "voucher", basis: "coupon" };
  if (GIVE.test(text)) return { slug: "social", basis: "give" };
  return { slug: "other", basis: "none" };
}

/**
 * 会社の開示から入れた行の分野。読み手が開示を読んで選んでいるので、その答えを使う。
 * 見出しの品名だけで決まるときだけ規則に揃える (同じ品が、行の出どころで別の分野に分かれない)。
 */
export function disclosureGenre<T extends string>(row: { code: string; description: string; summary: string | null }, chosen: T): GenreSlug | T {
  const { slug, basis } = benefitGenre({ ...row, industry: null });
  return basis === "heading" ? slug : chosen;
}
