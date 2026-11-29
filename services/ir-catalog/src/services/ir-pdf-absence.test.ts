import { describe, expect, it } from "vitest";
import { jstDateString, recordIrPdfAbsences } from "./ir-pdf-absence.js";
import type { Database } from "../db/client.js";

function fakeDb() {
  const calls: string[] = [];
  const db = {
    run: async (query: unknown) => {
      calls.push(JSON.stringify(query));
      return {};
    },
  } as unknown as Database;
  return { db, calls };
}

describe("jstDateString", () => {
  it("UTC の深夜を JST の翌日に寄せる", () => {
    // 2026-11-28T21:52Z = 2026-11-29 06:52 JST
    expect(jstDateString(Date.parse("2026-11-28T21:52:00Z"))).toBe("2026-11-29");
    expect(jstDateString(Date.parse("2026-11-28T14:59:00Z"))).toBe("2026-11-28");
  });
});

describe("recordIrPdfAbsences", () => {
  it("不在を重複なく記録し、保管できた分は一括で解消対象にする", async () => {
    const { db, calls } = fakeDb();
    const result = await recordIrPdfAbsences(
      db,
      ["1295712", "1289486", "1289486"],
      ["1290004"],
      Date.parse("2026-11-28T21:52:00Z")
    );
    expect(result).toEqual({ recorded: 2, resolveTargets: 1 });
    expect(calls).toHaveLength(3);
    expect(calls.join(" ")).toContain("ir_pdf_source_absence");
    expect(calls.join(" ")).toContain("1289486");
    expect(calls.join(" ")).toContain("1295712");
    expect(calls[2]).toContain("1290004");
  });

  it("対象が無ければ何も送らない", async () => {
    const { db, calls } = fakeDb();
    const result = await recordIrPdfAbsences(db, [], [], Date.now());
    expect(result).toEqual({ recorded: 0, resolveTargets: 0 });
    expect(calls).toHaveLength(0);
  });
});
