/**
 * 優待内容の公開表示ガード。
 *
 * `yutai_benefits.description` は外部優待サイト由来の**掲載文そのもの**で、
 * 出典サイトの利用規約が転載・再掲を禁じている。公開面 (HTML / JSON API) に
 * 出してよいのは、そこから事実だけを抜き出した `short_summary` に限る。
 *
 * 型でも lint でも「どの列を公開面に流したか」は検出できない。しかも
 * 識別子名を列挙する形の検査 (`b.description` だけ見る等) は、引数名が変わる
 * だけで無言で効かなくなる。そこで**許可リスト方式**にする:
 * コメントを除いたコードに `description` が出てよいのは、自作のジャンル説明
 * (`yutai_genres.description`) と `<meta name="description">` だけ。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  clipSummary,
  groupBenefits,
  publicSummaries,
  publicSummary,
  renderBenefits,
  renderValueNote,
  type BenefitRow,
} from "../../app.js";
import { buildPublicBenefitFacts } from "../../data-scripts/public-facts.js";

const SERVICE_DIR = fileURLToPath(new URL("../..", import.meta.url));

/** コメント (ブロック / 行) を除いた実コード。文言の説明まで弾かないため。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** `description` が出てよい文脈（自作のジャンル説明とページ meta のみ）。 */
// 減算なので、部分一致で食い合う文脈を足すときは長い方を先に置くこと。
const ALLOWED = [
  /\bname="description"/g, // <meta name="description">
  /\bg\.description\b/g, // yutai_genres の自作説明 (app.ts)
];
// 以前あった 3 本は外した（いずれも削除した未マウント実装のための減算で、
// 由来が消えた今は根拠が無い）:
//   - /\bdescription: g\.description\b/ ... 由来は routes/genres.ts
//   - /\bdescription: string \| null;/  ... 由来は views/pages/home.tsx
//   - /\bgenre\.description\b/          ... 由来は views/*（app.ts は `g.description`
//                                          しか使わないので、残しても何も減算しない）
// 前 2 本は「`description:` という**キー名**への代入」を無条件で許す過剰な穴になる
// （例: `select({ description: yutaiBenefits.description })` の左辺を
// 1 個分だけ見逃す）。3 本目は無害だが、由来を失った減算を残すと
// 「app.ts に `genre.description` を書いてよい」と誤読され、次に views を
// 復活させたとき減算だけが先に効いてしまう。根拠を失った減算は残さない。

function unexplainedDescriptions(source: string): number {
  let code = stripComments(source);
  for (const pattern of ALLOWED) code = code.replace(pattern, "");
  return (code.match(/description/g) ?? []).length;
}

/**
 * 検査対象 = **本番に到達する公開面**のファイル。
 *
 * 以前はここで `src/routes` / `src/views` を再帰 walk し、「死にコードも再マウント
 * され得るので含める」という建前で未マウントの並行実装まで舐めていた。だがその
 * 並行実装は tsconfig の exclude で tsc からも外れていたため、本番に出ないコードを
 * このテストだけが見ている状態になり、結果として `ILIKE`（D1 は解釈できない）や
 * `shortSummary` の重複キー 5 件を誰も落とせないまま温存していた。並行実装を削除
 * したので、走査は「実際にマウントされている公開面」に定義し直す。
 *
 * walk をやめたのは、対象ディレクトリが消えても walk は静かに 0 件を返し、
 * 件数の下限 (`toBeGreaterThan`) だけが形骸化して気付けないため。**明示リスト +
 * 実在検証**にすれば、パスが変わった時点でこのテストが落ちる。
 * 公開面のファイルを増やしたらここに足すこと。
 */
const PUBLIC_SURFACE = ["app.ts"];

/** 並行実装が再び生えたらここで落とす（走査漏れとして見逃さないため）。 */
const MUST_NOT_EXIST = ["src/routes", "src/views"];

function collectSources(): string[] {
  return PUBLIC_SURFACE.map((rel) => join(SERVICE_DIR, rel));
}

describe("公開面に出典掲載文 (description) を出さない", () => {
  const sources = collectSources();

  it("検査対象を取り逃していない", () => {
    // 件数の下限ではなく「明示リストの全件が実在するファイルであること」を見る。
    expect(sources).toHaveLength(PUBLIC_SURFACE.length);
    for (const path of sources) {
      expect(existsSync(path), `${path} が無い（PUBLIC_SURFACE が古い）`).toBe(true);
      expect(statSync(path).isFile()).toBe(true);
    }
    expect(sources.some((p) => p.endsWith("app.ts"))).toBe(true);
  });

  it.each(MUST_NOT_EXIST)("%s に未マウントの公開面が再び生えていない", (sub) => {
    // ここが生き返ると「本番に出ないが公開面の形をしたコード」が再び溜まる。
    // 再マウントするなら PUBLIC_SURFACE に足して検査対象に入れるのが先。
    expect(
      existsSync(join(SERVICE_DIR, sub)),
      `${sub} を復活させるなら PUBLIC_SURFACE に追加して検査対象に入れること`,
    ).toBe(false);
  });

  it.each(sources.map((p) => [p.slice(SERVICE_DIR.length), p]))(
    "%s が description を公開面に流さない",
    (_label, path) => {
      const left = unexplainedDescriptions(readFileSync(path, "utf-8"));
      expect(left, "許可された文脈以外で description を参照しています").toBe(0);
    },
  );

  it("識別子名を変えただけでは抜けられない", () => {
    // ガードそのものの回帰テスト。以前は ["b","p",...] の列挙だったため
    // 引数名を変えるだけで素通りした。
    expect(unexplainedDescriptions("const t = x.description;")).toBe(1);
    expect(unexplainedDescriptions("const { description } = b;")).toBe(1);
    expect(unexplainedDescriptions('const t = (b as any)["description"];')).toBe(1);
    expect(unexplainedDescriptions("select({ description: yutaiBenefits.description })")).toBe(2);
    // `description:` というキー名への代入だけでは許可されない。
    // かつて ALLOWED にあった /\bdescription: g\.description\b/ と
    // /\bdescription: string \| null;/ はここを素通りさせていた。
    expect(unexplainedDescriptions("{ description: g.description }")).toBe(1);
    expect(unexplainedDescriptions("type G = { description: string | null; };")).toBe(1);
    // 3 本目に外した /\bgenre\.description\b/ も戻っていないこと。`g.description`
    // だけを許すのが意図で、別名 (genre 等) を足すと許可の範囲が静かに広がる。
    expect(unexplainedDescriptions("const t = genre.description;")).toBe(1);
    // 許可された文脈は通る
    expect(unexplainedDescriptions("<p>{h(g.description)}</p>")).toBe(0);
  });
});

describe("publicSummary / publicSummaries / clipSummary", () => {
  it("null と空白のみを空文字にする", () => {
    expect(publicSummary({ shortSummary: null })).toBe("");
    expect(publicSummary({ shortSummary: "   " })).toBe("");
    expect(publicSummary({ shortSummary: " 3,000円相当 " })).toBe("3,000円相当");
  });

  it("重複を畳み、空は列挙しない", () => {
    expect(
      publicSummaries([
        { shortSummary: "500円相当の優待券" },
        { shortSummary: "500円相当の優待券" },
        { shortSummary: null },
        { shortSummary: "" },
        { shortSummary: "カタログギフト 3,000円相当" },
      ]),
    ).toEqual(["500円相当の優待券", "カタログギフト 3,000円相当"]);
  });

  it("上限までは切らず、超えたら … を付ける", () => {
    expect(clipSummary("あ".repeat(80))).toBe("あ".repeat(80));
    expect(clipSummary("あ".repeat(81))).toBe("あ".repeat(80) + "…");
  });
});

const row = (over: Partial<BenefitRow>): BenefitRow => ({
  genre: { name: "食品・飲料", slug: "food" },
  minShares: 100,
  recordMonth: 3, recordDate: null,
  summary: "3,000円相当",
  estimatedValue: 3000,
  estimateValueSource: null,
  facts: buildPublicBenefitFacts({
    code: "7203", description: `${over.estimatedValue === undefined ? 3000 : over.estimatedValue}円分の架空ギフト券`,
    context: { minShares: [100], recordMonths: [3] }, fetchedAt: null, batchFetchedAt: null,
  }),
  ...over,
});

describe("groupBenefits", () => {
  it("単発9/2は同じ要約の定常行と混ぜず、9月の月表示を作らない", () => {
    const [g] = groupBenefits([row({ recordMonth: 6 }), row({ recordMonth: 9, recordDate: "2026-09-02" })]);
    expect(g.allMonths).toEqual([6]);
    expect(g.tiers[0].products).toHaveLength(2);
    expect(g.tiers[0].products.find(p => p.recordDate !== null)).toMatchObject({ recordDate: "2026-09-02", months: [] });
  });

  it("随時は同じ要約の定期優待と別条件を保ち、単発日との混在を止める", () => {
    const [g] = groupBenefits([row({ recordMonth: 0 }), row({ recordMonth: 3 })]);
    expect(g.allMonths).toEqual([0, 3]); // 表示時だけ0を「随時」とする。
    expect(g.tiers[0].products.map(p => p.months)).toEqual([[0], [3]]);
    expect(() => groupBenefits([row({ recordMonth: 0, recordDate: "2026-09-02" })])).toThrow(/混在/);
  });

  it("同一株数・同一要約は 1 商品にまとめ、月を束ねる", () => {
    const [g] = groupBenefits([row({ recordMonth: 3 }), row({ recordMonth: 9 })]);
    expect(g.tiers).toHaveLength(1);
    expect(g.tiers[0].products).toHaveLength(1);
    expect(g.tiers[0].products[0].summary).toBe("3,000円相当");
    expect(g.tiers[0].products[0].months).toEqual([3, 9]);
    expect(g.allMonths).toEqual([3, 9]);
  });

  it("条件DTOの金額が違う行は同一商品と推測して畳まない", () => {
    const [g] = groupBenefits([
      row({ estimatedValue: 3000, estimateValueSource: "company" }),
      row({ recordMonth: 9, recordDate: null, estimatedValue: 5000, estimateValueSource: "company" }),
    ]);
    expect(g.tiers[0].products).toHaveLength(2);
    expect(g.tiers[0].products.map(p => p.estimatedValue)).toEqual([3000, 5000]);
    expect(g.tiers[0].products[0].estimateValueSource).toBe("company");
  });

  it("由来なしの値は公開に出さず、要約・月は残す", () => {
    const [g] = groupBenefits([
      row({ estimatedValue: 3000 }),
      row({ recordMonth: 9, recordDate: null, estimatedValue: 5000 }),
    ]);
    const p = g.tiers[0].products[0];
    expect(p.estimatedValue).toBeNull();
    expect(p.estimateValueSource).toBeNull();
    expect(p.summary).toBe("3,000円相当");
    expect(g.tiers[0].products.flatMap(product => product.months)).toEqual([3, 9]);
  });

  it("株数段階が違えば別 tier にし、株数昇順で返す", () => {
    const [g] = groupBenefits([
      row({ minShares: 1000, summary: "10,000円相当" }),
      row({ minShares: 100 }),
    ]);
    expect(g.tiers.map((t) => t.minShares)).toEqual([100, 1000]);
  });

  it("要約が空の行どうしは同一商品に畳まない", () => {
    const [g] = groupBenefits([
      row({ summary: "", estimatedValue: null }),
      row({ summary: "", estimatedValue: null, recordMonth: 9 }),
    ]);
    expect(g.tiers[0].products).toHaveLength(2);
  });

  it("ジャンル未設定は「その他」に寄せる", () => {
    const [g] = groupBenefits([row({ genre: null })]);
    expect(g.genreName).toBe("その他");
    expect(g.genreSlug).toBeNull();
  });
});

describe("renderValueNote", () => {
  it("正の推定額は「推定 N円」と出す", () => {
    const html = renderValueNote(3000, undefined);
    expect(html).toContain("推定 3,000円");
    expect(html).not.toContain("tip");
  });

  it("人によって額が違う優待は、どの額を出しているかを横に添える", () => {
    expect(renderValueNote(1000, [{ kind: "shortest_holding", months: 0 }])).toContain("持ち始めの額");
    expect(renderValueNote(1000, [{ kind: "shortest_holding", months: 6 }])).toContain("半年以上保有の額");
    expect(renderValueNote(1000, [{ kind: "shortest_holding", months: 12 }])).toContain("1年以上保有の額");
    expect(renderValueNote(1000, [{ kind: "shortest_holding", months: 3 }])).toContain("3か月以上保有の額");
    expect(renderValueNote(1000, [{ kind: "lowest_choice" }])).toContain("選ぶ物で変わる");
    expect(renderValueNote(3000, [{ kind: "approximate" }])).toContain("推定 約3,000円");
    const both = renderValueNote(1000, [{ kind: "shortest_holding", months: 0 }, { kind: "lowest_choice" }, { kind: "approximate" }]);
    expect(both).toContain("推定 約1,000円");
    expect(both).toContain("持ち始めの額");
    expect(both).toContain("選ぶ物で変わる");
  });

  it("null は推定不能の正直表示", () => {
    const html = renderValueNote(null, undefined);
    expect(html).toContain("product-value-unknown");
    expect(html).toContain("金額換算が難しい優待");
  });

  it("0 も推定不能にする (「推定 0円」は価値ゼロの断定になるため)", () => {
    // 0 は仕様上あり得ない値 (旧 LLM 経路の残存)。値は修復計画で null 化する
    const html = renderValueNote(0, undefined);
    expect(html).toContain("product-value-unknown");
    expect(html).toContain("金額換算が難しい優待");
    expect(html).not.toContain("推定 0円");
  });
});

describe("renderBenefits", () => {
  const TODAY = "2026-12-26";
  const recurring = row({ summary: "毎年もらえる食品" });
  const ended = row({ summary: "過ぎた日の記念品", recordMonth: 9, recordDate: "2026-09-30" });

  it("基準日が過ぎた優待は、これからの優待と並べずに下へ畳む", () => {
    const [now, past] = renderBenefits([recurring, ended], null, TODAY).split('<details class="benefit-ended">');
    expect(now).toContain("毎年もらえる食品");
    expect(now).not.toContain("過ぎた日の記念品");
    expect(past).toContain("過ぎた日の記念品");
    expect(past).toContain("2026-09-30");
    expect(past).toContain("いま株を買っても受け取れません");
  });

  it("基準日の当日と、これからの単発の優待は畳まない", () => {
    const html = renderBenefits([recurring, row({ summary: "今日が基準日の記念品", recordMonth: 12, recordDate: TODAY })], null, TODAY);
    expect(html).toContain("今日が基準日の記念品");
    expect(html).not.toContain("benefit-ended");
  });

  it("終わった優待しか無いときは、これからの優待が無いと書く", () => {
    const [now, past] = renderBenefits([ended], null, TODAY).split('<details class="benefit-ended">');
    expect(now).toContain("これから受け取れる優待の登録はありません");
    expect(past).toContain("過ぎた日の記念品");
  });
});
