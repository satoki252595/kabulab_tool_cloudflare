import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { layout, tip } from "../../services/financial-math/src/views/layout.js";
import { TERM_TIP_STYLES, termTip } from "./term-tip.js";

/** ビルドの無い VWAP の画面だけは、同じ CSS を手で写している。 */
const VWAP_CSS = readFileSync(new URL("../../public/vwap-analysis/style.css", import.meta.url), "utf8");

/** 空白の違いを無視して比べる。 */
const squeeze = (css: string) => css.replace(/\s+/g, "");

describe("用語バルーンの生成", () => {
  it("語そのものがトリガになり、読み上げにも説明が届く", () => {
    const html = termTip("PER", "株価が利益の何倍か");
    expect(html).toContain('class="tip" tabindex="0" role="note" aria-label="PER: 株価が利益の何倍か"');
    expect(html).toContain('<span class="tip-text" role="tooltip">株価が利益の何倍か</span>');
  });

  it("HTML を崩す文字をエスケープする", () => {
    const html = termTip('A<b>"', "x & <script>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("x &amp; &lt;script&gt;");
    expect(html).toContain('aria-label="A&lt;b&gt;&quot;: ');
  });

  it("説明が無ければ、下線の無い語だけを返す", () => {
    expect(termTip("A&B", "")).toBe("A&amp;B");
  });

  it("右端の列は右寄せを選べる", () => {
    expect(termTip("ROE", "説明", "right")).toContain('class="tip tip-r"');
  });
});

describe("用語バルーンの CSS", () => {
  for (const [name, css] of [
    ["共通の部品", TERM_TIP_STYLES],
    ["VWAP の画面", VWAP_CSS],
  ] as const) {
    const s = squeeze(css);

    it(`${name}: 閉じている間は場所を取らない (ページを画面より横に広げない)`, () => {
      expect(s).toMatch(/\.tip-text\{display:none;position:absolute;/);
      expect(s).toMatch(/\.tip:active\.tip-text\{display:block;?\}/);
      expect(s).not.toMatch(/\.tip-text\{[^}]*visibility:hidden/);
    });

    it(`${name}: スマホでは画面の左右16pxの内側に収める`, () => {
      const at = s.indexOf("@supports(anchor-scope:--a)and(justify-self:anchor-center){@media(max-width:600px)");
      expect(at).toBeGreaterThan(0);
      const phone = s.slice(at);
      for (const rule of [
        "anchor-scope:--term-tip",
        "position:fixed",
        "position-anchor:--term-tip",
        "left:16px;right:16px",
        "justify-self:anchor-center",
        "position-try-fallbacks:flip-block",
        "top:anchor(bottom)",
      ]) {
        expect(phone).toContain(rule);
      }
    });
  }

  it("004 金融数学も共通の部品を使う (独自の CSS を持たない)", () => {
    expect(tip("PER", "説明")).toBe(termTip("PER", "説明"));
    const page = layout("題名", "<p>本文</p>");
    expect(page).toContain(TERM_TIP_STYLES);
    expect(page.split(".tip .tip-text{").length - 1).toBe(TERM_TIP_STYLES.split(".tip .tip-text{").length - 1);
  });
});
