/**
 * 優待の分野 (画面では「ジャンル」) の一覧と、D1 の `yutai_genres` への写し。
 * どの行をどの分野に入れるかは `benefit-genre.ts` が決める。
 */
import { yutaiGenres } from "../src/db/schema.js";
import type { YutaiFullImportDb } from "./yutai-full-import.js";

/** 分野の正本。名前と説明はホームの一覧にそのまま出る。 */
export const YUTAI_GENRES = [
  { slug: "food", name: "食品・飲料", description: "食品、飲み物、お菓子、お酒" },
  { slug: "dining", name: "食事券・外食", description: "食事券、飲食店の割引券" },
  { slug: "rice", name: "お米", description: "お米、おこめ券" },
  { slug: "travel", name: "交通・旅行", description: "乗車券、航空券の割引、宿泊、旅行" },
  { slug: "leisure", name: "レジャー・娯楽", description: "映画、観戦、施設の入場券、スポーツ、見学会" },
  { slug: "beauty", name: "美容・ファッション", description: "化粧品、衣料品、美容の割引" },
  { slug: "living", name: "暮らし・住まい", description: "日用品、カレンダー、食べ物以外の自社製品" },
  { slug: "gift-card", name: "ギフトカード", description: "デジタルギフト、電子マネー、図書カード" },
  { slug: "quo-card", name: "QUOカード", description: "QUOカード、QUOカードPay" },
  { slug: "voucher", name: "金券・商品券", description: "買い物やサービスの割引券、商品券、クーポン" },
  { slug: "catalog", name: "カタログギフト", description: "カタログから選ぶ品、地域の特産品" },
  { slug: "point", name: "ポイント", description: "ポイント、マイル" },
  { slug: "financial", name: "金融サービス", description: "預金の金利、証券の手数料、暗号資産" },
  { slug: "medical", name: "医療・介護", description: "健診、介護、医療" },
  { slug: "social", name: "社会貢献", description: "受け取り方が寄付だけの優待" },
  { slug: "other", name: "その他", description: "宝くじ、会員資格など" },
] as const;

/** 分野の記号。URL (`/genres/<slug>`) にも使う。 */
export type GenreSlug = (typeof YUTAI_GENRES)[number]["slug"];

/** D1 にある分野の id。 */
export async function loadGenreIds(db: YutaiFullImportDb): Promise<ReadonlyMap<string, number>> {
  return new Map((await db.select({ id: yutaiGenres.id, slug: yutaiGenres.slug }).from(yutaiGenres)).map((g) => [g.slug, g.id]));
}

/** 分野の id。D1 に無い分野へ黙って入れない。 */
export function genreIdOf(ids: ReadonlyMap<string, number>, slug: string): number {
  const id = ids.get(slug);
  if (id === undefined) throw new Error(`分野 ${slug} が D1 にありません`);
  return id;
}

/**
 * 正本を D1 へ写す。違う行だけを slug で上書きし、消さず、id も変えない
 * (対象外の銘柄の優待行が `genre_id` で参照していて、外部キーは ON DELETE no action)。
 */
export async function syncGenres(db: YutaiFullImportDb): Promise<ReadonlyMap<string, number>> {
  const stored = new Map((await db.select().from(yutaiGenres)).map((g) => [g.slug, g]));
  for (const { slug, name, description } of YUTAI_GENRES) {
    const now = stored.get(slug);
    if (now?.name === name && now.description === description) continue;
    await db.insert(yutaiGenres).values({ slug, name, description })
      .onConflictDoUpdate({ target: yutaiGenres.slug, set: { name, description } });
  }
  return loadGenreIds(db);
}
