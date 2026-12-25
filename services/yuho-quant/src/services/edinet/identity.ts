/** 提出者 EDINET コードから銘柄を特定する。原本の secCode は変更しない。 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { sqliteTable, text, type BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { parseStockCode } from "../../../../../src/shared/jpx/stock-code.js";
import { stocks } from "../../../../../src/shared/db/core-schema.js";
import { yuhoDocuments } from "../../db/schema.js";
import { isAnnualSecuritiesReport, isUnassignedEdinetSecCode, resolveReportPeriodEnd, secCodeToTicker, type EdinetDoc } from "./types.js";

// Python master_sync が実 Notion ① から更新する既存の逆引き区画。読み取りのみ。
const notionPages = sqliteTable("jss_notion_pages", {
  code: text("code").notNull(),
  db: text("db").notNull(),
  pageId: text("page_id").notNull(),
});

/** 情報修正の完了CASでも、同じ既存issuer逆引きを原子的に検査する。 */
export function edinetTickerIdentityGuard(db: BaseSQLiteDatabase<"async", unknown, Record<string, unknown>>,
  edinetCode: string, ticker: string) {
  return db.select({ identityUnchanged: sql`json(case when (select count(*) from ${notionPages}
    where ${notionPages.db}='stock_master_by_edinet' and ${notionPages.code}=${edinetCode})=1
    and exists(select 1 from ${notionPages} where ${notionPages.db}='stock_master_by_edinet'
      and ${notionPages.code}=${edinetCode} and ${notionPages.pageId}=${ticker})
    then 'null' else '' end)` }).from(sql`(select 1)`);
}

/** マスタ未到着と、既存行が正規取込母集団外である場合を混同しない。 */
export async function loadKnownStockCodes(
  db: BaseSQLiteDatabase<"async", unknown, Record<string, unknown>>, codes: string[]
): Promise<Set<string>> {
  const unique = [...new Set(codes)];
  const found = new Set<string>();
  for (let i = 0; i < unique.length; i += 90) {
    const batch = unique.slice(i, i + 90);
    const rows = await db.select({code: stocks.code}).from(stocks).where(inArray(stocks.code, batch));
    for (const {code} of rows) {
      if (!batch.includes(code) || found.has(code)) throw new Error("EDINETマスタコード照合が不正");
      found.add(code);
    }
  }
  return found;
}

export async function loadEdinetTickerMap(
  db: BaseSQLiteDatabase<"async", unknown, Record<string, unknown>>,
  edinetCodes: string[]
): Promise<Map<string, string>> {
  const codes = [...new Set(edinetCodes)];
  if (codes.length === 0) return new Map();
  const out = new Map<string, string>();
  // D1 bind 上限100以内。区画＋issuerの既存PKだけを照会する。
  for (let i = 0; i < codes.length; i += 90) {
    const batch = codes.slice(i, i + 90);
    const rows = await db.select({ edinetCode: notionPages.code, ticker: notionPages.pageId })
      .from(notionPages)
      .where(and(eq(notionPages.db, "stock_master_by_edinet"), inArray(notionPages.code, batch)));
    for (const row of rows) {
      if (!batch.includes(row.edinetCode) || !/^E\d{5}$/.test(row.edinetCode)
        || parseStockCode(row.ticker) !== row.ticker || out.has(row.edinetCode)) {
        throw new Error("EDINET提出者の銘柄逆引きが不正または非一意です。");
      }
      out.set(row.edinetCode, row.ticker);
    }
  }
  return out;
}

/**
 * 証券コードの無い有報の提出者を、銘柄へ引く。① の逆引きに無い会社だけ、取り込み済みの
 * 有報の提出者コードで引く。上場廃止になると ① から外れ、一覧の証券コードも空になるため。
 * 同じ提出者の有報が2つ以上の銘柄に付いている会社は、どちらか決められないので引かない。
 */
export async function loadAnnualFilerTickers(
  db: BaseSQLiteDatabase<"async", unknown, Record<string, unknown>>,
  edinetCodes: string[]
): Promise<Map<string, string>> {
  const out = await loadEdinetTickerMap(db, edinetCodes);
  const unknown = [...new Set(edinetCodes)].filter((code) => !out.has(code));
  for (let i = 0; i < unknown.length; i += 90) {
    const past = new Map<string, string[]>();
    for (const row of await db
      .selectDistinct({ edinetCode: yuhoDocuments.edinetCode, ticker: stocks.code })
      .from(yuhoDocuments)
      .innerJoin(stocks, eq(yuhoDocuments.stockId, stocks.id))
      .where(inArray(yuhoDocuments.edinetCode, unknown.slice(i, i + 90)))) {
      past.set(row.edinetCode, [...(past.get(row.edinetCode) ?? []), row.ticker]);
    }
    for (const [edinetCode, tickers] of past) {
      if (tickers.length === 1) out.set(edinetCode, tickers[0]);
      else console.warn(`[edinet] 過去の有報が複数の銘柄に付いているため特定しない: ${edinetCode} → ${tickers.join(", ")}`);
    }
  }
  return out;
}

/**
 * 証券コードが明記されていれば従来の厳密変換のみ。NULL/未割当00000に限り、
 * 年次書類自身の提出者を既存マスタで解決する。未観測は null のまま返す。
 * 大量保有の issuerEdinetCode (提出者と異なる会社) は有報には使わない。
 */
export function resolveAnnualTicker(
  doc: EdinetDoc,
  edinetToTicker: ReadonlyMap<string, string>
): string | null {
  if (!isUnassignedEdinetSecCode(doc.secCode)) return secCodeToTicker(doc.secCode);
  if (!isAnnualSecuritiesReport(doc) || doc.withdrawalStatus !== "0"
    || doc.docInfoEditStatus !== "0" || doc.disclosureStatus !== "0"
    || resolveReportPeriodEnd(doc) === null) return null;
  if (doc.edinetCode === null) return null;
  const ticker = edinetToTicker.get(doc.edinetCode);
  if (ticker === undefined) return null;
  if (parseStockCode(ticker) !== ticker) {
    throw new Error("EDINET提出者の銘柄逆引きが不正です。");
  }
  return ticker;
}
