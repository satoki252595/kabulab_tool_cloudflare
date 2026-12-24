import { createReportedSourceTestDb } from "./reported-source-test-db.js";
const sourceDb = createReportedSourceTestDb().db;
/** Real source snapshots; the restartable healthy checkpoint is an explicitly declared test mutation. */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLDINGS_DESCRIPTION, resumePendingShareholdings, publishVerifiedShareholdings, rebindPriceSourceToArchived, rebindUnknownSourceToArchived, restampReboundSourceRows } from "./shareholdings.js";
import { notionRequest } from "./client.js";
import { queryUniqueRow, recordPrimaryData } from "./archive.js";
import { listPageFiles } from "./page-file.js";

vi.mock("./client.js", async original => ({ ...await original<typeof import("./client.js")>(), notionRequest: vi.fn() }));
vi.mock("./archive.js", () => ({ recordPrimaryData: vi.fn(), queryUniqueRow: vi.fn(), findUniqueBackupChildByTitle: vi.fn(async () => "364d74ff84cd81a1838bd973ac329270") }));
vi.mock("./page-file.js", () => ({ listPageFiles: vi.fn() }));
vi.mock("./env.js", async original => ({ ...await original<typeof import("./env.js")>(), notionEnv: {
  NOTION_STOCK_HOLDINGS_DB_ID: () => "5ad4d311b06f42b4b78ab3801cd509e2", NOTION_ARCHIVE_PAGE_ID: () => "205d74ff84cd809e92b4dd1adc5cf186",
} }));
const base = new URL("../../../services/yuho-quant/src/tests/fixtures/holdings-unknown-source/", import.meta.url);
const bytes = (name: string) => readFileSync(new URL(name, base));
const read = (name: string) => JSON.parse(bytes(name).toString());
const schema = JSON.parse(readFileSync(new URL("../../../services/yuho-quant/src/tests/fixtures/holdings-pending1911/schema.json", import.meta.url), "utf8"));
// Current-server schema projection only; original unknown/source fixture bytes remain unchanged.
schema.properties["価格状態"].formula.expression = 'if(prop("価格照合済"), "期末参考時価（期末株数×採用終値）", "未取得（価格・通貨・株数単位の照合未成立）")';
for (const part of schema.description) { part.plain_text = HOLDINGS_DESCRIPTION; part.text.content = HOLDINGS_DESCRIPTION; }
const info = (p: ReturnType<typeof read>) => JSON.parse(p.properties["保有明細再開情報"].rich_text.map((v: { plain_text: string }) => v.plain_text).join(""));
const rt = (content: string) => [{ type: "text", text: { content }, plain_text: content }];
const sameId = (a: string, b: string) => a.replaceAll("-", "") === b.replaceAll("-", "");
let unknown: ReturnType<typeof read>, healthy: ReturnType<typeof read>, queued: boolean, unknownPages: ReturnType<typeof read>[];
let mutations: Array<{ path: string; body: unknown }>, unknownGets: number, fault: string | undefined;
const options = { sourceDb, maxRows: 100, shouldStop: () => false };
beforeEach(() => {
  vi.clearAllMocks(); unknown = read("1911-source-unknown.json"); healthy = read("1897-source-complete.json"); queued = true;
  // Original1897 is complete. Only these two checkpoint fields are deliberately changed for normal-resume testing.
  healthy.properties["保有明細状態"].select.name = "再開待ち";
  const checkpoint = info(healthy); checkpoint.sourceNextHoldingOffset = 0;
  healthy.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(checkpoint));
  unknownPages = [unknown]; mutations = []; unknownGets = 0; fault = undefined;
  vi.mocked(queryUniqueRow).mockImplementation(async () => structuredClone(healthy));
  vi.mocked(listPageFiles).mockImplementation(async id => {
    expect(sameId(id, healthy.id)).toBe(true);
    return [{ name: "S100XT0W_xbrl.zip", kind: "file", url: healthy.properties.Files.files[0].file.url }];
  });
  vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
    if (method === "GET" && path.startsWith("/databases/")) return (sameId(path.split("/").at(-1)!, schema.id) ? schema
      : { id: unknown.parent.database_id, properties: { ...unknown.properties,
        "保有明細状態": { type: "select", select: { options: [{ name: "原本明示不該当" }] } } } }) as never;
    if (method === "POST" && path.endsWith("/query")) {
      if (sameId(path.split("/")[2], schema.id)) return { object: "list", results: read("1897-period-complete.json").rows, has_more: false, next_cursor: null } as never;
      const status = (body as { filter: { select: { equals: string } } }).filter.select.equals;
      return { object: "list", results: status === "実行中（結果未確定）" ? structuredClone(unknownPages) : status === "再開待ち" && queued ? [structuredClone(healthy)] : [],
        has_more: fault === "overflow", next_cursor: fault === "overflow" ? "unconsumed" : null } as never;
    }
    if (method === "GET" && sameId(path.split("/").at(-1)!, unknown.id)) {
      unknownGets++;
      if (fault === "network") throw new TypeError("fetch failed");
      const value = structuredClone(unknown);
      if (fault === "drift" && unknownGets === 2) value.properties["保有明細理由"].rich_text = rt("explicit changed-reason fault");
      return value;
    }
    expect(sameId(path.split("/").at(-1)!, healthy.id)).toBe(true);
    if (method === "PATCH") {
      mutations.push({ path, body });
      for (const [name, raw] of Object.entries((body as { properties: Record<string, Record<string, unknown>> }).properties)) {
        const value = structuredClone(raw);
        if (Array.isArray(value.rich_text)) value.rich_text = (value.rich_text as Array<{ text: { content: string } }>).map(p => ({ ...p, type: "text", plain_text: p.text.content }));
        healthy.properties[name] = { ...healthy.properties[name], ...value };
      }
      return { object: "page", id: healthy.id } as never;
    }
    expect(method).toBe("GET"); return structuredClone(healthy);
  });
});

describe("normal unknown source isolation", () => {
  it("actual1911 keeps its unknown source/price state while actual1897 resumes through the normal publisher", async () => {
    const proof = read("provenance.json");
    for (const file of proof.files) expect(createHash("sha256").update(bytes(file.fixture)).digest("hex")).toBe(file.fixtureSha256);
    const before = structuredClone(unknown), native = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(Uint8Array.from(bytes("1897-S100XT0W.zip"))));
    try {
      const result = await resumePendingShareholdings(options);
      expect(result).toMatchObject({ usedRows: 8, resumed: 1, held: 1, pending: true, unknownSources: [{ archivePageId: unknown.id, source: info(unknown).source, reasonCode: "unknown_source_isolated" }] });
      expect(result.unknownSources![0].sourcePageSha256).toBe("182830d267c881598d02051eb8b532bf740084570aeb0f24811a317e7503c5bf");
      expect(unknownGets).toBe(2); expect(unknown).toEqual(before); expect(native).toHaveBeenCalledTimes(1);
      expect(mutations).toHaveLength(2); expect(mutations.every(v => sameId(v.path.split("/").at(-1)!, healthy.id))).toBe(true);
      expect(healthy.properties["保有明細状態"].select.name).toBe("明細原本照合済");
      expect(recordPrimaryData).not.toHaveBeenCalled();
      //1911 is not in the price queue and source isolation never creates one.
      expect(unknown.properties["保有価格状態"].select).toBeNull(); expect(unknown.properties["保有価格再開情報"].rich_text).toEqual([]);
    } finally { native.mockRestore(); }
  });
  it("an isolated unknown alone is a visible pending HOLD, with no original download or mutation", async () => {
    queued = false;
    expect(await resumePendingShareholdings(options)).toMatchObject({ usedRows: 0, resumed: 0, held: 1, pending: true, unknownSources: [{ reasonCode: "unknown_source_isolated" }] });
    expect(unknownGets).toBe(2); expect(listPageFiles).not.toHaveBeenCalled(); expect(mutations).toEqual([]);
  });
  it("soft後は次の実sourceを開始せず、完了sourceとunknown保護POSTだけをhardまで閉じる", async () => {
    const snapshot = JSON.parse(readFileSync(new URL("../../../services/yuho-quant/src/tests/fixtures/holdings-owner-quarantine/snapshot.json", import.meta.url), "utf8"));
    const next = structuredClone(snapshot.expectedSource);
    // Actual208A completed source: only its checkpoint is projected into the normal resume queue.
    next.properties["保有明細状態"].select.name = "再開待ち";
    const checkpoint = info(next); checkpoint.sourceNextHoldingOffset = 0;
    next.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(checkpoint));
    const nextBefore = structuredClone(next), unknownBefore = structuredClone(unknown);
    let softReached = false;
    const original = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body, requestOptions) => {
      const response = await original(method, path, body, requestOptions);
      const properties = (body as { properties?: Record<string, { select?: { name?: string } }> } | undefined)?.properties;
      if (method === "PATCH" && properties?.["保有明細状態"]?.select?.name === "明細原本照合済") softReached = true;
      if (method === "POST" && path.endsWith("/query") &&
        (body as { filter?: { select?: { equals?: string } } }).filter?.select?.equals === "再開待ち") {
        return { object: "list", results: [structuredClone(healthy), structuredClone(next)], has_more: false, next_cursor: null } as never;
      }
      return response;
    });
    const native = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(Uint8Array.from(bytes("1897-S100XT0W.zip"))));
    try {
      const result = await resumePendingShareholdings({ ...options, shouldStop: () => softReached, hardDeadlineReached: () => false });
      expect(softReached).toBe(true);
      expect(result).toMatchObject({ usedRows: 8, resumed: 1, held: 1, pending: true });
      expect(healthy.properties["保有明細状態"].select.name).toBe("明細原本照合済");
      expect(unknownGets).toBe(2); expect(unknown).toEqual(unknownBefore); expect(next).toEqual(nextBefore);
      expect(listPageFiles).toHaveBeenCalledTimes(1); expect(native).toHaveBeenCalledTimes(1);
      expect(mutations).toHaveLength(2); expect(mutations.every(v => sameId(v.path.split("/").at(-1)!, healthy.id))).toBe(true);
    } finally { native.mockRestore(); }
  });
  it.each(["missing-info", "invalid-doc", "invalid-code", "unbound-issuer", "wrong-manifest", "missing-facts", "wrong-key", "overflow", "too-many", "duplicate", "collision", "network"])("%s stops before any other writer", async change => {
    fault = change;
    if (change === "missing-info") delete unknown.properties["保有明細再開情報"];
    if (change === "invalid-doc" || change === "invalid-code") {
      const value = info(unknown);
      if (change === "invalid-doc") value.source.docId += "A";
      else value.source.stockCode = "A911";
      unknown.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(value));
    }
    if (["unbound-issuer", "wrong-manifest"].includes(change)) {
      const metadata = JSON.parse(unknown.properties.Metadata.rich_text.map((p: { plain_text: string }) => p.plain_text).join(""));
      if (change === "unbound-issuer") metadata.edinetCode = "E00133";
      else metadata._fileManifest.files[0].sha256 = "0".repeat(64);
      unknown.properties.Metadata.rich_text = rt(JSON.stringify(metadata));
    }
    if (change === "missing-facts") { const value = info(unknown); delete value.factsSha256; unknown.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(value)); }
    if (change === "wrong-key") unknown.properties.Key.title = rt("S100XT0W:type1");
    if (change === "wrong-manifest") {
      // manifest 自体が誤り (実bytesと不一致) のケースは、保管原本の読戻し
      // 証明でも救済されず従来どおり停止する。読戻し自体は中身同一の別
      // バイト列 (再取得でSHAだけ変わる) と区別するために行う。
      vi.mocked(listPageFiles).mockImplementation(async () =>
        [{ name: "S100Y1XP_xbrl.zip", kind: "file", url: unknown.properties.Files.files[0].file.url }]);
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(Uint8Array.from(
        readFileSync(new URL("../../../services/yuho-quant/src/tests/fixtures/holdings-pending1911/1911-S100Y1XP.zip", import.meta.url)))));
    }
    if (change === "duplicate") unknownPages.push(structuredClone(unknown));
    if (change === "too-many") unknownPages = Array.from({ length: 6 }, () => structuredClone(unknown));
    if (change === "collision") { const value = info(healthy); value.source = info(unknown).source; healthy.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(value)); }
    if (change === "invalid-doc" || change === "invalid-code") await expect(resumePendingShareholdings(options)).rejects.toThrow("regular expression");
    else await expect(resumePendingShareholdings(options)).rejects.toThrow();
    expect(mutations).toEqual([]); expect(recordPrimaryData).not.toHaveBeenCalled();
    // wrong-manifest だけは中身同一の別バイト列と区別するため保管原本を
    // 1回読み戻す (証明できず停止する)。他の不適格は原本を読まない。
    if (change === "wrong-manifest") expect(listPageFiles).toHaveBeenCalledTimes(1);
    else expect(listPageFiles).not.toHaveBeenCalled();
    if (change === "network") expect(unknownGets).toBe(1);
  });
  it("info bound to another download's SHA (same contents) still isolates by archived-bytes facts proof", async () => {
    // EDINET type1 ZIP は再取得毎に生バイト列が変わる。再開情報が別取得の
    // SHAを束縛していても、保管済み原本の再解析が全factsを再現すれば隔離できる。
    queued = false;
    const value = info(unknown); value.zipSha256 = "f".repeat(64);
    unknown.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(value));
    vi.mocked(listPageFiles).mockImplementation(async () =>
      [{ name: "S100Y1XP_xbrl.zip", kind: "file", url: unknown.properties.Files.files[0].file.url }]);
    const native = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(Uint8Array.from(
      readFileSync(new URL("../../../services/yuho-quant/src/tests/fixtures/holdings-pending1911/1911-S100Y1XP.zip", import.meta.url)))));
    try {
      const result = await resumePendingShareholdings(options);
      expect(result).toMatchObject({ usedRows: 0, resumed: 0, held: 1, pending: true,
        unknownSources: [{ archivePageId: unknown.id, reasonCode: "unknown_source_isolated" }] });
      expect(mutations).toEqual([]); expect(listPageFiles).toHaveBeenCalledTimes(1);
    } finally { native.mockRestore(); }
  });
  it("rebind: variant-SHA unknown with fully written rows rebinds to archived SHA and returns to 再開待ち", async () => {
    // 1897完了sourceを「別取得SHAで束縛された結果未確定」へ投影する明示mutation。
    const variantSha = "f".repeat(64);
    healthy.properties["保有明細状態"].select.name = "実行中（結果未確定）";
    const checkpoint = info(healthy); checkpoint.zipSha256 = variantSha; checkpoint.sourceNextHoldingOffset = 0;
    healthy.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(checkpoint));
    vi.mocked(listPageFiles).mockImplementation(async () =>
      [{ name: "S100XT0W_xbrl.zip", kind: "file", url: healthy.properties.Files.files[0].file.url }]);
    const original = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body, requestOptions) => {
      const response = await original(method, path, body, requestOptions);
      if (method === "POST" && path.endsWith("/query") && sameId(path.split("/")[2], schema.id)) {
        const cloned = structuredClone(response) as { results: Array<{ properties: Record<string, { rich_text?: Array<{ plain_text: string; text: { content: string } }> }> }> };
        for (const row of cloned.results) {
          const stamp = row.properties["出典原本SHA256"]?.rich_text;
          if (Array.isArray(stamp)) for (const part of stamp) { part.plain_text = variantSha; part.text.content = variantSha; }
        }
        return cloned as never;
      }
      return response;
    });
    const native = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(Uint8Array.from(bytes("1897-S100XT0W.zip"))));
    try {
      const result = await rebindUnknownSourceToArchived({ archivePageId: healthy.id });
      expect(result).toMatchObject({ docId: "S100XT0W", rows: 8, fromZipSha256: variantSha,
        toZipSha256: "270f9135134788be8d380060a04dc546f982fcee1ff1954cd97b51c1b2e48c0f" });
      expect(healthy.properties["保有明細状態"].select.name).toBe("再開待ち");
      expect(info(healthy).zipSha256).toBe(result.toZipSha256);
      expect(info(healthy).sourceNextHoldingOffset).toBe(0);
      expect(mutations).toHaveLength(1);
    } finally { native.mockRestore(); }
  });
  it("rebind: rows not verified under the variant SHA stops without mutation", async () => {
    const variantSha = "f".repeat(64);
    healthy.properties["保有明細状態"].select.name = "実行中（結果未確定）";
    const checkpoint = info(healthy); checkpoint.zipSha256 = variantSha; checkpoint.sourceNextHoldingOffset = 0;
    healthy.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(checkpoint));
    vi.mocked(listPageFiles).mockImplementation(async () =>
      [{ name: "S100XT0W_xbrl.zip", kind: "file", url: healthy.properties.Files.files[0].file.url }]);
    const native = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(Uint8Array.from(bytes("1897-S100XT0W.zip"))));
    try {
      // 行側の出典SHAは保管SHA (270f…) のまま = 旧束縛SHAでは全行照合が成立しない。
      await expect(rebindUnknownSourceToArchived({ archivePageId: healthy.id })).rejects.toThrow("読戻しが未成立");
      expect(mutations).toEqual([]);
      expect(healthy.properties["保有明細状態"].select.name).toBe("実行中（結果未確定）");
    } finally { native.mockRestore(); }
  });
  it("restamp: rebound source rows stamped with the variant SHA are restamped to the archived SHA", async () => {
    const variantSha = "f".repeat(64);
    const canonicalSha = "270f9135134788be8d380060a04dc546f982fcee1ff1954cd97b51c1b2e48c0f";
    healthy.properties["保有明細状態"].select.name = "要確認";
    const checkpoint = info(healthy); checkpoint.sourceNextHoldingOffset = 0;
    healthy.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(checkpoint));
    type RowPage = { id: string; properties: Record<string, { rich_text?: Array<{ plain_text: string; text: { content: string } }> }> };
    const store = structuredClone(read("1897-period-complete.json").rows) as RowPage[];
    for (const row of store) {
      const stamp = row.properties["出典原本SHA256"]?.rich_text;
      if (Array.isArray(stamp)) for (const part of stamp) { part.plain_text = variantSha; part.text.content = variantSha; }
    }
    let rowPatches = 0;
    const original = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body, requestOptions) => {
      const rowId = store.find(row => sameId(path.split("/").at(-1)!, row.id))?.id;
      if (method === "POST" && path.endsWith("/query") && sameId(path.split("/")[2], schema.id)) {
        return { object: "list", results: structuredClone(store), has_more: false, next_cursor: null } as never;
      }
      if (rowId !== undefined && method === "GET") return structuredClone(store.find(row => row.id === rowId)) as never;
      if (rowId !== undefined && method === "PATCH") {
        rowPatches++;
        const row = store.find(r => r.id === rowId)!;
        const stamp = (body as { properties: Record<string, { rich_text: Array<{ text: { content: string } }> }> }).properties["出典原本SHA256"].rich_text;
        row.properties["出典原本SHA256"].rich_text = stamp.map(p => ({ type: "text", text: { content: p.text.content }, plain_text: p.text.content })) as never;
        return { object: "page", id: rowId } as never;
      }
      return original(method, path, body, requestOptions);
    });
    vi.mocked(listPageFiles).mockImplementation(async () =>
      [{ name: "S100XT0W_xbrl.zip", kind: "file", url: healthy.properties.Files.files[0].file.url }]);
    const native = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(Uint8Array.from(bytes("1897-S100XT0W.zip"))));
    try {
      const result = await restampReboundSourceRows({ archivePageId: healthy.id });
      expect(result).toMatchObject({ docId: "S100XT0W", restamped: 8, zipSha256: canonicalSha });
      expect(rowPatches).toBe(8);
      expect(healthy.properties["保有明細状態"].select.name).toBe("再開待ち");
      for (const row of store) {
        const stamp = row.properties["出典原本SHA256"]?.rich_text?.map(p => p.plain_text).join("");
        if (stamp !== undefined && stamp !== "") expect([canonicalSha, variantSha]).toContain(stamp);
      }
    } finally { native.mockRestore(); }
  });
  it("restamp: a missing row stops without any row or source mutation", async () => {
    healthy.properties["保有明細状態"].select.name = "要確認";
    const checkpoint = info(healthy); checkpoint.sourceNextHoldingOffset = 0;
    healthy.properties["保有明細再開情報"].rich_text = rt(JSON.stringify(checkpoint));
    type RowPage = { id: string; properties: Record<string, unknown> };
    const store = (structuredClone(read("1897-period-complete.json").rows) as RowPage[]).slice(1);
    let rowPatches = 0;
    const original = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body, requestOptions) => {
      if (method === "POST" && path.endsWith("/query") && sameId(path.split("/")[2], schema.id)) {
        return { object: "list", results: structuredClone(store), has_more: false, next_cursor: null } as never;
      }
      if (method === "PATCH" && store.some(row => sameId(path.split("/").at(-1)!, row.id))) { rowPatches++; return { object: "page", id: path.split("/").at(-1) } as never; }
      return original(method, path, body, requestOptions);
    });
    vi.mocked(listPageFiles).mockImplementation(async () =>
      [{ name: "S100XT0W_xbrl.zip", kind: "file", url: healthy.properties.Files.files[0].file.url }]);
    const native = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(Uint8Array.from(bytes("1897-S100XT0W.zip"))));
    try {
      await expect(restampReboundSourceRows({ archivePageId: healthy.id })).rejects.toThrow();
      expect(rowPatches).toBe(0); expect(mutations).toEqual([]);
      expect(healthy.properties["保有明細状態"].select.name).toBe("要確認");
    } finally { native.mockRestore(); }
  });
  it("full unknown-source POST drift stops even if healthy work already completed", async () => {
    queued = false; fault = "drift";
    await expect(resumePendingShareholdings(options)).rejects.toThrow("全props");
    expect(unknownGets).toBe(2); expect(mutations).toEqual([]);
  });
  it("the same-source publisher still refuses unknown before any holding mutation", async () => {
    await expect(publishVerifiedShareholdings({ sourceDb, source: info(unknown).source, ownerName: info(unknown).ownerName,
      zip: readFileSync(new URL("../../../services/yuho-quant/src/tests/fixtures/holdings-pending1911/1911-S100Y1XP.zip", import.meta.url)), archivePageId: unknown.id, maxRows: 1 })).rejects.toThrow("前回結果が未確定");
    expect(mutations).toEqual([]);
  });
  it("a revised document and different archive cannot bypass the same-issuer/FY guard", async () => {
    const original = info(unknown);
    await expect(publishVerifiedShareholdings({ sourceDb, source: { ...original.source, docId: `${original.source.docId.slice(0, -1)}Q` }, ownerName: original.ownerName,
      zip: readFileSync(new URL("../../../services/yuho-quant/src/tests/fixtures/holdings-pending1911/1911-S100Y1XP.zip", import.meta.url)), archivePageId: healthy.id, maxRows: 1 })).rejects.toThrow("同じ提出会社・期末");
    expect(mutations).toEqual([]); expect(unknownGets).toBe(0); expect(listPageFiles).not.toHaveBeenCalled();
  });
  it("a different FY reaches its own source-identity gate, rather than colliding with1911's period", async () => {
    const original = info(unknown);
    // Declared input mutation, not a fabricated historical filing. Its mismatched actual archive must still STOP.
    await expect(publishVerifiedShareholdings({ sourceDb, source: { ...original.source, docId: `${original.source.docId.slice(0, -1)}Q`, fiscalYearEnd: "2024-12-31" }, ownerName: original.ownerName,
      zip: readFileSync(new URL("../../../services/yuho-quant/src/tests/fixtures/holdings-pending1911/1911-S100Y1XP.zip", import.meta.url)), archivePageId: healthy.id, maxRows: 1 })).rejects.toThrow("S100XT0W");
    expect(vi.mocked(notionRequest).mock.calls.some(([method, path]) => method === "GET" && path === `/pages/${healthy.id}`)).toBe(true);
    expect(mutations).toEqual([]);
  });
});

describe("別に取得したZIPを指したままの価格queueを保管済み原本へ付け替える", () => {
  // 実在の完了source (1897) を、明細・価格の再開情報と全行の出典SHAだけ別取得のSHAへ投影する明示mutation。
  const archivedSha = "270f9135134788be8d380060a04dc546f982fcee1ff1954cd97b51c1b2e48c0f", variantSha = "f".repeat(64);
  type Text = Array<{ plain_text: string; text: { content: string } }>;
  type Row = { id: string; properties: Record<string, { rich_text?: Text; number?: number | null; checkbox?: boolean }> };
  const text = (value?: { rich_text?: Text }) => (value?.rich_text ?? []).map(part => part.plain_text).join("");
  const restart = (name: string) => JSON.parse(text(healthy.properties[name]));
  const bind = (name: string, change: Record<string, unknown>) => { healthy.properties[name].rich_text = rt(JSON.stringify({ ...restart(name), ...change })); };
  let store: Row[], original: Row[], rowPatches: string[], native: ReturnType<typeof vi.spyOn>;
  const own = () => store.filter(row => text(row.properties["出典文書ID"]) === "S100XT0W");
  beforeEach(() => {
    healthy = read("1897-source-complete.json"); rowPatches = [];
    for (const name of ["保有明細再開情報", "保有価格再開情報"]) bind(name, { zipSha256: variantSha });
    store = structuredClone(read("1897-period-complete.json").rows) as Row[];
    for (const row of own()) row.properties["出典原本SHA256"].rich_text = rt(variantSha) as never;
    original = structuredClone(store);
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body, requestOptions) => {
      const row = store.find(candidate => sameId(path.split("/").at(-1)!, candidate.id));
      if (method === "POST" && path.endsWith("/query") && sameId(path.split("/")[2], schema.id)) return { object: "list", results: structuredClone(store), has_more: false, next_cursor: null } as never;
      if (row && method === "GET") return structuredClone(row) as never;
      if (row && method === "PATCH") {
        const properties = (body as { properties: Record<string, { rich_text: Text }> }).properties;
        expect(Object.keys(properties)).toEqual(["出典原本SHA256"]);
        rowPatches.push(row.id); row.properties["出典原本SHA256"].rich_text = rt(properties["出典原本SHA256"].rich_text.map(part => part.text.content).join("")) as never;
        return { object: "page", id: row.id } as never;
      }
      return base(method, path, body, requestOptions);
    });
    native = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(Uint8Array.from(bytes("1897-S100XT0W.zip"))));
  });
  afterEach(() => { native.mockRestore(); });

  it.each(["再開待ち", "要確認", "実行中（結果未確定）"])("%sから、行の出典SHAと両方の再開情報だけを変えて再開待ちへ戻す", async status => {
    healthy.properties["保有価格状態"].select.name = status;
    const before = structuredClone(healthy), detail = restart("保有明細再開情報"), price = restart("保有価格再開情報");
    expect(await rebindPriceSourceToArchived({ archivePageId: healthy.id })).toEqual({ archivePageId: healthy.id, docId: "S100XT0W",
      rows: 8, restamped: 8, fromZipSha256: variantSha, toZipSha256: archivedSha });
    expect(rowPatches).toHaveLength(8);
    expect(own().every(row => text(row.properties["出典原本SHA256"]) === archivedSha)).toBe(true);
    for (const [index, row] of store.entries()) for (const [name, value] of Object.entries(row.properties)) {
      if (name !== "出典原本SHA256") expect(value).toEqual(original[index].properties[name]);
    }
    expect(mutations).toHaveLength(1);
    expect(restart("保有明細再開情報")).toEqual({ ...detail, zipSha256: archivedSha });
    expect(restart("保有価格再開情報")).toEqual({ ...price, zipSha256: archivedSha });
    expect(healthy.properties["保有価格状態"].select.name).toBe("再開待ち");
    expect(text(healthy.properties["保有価格理由"])).toContain(variantSha);
    for (const [name, value] of Object.entries(before.properties)) {
      if (!["保有明細再開情報", "保有価格状態", "保有価格理由", "保有価格再開情報"].includes(name)) expect(healthy.properties[name]).toEqual(value);
    }
  });

  it("途中まで付け替えて止まった後も、残りの行から同じ指定で再実行できる", async () => {
    for (const row of own().slice(0, 3)) row.properties["出典原本SHA256"].rich_text = rt(archivedSha) as never;
    expect(await rebindPriceSourceToArchived({ archivePageId: healthy.id })).toMatchObject({ rows: 8, restamped: 5 });
    expect(rowPatches).toHaveLength(5); expect(mutations).toHaveLength(1);
  });

  it.each([
    ["価格を途中まで進めた", () => bind("保有価格再開情報", { nextHoldingOffset: 1 }), "途中まで進めた"],
    ["既に保管済み原本を指す", () => { for (const name of ["保有明細再開情報", "保有価格再開情報"]) bind(name, { zipSha256: archivedSha }); }, "既に保管済み原本"],
    ["明細と価格で指すZIPが違う", () => bind("保有明細再開情報", { zipSha256: archivedSha }), "原本束縛が一致しません"],
    ["保管原本からfactsを再現できない", () => { for (const name of ["保有明細再開情報", "保有価格再開情報"]) bind(name, { factsSha256: "0".repeat(64) }); }, "再解析facts"],
    ["明細が未確定", () => { healthy.properties["保有明細状態"].select.name = "要確認"; }, "明細原本が未確定"],
    ["行がどちらの取得でもない出典SHAを持つ", () => { own()[7].properties["出典原本SHA256"].rich_text = rt("0".repeat(64)) as never; }, "どちらでもありません"],
    ["株価だけが書かれた行がある", () => { own()[7].properties["株価"].number = 100; }, "株価だけ"],
    ["行が欠けている", () => { store.splice(store.indexOf(own()[0]), 1); }, "行数が原表"],
  ] as const)("%s sourceは、行も再開情報も書かずに止める", async (_name, change, message) => {
    change();
    const before = structuredClone(healthy);
    await expect(rebindPriceSourceToArchived({ archivePageId: healthy.id })).rejects.toThrow(message);
    expect(rowPatches).toEqual([]); expect(mutations).toEqual([]); expect(healthy).toEqual(before);
  });

  it("出典SHA以外が原表と違う行に当たったら、再開情報を元のまま残して止める", async () => {
    own()[7].properties["保有株数"].number = 1;
    const before = structuredClone(healthy);
    await expect(rebindPriceSourceToArchived({ archivePageId: healthy.id })).rejects.toThrow();
    expect(rowPatches).not.toContain(own()[7].id); expect(mutations).toEqual([]); expect(healthy).toEqual(before);
  });
});
