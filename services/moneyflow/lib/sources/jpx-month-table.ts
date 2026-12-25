/**
 * JPX「投資部門別売買状況」の月次一覧 (株式 00-01.html / ETF 02.html / REIT 03.html) の年の替わり目。
 *
 * 一覧ページは「見出しの年の1〜12月」の表が1つと、年を選ぶ欄 (`select.backnumber`) で
 * できている。年が替わって同じ URL が新しい年の表になると、1月分が載る2月上旬まで
 * 全部の月が "-" になり、その間に載る前年12月分は前年のページにだけ置かれる。
 * 今年のページだけを読んでいると、毎日止まり続けたうえに12月分を取り損ねる。
 *
 * ここでは「表を読み切れて、しかも1件も載っていない」と言い切れるときだけ前年の
 * ページを案内する。1件でも載っている表・読み切れない表は null を返し、各取得元の
 * 従来の厳密な解析 (様式変更なら throw) に任せる。
 */

const BASE = "https://www.jpx.co.jp";
const TABLE_RE = /<table\b[^>]*>([\s\S]*?)<\/table>/g;
const ROW_RE = /<tr\b[^>]*>([\s\S]*?)<\/tr>/g;
const CELL_RE = /<t([hd])\b[^>]*>([\s\S]*?)<\/t\1>/g;
const YEAR_SELECT_RE = /<select\b[^>]*\bclass="[^"]*\bbacknumber\b[^"]*"[^>]*>([\s\S]*?)<\/select>/g;
const OPTION_RE = /<option\b[^>]*\bvalue="([^"]*)"[^>]*>([\s\S]*?)<\/option>/g;
const YEAR_PAGE_PATH_RE = /^\/markets\/statistics-equities\/investor-type\/[\w-]+\.html$/;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** まだ1件も載っていない年の一覧と、その前年のページ。 */
export interface JpxPreviousYearPage {
  /** 一覧が今表示している年 (まだ1件も載っていない年)。 */
  emptyYear: number;
  /** 前年のページの絶対 URL (年を選ぶ欄に載っているもの。推測で組み立てない)。 */
  url: string;
}

function cellsOf(rowHtml: string): string[] {
  return [...rowHtml.matchAll(CELL_RE)].map((m) => m[2]!.trim());
}

/** 見出し行「YYYY年 | 1月 | … | 12月」なら年を返す。 */
function yearOfHeader(cells: readonly string[]): number | null {
  const [head, ...months] = cells;
  if (head === undefined || !/^\d{4}年$/.test(head) || months.length !== 12) return null;
  return months.every((label, i) => label === `${i + 1}月`) ? Number(head.slice(0, 4)) : null;
}

/** 表が読み切れて、12か月とも "-" (未公表) のときだけ、その表の年を返す。 */
function emptyYearOf(html: string): number | null {
  const tables = [...html.matchAll(TABLE_RE)]
    .map((t) => [...t[1]!.matchAll(ROW_RE)].map((r) => cellsOf(r[1]!)).filter((cells) => cells.length > 0))
    .map((rows) => ({ year: rows[0] === undefined ? null : yearOfHeader(rows[0]), body: rows.slice(1) }))
    .filter((t) => t.year !== null);
  const table = tables[0];
  if (tables.length !== 1 || table === undefined || table.body.length === 0) return null;
  const nothingPublished = table.body.every((cells) => {
    // 見出し付きの行は13セル (先頭が「株数」等)、rowspan の2行目は12セル
    const months = cells.length === 13 ? cells.slice(1) : cells;
    return months.length === 12 && months.every((cell) => cell === "-");
  });
  return nothingPublished ? table.year : null;
}

/** 1月分が載るはずの2月末 (日本時間) を過ぎたか。 */
function afterFirstPublication(year: number, now: Date): boolean {
  const jst = new Date(now.getTime() + JST_OFFSET_MS);
  return jst.getUTCFullYear() * 12 + jst.getUTCMonth() > year * 12 + 1;
}

/**
 * 月次一覧にその年の分がまだ1件も載っていなければ、前年のページを返す。
 * 1件でも載っている・表を読み切れないときは null (呼び出し側が従来どおり解析する)。
 *
 * @throws 3月以降も1件も載っていない場合 (1月分は2月上旬に載るため、様式変更の疑い)
 * @throws 年を選ぶ欄から前年のページを1つに決められない場合
 */
export function jpxPreviousYearPageIfEmpty(html: string, now: Date, what: string): JpxPreviousYearPage | null {
  const emptyYear = emptyYearOf(html);
  if (emptyYear === null) return null;
  if (afterFirstPublication(emptyYear, now)) {
    throw new Error(
      `${what}: ${emptyYear}年の一覧に1件も載っていません (1月分は2月上旬に載るはず)。様式変更の可能性があります`
    );
  }
  const label = `${emptyYear - 1}年`;
  const paths = [...html.matchAll(YEAR_SELECT_RE)]
    .flatMap((s) => [...s[1]!.matchAll(OPTION_RE)])
    .filter((o) => o[2]!.trim() === label)
    .map((o) => o[1]!);
  const path = paths[0];
  if (paths.length !== 1 || path === undefined || !YEAR_PAGE_PATH_RE.test(path)) {
    throw new Error(
      `${what}: ${emptyYear}年の一覧は未掲載ですが、年を選ぶ欄から${label}のページを1つに決められません ` +
        `(${paths.length}件: ${paths.join(", ")})。様式変更の可能性があります`
    );
  }
  return { emptyYear, url: `${BASE}${path}` };
}
