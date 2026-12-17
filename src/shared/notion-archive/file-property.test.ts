import { describe, expect, it } from "vitest";
import { normalizeFilePropForCompare } from "./file-property.js";

function filesProp(url: string, extra: Record<string, unknown> = {}) {
  return {
    type: "files",
    files: [{ type: "file", name: "S100ZN92_xbrl.zip", file: { url, expiry_time: "2026-12-17T00:00:00.000Z", ...extra } }],
  };
}

describe("normalizeFilePropForCompare", () => {
  it("Notion 署名プロキシの x-notion-signing-id rotation は同一と判定する", () => {
    const base = "https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/file-id/S100ZN92_xbrl.zip";
    const a = normalizeFilePropForCompare(
      filesProp(`${base}?x-amz-checksum-mode=ENABLED&x-id=GetObject&x-notion-signing-id=aaaa1111&x-notion-source=api`)
    );
    const b = normalizeFilePropForCompare(
      filesProp(`${base}?x-amz-checksum-mode=ENABLED&x-id=GetObject&x-notion-signing-id=bbbb2222&x-notion-source=api`)
    );
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.norm).toEqual(b.norm);
  });

  it("AWS SigV4 query の rotation は同一と判定する", () => {
    const base = "https://s3.example.com/ws/file-id/a.zip";
    const a = normalizeFilePropForCompare(filesProp(`${base}?X-Amz-Date=20261217T000000Z&X-Amz-Signature=sig1`));
    const b = normalizeFilePropForCompare(filesProp(`${base}?X-Amz-Date=20261217T010000Z&X-Amz-Signature=sig2`));
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.norm).toEqual(b.norm);
  });

  it("非署名 query (versionId) の差は同一と判定しない", () => {
    const base = "https://s3.example.com/ws/file-id/a.zip";
    const a = normalizeFilePropForCompare(filesProp(`${base}?versionId=v1&x-notion-signing-id=s1`));
    const b = normalizeFilePropForCompare(filesProp(`${base}?versionId=v2&x-notion-signing-id=s2`));
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.norm).not.toEqual(b.norm);
  });

  it("x-notion-source の差は同一と判定しない (署名 id 以外は厳密)", () => {
    const base = "https://s3.example.com/ws/file-id/a.zip";
    const a = normalizeFilePropForCompare(filesProp(`${base}?x-notion-signing-id=s1&x-notion-source=api`));
    const b = normalizeFilePropForCompare(filesProp(`${base}?x-notion-signing-id=s2&x-notion-source=other`));
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.norm).not.toEqual(b.norm);
  });

  it("パスが異なるファイルは同一と判定しない", () => {
    const a = normalizeFilePropForCompare(filesProp("https://s3.example.com/ws/id-1/a.zip?x-notion-signing-id=s1"));
    const b = normalizeFilePropForCompare(filesProp("https://s3.example.com/ws/id-2/a.zip?x-notion-signing-id=s2"));
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.norm).not.toEqual(b.norm);
  });

  it("expiry_time は除去する", () => {
    const a = normalizeFilePropForCompare(filesProp("https://s3.example.com/ws/id/a.zip"));
    expect(a.ok).toBe(true);
    if (a.ok) expect(JSON.stringify(a.norm)).not.toContain("expiry_time");
  });

  it("未知形状は fail closed (ok:false)", () => {
    expect(normalizeFilePropForCompare({ type: "rich_text", rich_text: [] }).ok).toBe(false);
    expect(normalizeFilePropForCompare({ type: "files", files: [{ type: "file", file: {} }] }).ok).toBe(false);
    expect(normalizeFilePropForCompare(null).ok).toBe(false);
  });
});
