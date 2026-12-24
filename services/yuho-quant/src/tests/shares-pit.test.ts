import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseSharesPit, submitDateTimeToEpoch } from "../services/edinet/shares-pit.js";
import { unzip } from "../services/edinet/zip.js";

const load = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const sha = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
const slim = (facts: Array<{ metric: string; basisKind: string; shareScope: string; shares: number; occurrences: number }>) =>
  facts.map((f) => [f.metric, f.basisKind, f.shareScope, f.shares, f.occurrences] as const)
    .sort((a, b) => a.join("|").localeCompare(b.join("|")));

describe("時点発行済株式数の抽出 (実原本)", () => {
  it("有報 9252: 期末/提出日の発行済と期末の自己株式を原文実数で返す", () => {
    const zip = load("issued-shares-9252-S100X7D0.zip");
    const r = parseSharesPit(zip, {
      docId: "S100X7D0", code: "9252", edinetCode: "E37098",
      docTypeCode: "120", submitDateTime: "2025-11-28 10:39",
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.periodEnd).toBe("2025-08-31");
    expect(r.filingDate).toBe("2025-11-28");
    expect(r.zipSha256).toBe(sha(zip));
    expect(slim(r.facts)).toEqual([
      ["issued", "filing-date", "all-classes", 2774926, 1],
      ["issued", "filing-date", "ordinary", 2774926, 1],
      ["issued", "period-end", "all-classes", 2762891, 1],
      ["issued", "period-end", "ordinary", 2762891, 1],
      ["treasury", "period-end", "all-classes", 69000, 1],
    ]);
    expect(r.facts.every((f) => f.basisDate === (f.basisKind === "period-end" ? "2025-08-31" : "2025-11-28"))).toBe(true);
  });

  it("半期報告書 8316: 中間期末が基準期間末になり、同値重複は occurrences で畳む", () => {
    const prov = JSON.parse(load("shares-pit-halfyear-8316-S100ZK83.provenance.json").toString("utf8"));
    const zip = load("shares-pit-halfyear-8316-S100ZK83.zip");
    expect(sha(zip)).toBe(prov.zipSha256);
    const r = parseSharesPit(zip, {
      docId: "S100ZK83", code: "8316", edinetCode: "E03614",
      docTypeCode: "160", submitDateTime: "2026-11-27 15:37",
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.periodEnd).toBe("2026-09-30"); // 一覧 periodEnd (2027-03-31) ではない
    expect(r.fiscalYearEnd).toBe("2027-03-31");
    expect(slim(r.facts)).toEqual([
      ["issued", "filing-date", "ordinary", 7602249786, 2],
      ["issued", "period-end", "all-classes", 3801124893, 1],
      ["issued", "period-end", "ordinary", 3801124893, 1],
      ["treasury", "period-end", "all-classes", 10121400, 1],
    ]);
  });

  it("訂正四半期報告書 9941: FilingDateInstant は原本提出日のままで、開示日時は一覧が正", () => {
    const zip = load("shares-pit-quarterly-9941-S100ZEIA.zip");
    const r = parseSharesPit(zip, {
      docId: "S100ZEIA", code: "9941", edinetCode: "E02762",
      docTypeCode: "150", submitDateTime: "2026-11-11 13:07",
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.periodEnd).toBe("2023-12-31");
    expect(r.filingDate).toBe("2024-02-14");
    expect(slim(r.facts)).toEqual([
      ["issued", "filing-date", "all-classes", 1934019, 1],
      ["issued", "filing-date", "ordinary", 1934019, 1],
      ["issued", "period-end", "all-classes", 1934019, 1],
      ["issued", "period-end", "ordinary", 1934019, 1],
      ["treasury", "period-end", "all-classes", 700, 1],
    ]);
    // 提出日現在の基準日は原本の FilingDateInstant (2024-02-14) で、訂正提出日ではない
    expect(r.facts.filter((f) => f.basisKind === "filing-date").every((f) => f.basisDate === "2024-02-14")).toBe(true);
  });

  it("複数種類 2593: 優先株を other-class として分け、総数=合計を満たす", () => {
    const zip = load("shares-pit-annual-multiclass-2593-S100YRK7.zip");
    const r = parseSharesPit(zip, {
      docId: "S100YRK7", code: "2593", edinetCode: "E00414",
      docTypeCode: "120", submitDateTime: "2026-07-21 16:20",
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    const pe = r.facts.filter((f) => f.basisKind === "period-end");
    expect(slim(pe)).toEqual([
      ["issued", "period-end", "all-classes", 117459342, 1],
      ["issued", "period-end", "ordinary", 85212380, 1],
      ["issued", "period-end", "other-class", 32246962, 1],
      ["treasury", "period-end", "all-classes", 889800, 1],
    ]);
    const pref = pe.find((f) => f.shareScope === "other-class");
    expect(pref?.classKey).toContain("ClassOnePreferredShareMember");
    expect(pe.find((f) => f.shareScope === "ordinary")?.classKey).toContain("OrdinaryShareMember");
    expect(pe.find((f) => f.shareScope === "all-classes" && f.metric === "issued")?.classKey).toBe("");
  });

  it("自己株式なし 2927: 【自己株式等】nil + 議決権表0で自己株式0 (ordinary) を資格化する", () => {
    const zip = load("shares-pit-annual-notreasury-2927-S100ZDE3.zip");
    const r = parseSharesPit(zip, {
      docId: "S100ZDE3", code: "2927", edinetCode: "E01064",
      docTypeCode: "120", submitDateTime: "2026-11-20 16:01",
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(slim(r.facts)).toEqual([
      ["issued", "filing-date", "all-classes", 14559699, 1],
      ["issued", "filing-date", "ordinary", 14559699, 1],
      ["issued", "period-end", "all-classes", 14559699, 1],
      ["issued", "period-end", "ordinary", 14559699, 1],
      ["treasury", "period-end", "ordinary", 0, 1],
    ]);
    const t = r.facts.find((f) => f.metric === "treasury");
    expect(t?.element).toBe("NumberOfSharesIssuedSharesVotingRights");
    expect(t?.classKey).toContain("OrdinarySharesTreasuryShares");
  });

  it("議決権区分の合計一致で自己株式0を資格化する (2999)", () => {
    const zip = load("shares-pit-annual-exhaustion-2999-S100ZJJU.zip");
    const r = parseSharesPit(zip, {
      docId: "S100ZJJU", code: "2999", edinetCode: "E35234",
      docTypeCode: "120", submitDateTime: "2026-11-24 14:55",
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    const t = r.facts.find((f) => f.metric === "treasury");
    expect(t).toMatchObject({ shares: 0, shareScope: "ordinary", classKey: "voting-table-exhaustion" });
  });

  it("次元なし合計 nil は holder 内訳合計と議決権区分で補う (2934)", () => {
    const zip = load("shares-pit-annual-rowssum-2934-S100YYK8.zip");
    const r = parseSharesPit(zip, {
      docId: "S100YYK8", code: "2934", edinetCode: "E33800",
      docTypeCode: "120", submitDateTime: "2026-08-25 12:57",
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    const treasuries = r.facts.filter((f) => f.metric === "treasury")
      .map((f) => [f.shareScope, f.classKey, f.shares]).sort();
    expect(treasuries).toEqual([
      ["all-classes", "holder-rows-sum", 100],
      ["ordinary", "jpcrp_cor:OrdinarySharesTreasurySharesSharesWithFullVotingRightsTreasurySharesEtcMember", 100],
    ]);
  });

  it("自己株式の基準日が期末と異なる文書は record-date として分ける (4465)", () => {
    const zip = load("shares-pit-annual-recorddate-4465-S100YYMP.zip");
    const r = parseSharesPit(zip, {
      docId: "S100YYMP", code: "4465", edinetCode: "E00890",
      docTypeCode: "120", submitDateTime: "2026-08-26 09:01",
    });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    const t = r.facts.filter((f) => f.metric === "treasury");
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ basisKind: "record-date", basisDate: "2026-06-30", shares: 14600, shareScope: "all-classes" });
  });

  it("identity が食い違えば held にし、値を返さない", () => {
    const zip = load("shares-pit-halfyear-8316-S100ZK83.zip");
    const base = {
      docId: "S100ZK83", code: "8316", edinetCode: "E03614",
      docTypeCode: "160", submitDateTime: "2026-11-27 15:37",
    } as const;
    expect(parseSharesPit(zip, { ...base, code: "7203" }).status).toBe("held");
    expect(parseSharesPit(zip, { ...base, docTypeCode: "120" }).status).toBe("held");
    expect(parseSharesPit(zip, { ...base, submitDateTime: "2026-12-05 15:37" }).status).toBe("held");
    expect(parseSharesPit(zip.subarray(0, zip.length - 22), base).status).toBe("held");
  });

  describe("表紙の提出日と EDINET の提出日時のずれ (9252)", () => {
    const zip = load("issued-shares-9252-S100X7D0.zip"); // 表紙 2025-11-28、版数 01 (原報)
    const parse = (submitDateTime: string, docTypeCode = "120") =>
      parseSharesPit(zip, { docId: "S100X7D0", code: "9252", edinetCode: "E37098", docTypeCode, submitDateTime });
    const basisKinds = (r: ReturnType<typeof parse>) => (r.status === "ok" ? [...new Set(r.facts.map((f) => f.basisKind))].sort() : r.status);

    it("予定日より数日遅れて提出された書類は、同じ書類として読む", () => {
      expect(basisKinds(parse("2025-12-05 10:39"))).toEqual(["filing-date", "period-end"]); // 7日
      expect(parse("2025-12-06 10:39").status).toBe("held"); // 8日
    });

    it("予定日より早く提出された書類では、提出より後の日付の株数を保存しない", () => {
      const r = parse("2025-11-27 15:00");
      expect(basisKinds(r)).toEqual(["period-end"]);
      expect(r.status === "ok" && slim(r.facts)).toEqual([
        ["issued", "period-end", "all-classes", 2762891, 1],
        ["issued", "period-end", "ordinary", 2762891, 1],
        ["treasury", "period-end", "all-classes", 69000, 1],
      ]);
    });

    it("原報の版数の書類を訂正報告書として渡されたら、日付のずれを認めない", () => {
      expect(parse("2025-12-01 10:39", "130").status).toBe("held");
    });
  });

  it("第四号様式の有報と、第2四半期の様式名のままの半期報告書を読む", () => {
    const renamed = (name: string, from: string, to: string) => new Map(
      [...unzip(load(name))].map(([path, bytes]) => [path.replace(from, to), bytes] as const));
    const annual = { docId: "S100X7D0", code: "9252", edinetCode: "E37098", submitDateTime: "2025-11-28 10:39" };
    const zip = load("issued-shares-9252-S100X7D0.zip");
    const form4 = renamed("issued-shares-9252-S100X7D0.zip", "jpcrp030000-asr", "jpcrp040000-asr");
    const facts = (r: ReturnType<typeof parseSharesPit>) => (r.status === "ok" ? r.facts : r);
    expect(facts(parseSharesPit(zip, { ...annual, docTypeCode: "120" }, form4))).toEqual(facts(parseSharesPit(zip, { ...annual, docTypeCode: "120" })));
    expect(parseSharesPit(zip, { ...annual, docTypeCode: "160" }, form4).status).toBe("held");

    const half = { docId: "S100ZK83", code: "8316", edinetCode: "E03614", submitDateTime: "2026-11-27 15:37" };
    const halfZip = load("shares-pit-halfyear-8316-S100ZK83.zip");
    const q2 = renamed("shares-pit-halfyear-8316-S100ZK83.zip", "jpcrp040300-ssr", "jpcrp040300-q2r");
    expect(facts(parseSharesPit(halfZip, { ...half, docTypeCode: "160" }, q2))).toEqual(facts(parseSharesPit(halfZip, { ...half, docTypeCode: "160" })));
    expect(parseSharesPit(halfZip, { ...half, docTypeCode: "120" }, q2).status).toBe("held");
  });

  it("submitDateTime (JST) を真の UTC epoch へ変換する", () => {
    expect(submitDateTimeToEpoch("2026-11-27 15:37")).toBe(1795761420);
    expect(() => submitDateTimeToEpoch("2026-11-27T15:37")).toThrow();
    expect(() => submitDateTimeToEpoch("2026-02-30 10:00")).toThrow();
  });
});
