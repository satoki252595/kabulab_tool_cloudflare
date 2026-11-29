import { describe, expect, it } from "vitest";
import { parseBuybackArchiveArgs } from "./tdnet-buyback-archive.js";

const NOW = Date.parse("2026-11-29T03:00:00Z"); // 2026-11-29 12:00 JST

describe("parseBuybackArchiveArgs", () => {
  it("引数なしは直近40日の窓", () => {
    const o = parseBuybackArchiveArgs([], NOW);
    expect(o.from.getTime()).toBe(NOW - 40 * 86_400_000);
    expect(o.toExclusive.getTime()).toBe(NOW + 60_000);
    expect(o.dryRun).toBe(false);
    expect(o.limit).toBeUndefined();
  });

  it("--from/--to は JST の暦日 [from 00:00, to 翌00:00)", () => {
    const o = parseBuybackArchiveArgs(["--from=2026-11-01", "--to=2026-11-10"], NOW);
    expect(o.from.toISOString()).toBe("2026-10-31T15:00:00.000Z");
    expect(o.toExclusive.toISOString()).toBe("2026-11-10T15:00:00.000Z");
  });

  it("--days と --limit と --deadline-minutes", () => {
    const o = parseBuybackArchiveArgs(
      ["--days=45", "--limit=20", "--deadline-minutes=50"],
      NOW
    );
    expect(o.from.getTime()).toBe(NOW - 45 * 86_400_000);
    expect(o.limit).toBe(20);
    expect(o.deadlineMs).toBe(NOW + 50 * 60_000);
  });

  it("pnpm の区切り -- は読み飛ばす", () => {
    const o = parseBuybackArchiveArgs(["--", "--dry-run"], NOW);
    expect(o.dryRun).toBe(true);
  });

  it("不正な組合せは止める", () => {
    expect(() => parseBuybackArchiveArgs(["--from=2026-11-01"], NOW)).toThrow();
    expect(() =>
      parseBuybackArchiveArgs(["--days=40", "--from=2026-11-01", "--to=2026-11-02"], NOW)
    ).toThrow();
    expect(() =>
      parseBuybackArchiveArgs(["--from=2026-11-10", "--to=2026-11-01"], NOW)
    ).toThrow();
    expect(() => parseBuybackArchiveArgs(["--from=2026-02-30", "--to=2026-03-01"], NOW)).toThrow();
    expect(() => parseBuybackArchiveArgs(["--limit=0"], NOW)).toThrow();
    expect(() => parseBuybackArchiveArgs(["--unknown=1"], NOW)).toThrow();
    expect(() => parseBuybackArchiveArgs(["--days=40", "--days=41"], NOW)).toThrow();
  });
});
