/**
 * JPX の統計一覧にある「年を選ぶ欄」(`select.backnumber`) から、その年のページの URL を引く。
 *
 * 最新のページには直近の数件か今年の分しか載らず、古い分は年ごとのページへ移る。
 * ページ名の付け方 (`00-archives-00.html`、`02-00-archives-01.html` など) は一覧ごとに違い、
 * 年が替わると番号もずれるので、URL は組み立てずに欄から読む。
 */

const BASE = "https://www.jpx.co.jp";
const YEAR_SELECT_RE = /<select\b[^>]*\bclass="[^"]*\bbacknumber\b[^"]*"[^>]*>([\s\S]*?)<\/select>/g;
const OPTION_RE = /<option\b[^>]*\bvalue="([^"]*)"[^>]*>([\s\S]*?)<\/option>/g;

/**
 * 年を選ぶ欄に載っている、その年のページの絶対 URL。欄に無ければ undefined。
 *
 * @param dir 一覧の置き場所 (例 `/markets/statistics-derivatives/sector/`)。この直下のページだけを認める
 * @throws 同じ年が複数ある、または一覧の置き場所の外を指している場合 (様式変更の疑い)
 */
export function jpxYearPageUrl(html: string, year: number, dir: string): string | undefined {
  const paths = [...html.matchAll(YEAR_SELECT_RE)]
    .flatMap((select) => [...select[1]!.matchAll(OPTION_RE)])
    .filter((option) => option[2]!.trim() === `${year}年`)
    .map((option) => option[1]!);
  const [path, ...others] = paths;
  if (path === undefined) return undefined;
  const page = path.startsWith(dir) ? path.slice(dir.length) : "";
  if (others.length > 0 || !/^[\w-]+\.html$/.test(page)) {
    throw new Error(
      `JPX: 年を選ぶ欄から${year}年のページを1つに決められません (${paths.join(", ")})。様式変更の可能性があります`
    );
  }
  return `${BASE}${path}`;
}
