import { describe, expect, it } from "vitest";
import { parseIrPdfBackfillArgs, resolveBackfillExit } from "./ir-pdf-backfill.js";

const now = Date.parse("2026-12-24T15:10:00.000Z"); // 2026-12-25 00:10 JST

describe("適時開示 PDF 補完 CLI の引数", () => {
  it("省略時は毎日取り込んでいる期間の始まりから前日 (JST) まで、上限270分で全件を対象にする", () => {
    expect(parseIrPdfBackfillArgs([], now)).toEqual({ from: new Date("2026-04-01T00:00:00+09:00"), toExclusive: new Date("2026-12-25T00:00:00+09:00"),
      shard: { part: 0, of: 1 }, deadlineMs: now + 270 * 60_000 });
  });
  it("終了日はその日を含め、分担は0始まりへ直す", () => {
    expect(parseIrPdfBackfillArgs(["--shard=2/3", "--since=2026-06-01", "--until=2026-06-30", "--limit=20", "--budget-min=5"], now)).toEqual({
      from: new Date("2026-06-01T00:00:00+09:00"), toExclusive: new Date("2026-07-01T00:00:00+09:00"), shard: { part: 1, of: 3 }, limit: 20, deadlineMs: now + 5 * 60_000 });
  });
  it("再点検の基準は分までのJST日時で受け取る", () => {
    expect(parseIrPdfBackfillArgs(["--recheck-before=2026-12-24T22:05"], now).recheckBefore).toEqual(new Date("2026-12-24T22:05:00+09:00"));
  });
  it.each([["--since=2026-02-30"], ["--since=2026-6-1"], ["--since=2026-07-01", "--until=2026-06-30"], ["--shard=3/2"], ["--shard=0/3"], ["--limit=0"],
    ["--budget-min=331"], ["--budget-min=1.5"], ["--force=1"], ["--recheck-before=2026-12-25T00:11"], ["--recheck-before=2026-12-24"], ["--recheck-before=2026-02-30T00:00"], ["--limit=1", "--limit=2"], ["2026-06-01"]])("受け付けない指定は実行前に止める (%s)", (...args) => {
    expect(() => parseIrPdfBackfillArgs(args, now)).toThrow();
  });
});

describe("適時開示 PDF 補完の終了コード", () => {
  it("失敗0件は成功", () => {
    expect(resolveBackfillExit(0, 1623)).toEqual({ exitCode: 0, tolerated: 0 });
    expect(resolveBackfillExit(0, 0)).toEqual({ exitCode: 0, tolerated: 0 });
  });

  it("処理数の1%以下は成功扱いで件数を返す (2026-12-25 の分担2は 1623 件中 1 件)", () => {
    expect(resolveBackfillExit(1, 1623)).toEqual({ exitCode: 0, tolerated: 1 });
    expect(resolveBackfillExit(16, 1623)).toEqual({ exitCode: 0, tolerated: 16 });
  });

  it("1%を超えたら失敗", () => {
    expect(resolveBackfillExit(17, 1623)).toEqual({ exitCode: 1, tolerated: 0 });
    expect(resolveBackfillExit(1, 50)).toEqual({ exitCode: 1, tolerated: 0 });
  });

  it("処理0件で失敗ありは許容しない・件数が不正なら止める", () => {
    expect(resolveBackfillExit(1, 0)).toEqual({ exitCode: 1, tolerated: 0 });
    expect(() => resolveBackfillExit(-1, 10)).toThrow();
    expect(() => resolveBackfillExit(1, 1.5)).toThrow();
  });
});
