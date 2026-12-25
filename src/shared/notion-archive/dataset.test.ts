import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotionUnknownResultError, notionRequest } from "./client.js";
import { NotionConfigError } from "./env.js";
import { queryUniqueRow } from "./archive.js";
import { NotionFileTooLargeError, uploadFile } from "./file-upload.js";
import { verifyArchivedAttachments } from "./readback.js";
import actual from "../../../services/ir-catalog/src/tests/fixtures/tdnet-1279652-identity.actual.json";

vi.mock("./client.js", async (original) => ({ ...await original<typeof import("./client.js")>(), notionRequest: vi.fn() }));
vi.mock("./env.js", async (original) => ({ ...await original<typeof import("./env.js")>(), notionEnv: { NOTION_ARCHIVE_PAGE_ID: () => "a".repeat(32) } }));
vi.mock("./archive.js", () => ({ findBackupChildByTitle: vi.fn(async () => "parent"), queryUniqueRow: vi.fn() }));
vi.mock("./file-upload.js", async (original) => ({ ...await original<typeof import("./file-upload.js")>(), uploadFile: vi.fn() }));
vi.mock("./readback.js", () => ({ verifyArchivedAttachments: vi.fn() }));

const propertyNames = ["開示表題", "タグ", "代表タグ", "IR発表日", "市場", "資料", "IR資料", "IR取得来歴", "IR資料状態", "PDF判定", "TDnet ID"];
const row = { key: "T1", ticker: "1001", companyName: "試験", companyUrl: "https://example.test", tags: [], primaryTag: null, pubdate: new Date().toISOString(), title: "試験開示", documentUrl: "https://example.test/1.pdf", markets: null };

describe("適時開示の未知送信は次行の取得を停止", () => {
  let pageError: Error | null;
  beforeEach(() => {
    vi.resetModules();
    pageError = new NotionUnknownResultError("page outcome unknown");
    vi.mocked(queryUniqueRow).mockReset().mockResolvedValue({ id: "stock" } as never);
    vi.mocked(uploadFile).mockReset().mockResolvedValue("upload");
    vi.mocked(verifyArchivedAttachments).mockReset().mockResolvedValue(undefined);
    vi.mocked(notionRequest).mockReset().mockImplementation(async (method, path) => {
      if (method === "GET" && path.startsWith("/blocks/")) return { results: [{ id: "child", type: "child_database", child_database: { title: "適時開示｜1001" } }], has_more: false } as never;
      if (method === "GET") return { properties: Object.fromEntries(propertyNames.map((n) => [n, {}])), is_inline: true } as never;
      if (path.endsWith("/query")) return { results: [], has_more: false } as never;
      if (pageError !== null) throw pageError;
      return { id: "written" } as never;
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("%PDF-test", { headers: { "content-type": "application/pdf" } })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["https://release.tdnet.info/inbs/140120260810517386.pdf", 200, false],
    ["https://release.tdnet.info/inbs/140120260810517386.pdf", 404, false],
    [actual.separateReplacement.url, 200, false],
    ["https://release.tdnet.info/inbs/140120260810517386.pdf", 200, true],
  ] as const)("既知原本から別filename/翌日差替へredirectしたPDFは添付・D1確定しない (%s/%s/cancelUnknown=%s)", async (resolved, status, cancelUnknown) => {
    const redirected = Object.defineProperty(new Response("%PDF-contract-fixture-only", {status}), "url", {value: resolved});
    if (cancelUnknown) vi.spyOn(redirected.body!, "cancel").mockRejectedValueOnce(new Error("cancellation failed"));
    const buffered = vi.spyOn(redirected, "arrayBuffer");
    vi.stubGlobal("fetch", vi.fn(async () => redirected));
    const persisted = vi.fn();
    const classified = vi.fn();
    const {upsertDisclosuresByStock} = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({service: "test", tagOptions: [],
      rows: [{...row, key: actual.disclosure.tdnetId, documentUrl: actual.disclosure.documentUrl,
        pubdate: actual.disclosure.pubdate}], onPagePersisted: persisted, onPdfClassified: classified});
    expect(result.skippedNoFile).toBe(1);
    expect(result.created).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(buffered).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(verifyArchivedAttachments).not.toHaveBeenCalled();
    expect(persisted).not.toHaveBeenCalled();
    expect(classified).not.toHaveBeenCalled();
  });

  it.each(["resolve", "upload", "page", "config", "resolve_generic", "upload_generic", "page_generic", "readback"])("%s の UNKNOWN/config は rowErrors に変換せず即伝播", async (phase) => {
    const failure = phase === "config" ? new NotionConfigError("invalid schema") : phase.endsWith("_generic") ? new Error("unknown transport failure") : new NotionUnknownResultError("result unknown");
    if (phase.startsWith("resolve") || phase === "config") vi.mocked(queryUniqueRow).mockRejectedValueOnce(failure);
    if (phase.startsWith("upload")) vi.mocked(uploadFile).mockRejectedValueOnce(failure);
    if (phase.startsWith("page")) pageError = failure;
    if (phase === "readback") {
      pageError = null;
      vi.mocked(verifyArchivedAttachments).mockRejectedValueOnce(failure);
    }
    const persisted = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    await expect(upsertDisclosuresByStock({ service: "test", tagOptions: [], rows: [row, { ...row, key: "T2", title: "試験開示2" }], onPagePersisted: persisted })).rejects.toBe(failure);
    expect(fetch).toHaveBeenCalledTimes(phase.startsWith("resolve") || phase === "config" ? 0 : 1);
    expect(queryUniqueRow).toHaveBeenCalledTimes(1);
    expect(persisted).not.toHaveBeenCalled();
  });

  it("ACK の後に同じ PDF 全 bytes を IR資料から読戻してから D1 callback を許可", async () => {
    pageError = null;
    const persisted = vi.fn();
    vi.mocked(verifyArchivedAttachments).mockImplementationOnce(async (page, files, _label, property) => {
      expect(page).toBe("written");
      expect(property).toBe("IR資料");
      expect(new TextDecoder().decode(files[0].bytes)).toBe("%PDF-test");
      expect(persisted).not.toHaveBeenCalled();
    });
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({ service: "test", tagOptions: [], rows: [row], onPagePersisted: persisted });
    expect(result.created).toBe(1);
    expect(persisted).toHaveBeenCalledWith("T1", "written");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("既存終端の page ID を源GETなしで呼出元へ返し、再開の参照欠けを解消する", async () => {
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) return {results: [{id: "existing", properties: {
        "TDnet ID": {rich_text: [{plain_text: row.key}]},
        "IR資料状態": {select: {name: "uploaded"}}, "IR資料": {files: [{name: "real.pdf"}]},
      }}], has_more: false} as never;
      return base(method, path, body);
    });
    const persisted = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({service: "test", tagOptions: [], rows: [row], onPagePersisted: persisted});
    expect(result.skippedExisting).toBe(1);
    expect(persisted).toHaveBeenCalledWith("T1", "existing");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["recover", "rejudge"])("%s は単一の保管済み PDF を使い、発行元再取得・再添付をしない", async (mode) => {
    pageError = null;
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) return {results: [{id: "existing", properties: {
        "TDnet ID": {rich_text: [{plain_text: row.key}]},
        "IR資料状態": {select: {name: "uploaded"}}, "IR資料": {files: [{name: "real.pdf"}]},
      }}], has_more: false} as never;
      if (method === "GET" && path === "/pages/existing") return {properties: {"IR資料": {type: "files", files: [
        {name: "real.pdf", type: "file", file: {url: "https://archive.test/real.pdf"}},
      ]}}} as never;
      return base(method, path, body);
    });
    const classification = {sentiment: "unknown" as const, method: null, score: null, text: "保存済み本文"};
    const classified = vi.fn();
    const classifier = vi.fn(async (bytes: Uint8Array) => {
      expect(new TextDecoder().decode(bytes)).toBe("%PDF-test");
      return classification;
    });
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    await upsertDisclosuresByStock({service: "test", tagOptions: [], rows: [row],
      classifyPdf: classifier, onPdfClassified: classified,
      rejudgePdf: mode === "rejudge", recoverPdfTextPages: new Map([[row.key, "existing"]])});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe("https://archive.test/real.pdf");
    expect(uploadFile).not.toHaveBeenCalled();
    expect(classified).toHaveBeenCalledWith(row.key, classification);
    expect(vi.mocked(notionRequest).mock.calls.filter(([m, p]) => m === "PATCH" && p === "/pages/existing")).toHaveLength(mode === "rejudge" ? 1 : 0);
  });

  it.each(["missing", "different_page", "nonterminal"])("保存本文復旧の %s は上流取得や値補作へ流れない", async (mode) => {
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) return {results: mode === "missing" ? [] : [{
        id: mode === "different_page" ? "other" : "existing", properties: {
          "TDnet ID": {rich_text: [{plain_text: row.key}]},
          "IR資料状態": {select: {name: mode === "nonterminal" ? "error" : "uploaded"}},
          "IR資料": {files: [{name: "real.pdf"}]},
        },
      }], has_more: false} as never;
      return base(method, path, body);
    });
    const classified = vi.fn();
    const {upsertDisclosuresByStock} = await import("./dataset.js");
    const result = upsertDisclosuresByStock({service: "test", tagOptions: [], rows: [row],
      classifyPdf: vi.fn(), onPdfClassified: classified, recoverPdfTextPages: new Map([[row.key, "existing"]])});
    await expect(result).rejects.toThrow("ir_pdf_recovery_source_unqualified");
    expect(fetch).not.toHaveBeenCalled(); expect(uploadFile).not.toHaveBeenCalled();
    expect(classified).not.toHaveBeenCalled();
    expect(vi.mocked(notionRequest).mock.calls.some(([m,p]) => (m === "POST" && p === "/pages") || m === "PATCH")).toBe(false);
  });

  it.each(["multiple", "external", "http", "non_pdf", "http_error", "redirect"])("保管済み PDF の %s は発行元へ切り替えず停止", async (failure) => {
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) return {results: [{id: "existing", properties: {
        "TDnet ID": {rich_text: [{plain_text: row.key}]},
        "IR資料状態": {select: {name: "uploaded"}}, "IR資料": {files: [{name: "real.pdf"}]},
      }}], has_more: false} as never;
      if (method === "GET" && path === "/pages/existing") {
        const file = failure === "external"
          ? {name: "real.pdf", type: "external", external: {url: "https://archive.test/real.pdf"}}
          : {name: "real.pdf", type: "file", file: {url: failure === "http" ? "http://archive.test/real.pdf" : "https://archive.test/real.pdf"}};
        return {properties: {"IR資料": {type: "files", files: failure === "multiple" ? [file, file] : [file]}}} as never;
      }
      return base(method, path, body);
    });
    if (failure === "non_pdf") vi.stubGlobal("fetch", vi.fn(async () => new Response("invalid")));
    if (failure === "http_error") vi.stubGlobal("fetch", vi.fn(async () => new Response("", {status: 500})));
    if (failure === "redirect") vi.stubGlobal("fetch", vi.fn(async () => new Response(null, {status: 302, headers: {location: row.documentUrl}})));
    const classified = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    await expect(upsertDisclosuresByStock({service: "test", tagOptions: [], rows: [row],
      classifyPdf: vi.fn(), onPdfClassified: classified, recoverPdfTextPages: new Map([[row.key, "existing"]])})).rejects.toThrow();
    expect(classified).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.every(([url]) => String(url).startsWith("https://archive.test/"))).toBe(true);
    expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.redirect === "manual")).toBe(true);
  });

  function notionTerminalPage(
    pageId: string, tdnetId: string, status: "uploaded" | "unavailable" | "error", documentUrl = row.documentUrl
  ) {
    return {
      id: pageId,
      properties: {
        "TDnet ID": { rich_text: [{ plain_text: tdnetId }] },
        "IR資料状態": { select: { name: status } },
        "IR資料": { files: status === "uploaded" ? [{ name: "real.pdf" }] : [] },
        "開示表題": { title: [{ plain_text: row.title }] },
        "IR発表日": { date: { start: row.pubdate } },
        "資料": { url: documentUrl },
      },
    };
  }

  describe.each(["unavailable", "error"] as const)("PDF を取れず状態だけ残ったページ (%s)", (status) => {
    async function retry(recover: boolean) {
      const base = vi.mocked(notionRequest).getMockImplementation()!;
      vi.mocked(notionRequest).mockImplementation(async (method, path, body) => path.endsWith("/query")
        ? { results: [notionTerminalPage("existing", row.key, status)], has_more: false } as never
        : base(method, path, body));
      const persisted = vi.fn();
      const classified = vi.fn();
      const { upsertDisclosuresByStock } = await import("./dataset.js");
      const result = await upsertDisclosuresByStock({ service: "without-pdf", tagOptions: [], rows: [row],
        classifyPdf: async (bytes) => ({ sentiment: "unknown", method: null, score: null, text: new TextDecoder().decode(bytes) }),
        onPagePersisted: persisted, onPdfClassified: classified, pendingPdfTextKeys: new Set([row.key]),
        ...(recover ? { recoverPdfTextPages: new Map([[row.key, "existing"]]) } : {}) });
      const writes = vi.mocked(notionRequest).mock.calls.filter(([method, path]) =>
        (method === "POST" && path === "/pages") || (method === "PATCH" && path.startsWith("/pages/")));
      return { result, persisted, classified, writes };
    }

    it.each([true, false])("発行元から取り直し、同じページへ添付して本文を返す (D1の紐づけ=%s)", async (recover) => {
      pageError = null;
      const { result, persisted, classified, writes } = await retry(recover);
      expect(result).toMatchObject({ created: 0, updated: 1, skippedExisting: 0, skippedNoFile: 0, unavailableKeys: [] });
      expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([row.documentUrl]);
      expect(writes.map(([method, path]) => [method, path])).toEqual([["PATCH", "/pages/existing"]]);
      expect(writes[0][2]).toMatchObject({ properties: { IR資料状態: { select: { name: "uploaded" } },
        IR資料: { files: [{ type: "file_upload", file_upload: { id: "upload" } }] } } });
      expect(verifyArchivedAttachments).toHaveBeenCalledTimes(1);
      expect(persisted).toHaveBeenCalledWith(row.key, "existing");
      expect(classified).toHaveBeenCalledWith(row.key, expect.objectContaining({ text: "%PDF-test" }));
    });

    it("取り直しても同じ結果ならページを書き換えず、不在は観測として返す", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: status === "unavailable" ? 404 : 503 })));
      const { result, persisted, classified, writes } = await retry(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ updated: 0, skippedExisting: 0, skippedNoFile: 1, skippedNoFileKeys: [row.key],
        unavailableKeys: status === "unavailable" ? [row.key] : [] });
      expect(writes).toEqual([]);
      expect(persisted).not.toHaveBeenCalled();
      expect(classified).not.toHaveBeenCalled();
    });
  });

  it("前回は一時的な失敗だったページで原本が無いと分かれば、状態だけを書き直す", async () => {
    pageError = null;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => path.endsWith("/query")
      ? { results: [notionTerminalPage("existing", row.key, "error")], has_more: false } as never
      : base(method, path, body));
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({ service: "without-pdf", tagOptions: [], rows: [row] });
    expect(result).toMatchObject({ updated: 1, skippedNoFile: 0, unavailableKeys: [row.key] });
    const patches = vi.mocked(notionRequest).mock.calls.filter(([method, path]) => method === "PATCH" && path === "/pages/existing");
    expect(patches).toHaveLength(1);
    expect(patches[0][2]).toMatchObject({ properties: { IR資料状態: { select: { name: "unavailable" } } } });
    expect((patches[0][2] as { properties: Record<string, unknown> }).properties).not.toHaveProperty("IR資料");
  });

  /** 発行元の URL ごとに中身の違う PDF を返し、作ったページを p1, p2 … と数える。 */
  function stubSeparateDocuments(existing: unknown[]) {
    pageError = null;
    const createdPages: Array<{ url: string; tdnetId: string }> = [];
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) return { results: existing, has_more: false } as never;
      if (method === "POST" && path === "/pages") {
        const { properties } = body as { properties: { 資料: { url: string }; "TDnet ID": { rich_text: Array<{ text: { content: string } }> } } };
        createdPages.push({ url: properties.資料.url, tdnetId: properties["TDnet ID"].rich_text[0].text.content });
        return { id: `p${createdPages.length}` } as never;
      }
      return base(method, path, body);
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) =>
      new Response(`%PDF-${String(url)}`, { headers: { "content-type": "application/pdf" } })));
    const texts = new Map<string, string | null | undefined>();
    const pages = new Map<string, string>();
    return {
      createdPages, texts, pages,
      callbacks: {
        classifyPdf: async (bytes: Uint8Array) =>
          ({ sentiment: "unknown" as const, method: null, score: null, text: new TextDecoder().decode(bytes) }),
        onPagePersisted: (key: string, pageId: string) => { pages.set(key, pageId); },
        onPdfClassified: (key: string, c: { text?: string | null }) => { texts.set(key, c.text); },
      },
    };
  }
  const secondDocument = { ...row, key: "T2", documentUrl: "https://example.test/2.pdf" };

  it("同じ時刻・同じ表題でも PDF の URL が違えば別の文書として、それぞれ保管する", async () => {
    const stub = stubSeparateDocuments([]);
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({
      service: "same-title-same-run", tagOptions: [], rows: [row, secondDocument], ...stub.callbacks,
    });
    expect(result).toMatchObject({ created: 2, skippedExisting: 0 });
    expect(stub.createdPages).toEqual([
      { url: row.documentUrl, tdnetId: "T1" }, { url: secondDocument.documentUrl, tdnetId: "T2" },
    ]);
    expect(stub.pages).toEqual(new Map([["T1", "p1"], ["T2", "p2"]]));
    expect(stub.texts).toEqual(new Map([
      ["T1", `%PDF-${row.documentUrl}`], ["T2", `%PDF-${secondDocument.documentUrl}`],
    ]));
  });

  it("前の回に保管した同じ表題の別の文書へ紐づけず、自分の PDF を保管する", async () => {
    const stub = stubSeparateDocuments([notionTerminalPage("first-page", row.key, "uploaded")]);
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({
      service: "same-title-next-run", tagOptions: [], rows: [secondDocument],
      pendingPdfTextKeys: new Set([secondDocument.key]), ...stub.callbacks,
    });
    expect(result).toMatchObject({ created: 1, skippedExisting: 0 });
    expect(stub.pages).toEqual(new Map([["T2", "p1"]]));
    expect(stub.texts).toEqual(new Map([["T2", `%PDF-${secondDocument.documentUrl}`]]));
  });

  it("別の文書のページを指したまま本文が無い行は、止めずに自分の PDF を保管し直す", async () => {
    const stub = stubSeparateDocuments([notionTerminalPage("first-page", row.key, "uploaded")]);
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({
      service: "same-title-misbound", tagOptions: [], rows: [secondDocument],
      recoverPdfTextPages: new Map([[secondDocument.key, "first-page"]]),
      pendingPdfTextKeys: new Set([secondDocument.key]), ...stub.callbacks,
    });
    expect(result).toMatchObject({ created: 1, skippedExisting: 0 });
    expect(stub.createdPages).toEqual([{ url: secondDocument.documentUrl, tdnetId: "T2" }]);
    expect(stub.pages).toEqual(new Map([["T2", "p1"]]));
    expect(stub.texts).toEqual(new Map([["T2", `%PDF-${secondDocument.documentUrl}`]]));
  });

  it("1回目の処理で既存ページはあるが本文が未保存のまま残り、2回目の再処理で本文が戻る", async () => {
    const pageId = "title-page";
    const classification = { sentiment: "unknown" as const, method: null, score: null, text: "保存済み本文" };
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) {
        return { results: [notionTerminalPage(pageId, "LEGACY", "uploaded")], has_more: false } as never;
      }
      if (method === "GET" && path === `/pages/${pageId}`) {
        return { properties: { "IR資料": { type: "files", files: [
          { name: "real.pdf", type: "file", file: { url: "https://archive.test/real.pdf" } },
        ] } } } as never;
      }
      return base(method, path, body);
    });
    const classifier = vi.fn(async (bytes: Uint8Array) => {
      expect(new TextDecoder().decode(bytes)).toBe("%PDF-test");
      return classification;
    });
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const persisted = vi.fn();
    const firstClassified = vi.fn();
    const first = await upsertDisclosuresByStock({
      service: "title-alias-first",
      tagOptions: [],
      rows: [row],
      classifyPdf: classifier,
      onPagePersisted: persisted,
      onPdfClassified: firstClassified,
    });
    expect(first.skippedExisting).toBe(1);
    expect(first.created).toBe(0);
    expect(persisted).toHaveBeenCalledWith(row.key, pageId);
    expect(firstClassified).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();

    const secondClassified = vi.fn();
    const second = await upsertDisclosuresByStock({
      service: "title-alias-first",
      tagOptions: [],
      rows: [row],
      classifyPdf: classifier,
      onPdfClassified: secondClassified,
      recoverPdfTextPages: new Map([[row.key, pageId]]),
      pendingPdfTextKeys: new Set([row.key]),
    });
    expect(second.skippedExisting).toBe(1);
    expect(second.created).toBe(0);
    expect(secondClassified).toHaveBeenCalledWith(row.key, classification);
    expect(secondClassified).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual(["https://archive.test/real.pdf"]);
    expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.redirect === "manual")).toBe(true);
    expect(uploadFile).not.toHaveBeenCalled();
    expect(vi.mocked(notionRequest).mock.calls.some(([method, path]) =>
      (method === "POST" && path === "/pages") || method === "PATCH")).toBe(false);
  });

  it("D1にページIDが無く本文未保存の表題一致は、同じ回で保管済みPDFから本文が戻る", async () => {
    const pageId = "title-page";
    const classification = { sentiment: "positive" as const, method: "rule_v1", score: 1, text: "同じ回の本文" };
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) {
        return { results: [notionTerminalPage(pageId, "LEGACY", "uploaded")], has_more: false } as never;
      }
      if (method === "GET" && path === `/pages/${pageId}`) {
        return { properties: { "IR資料": { type: "files", files: [
          { name: "real.pdf", type: "file", file: { url: "https://archive.test/same-run.pdf" } },
        ] } } } as never;
      }
      return base(method, path, body);
    });
    const classifier = vi.fn(async (bytes: Uint8Array) => {
      expect(new TextDecoder().decode(bytes)).toBe("%PDF-test");
      return classification;
    });
    const persisted = vi.fn();
    const classified = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({
      service: "title-alias-same-run",
      tagOptions: [],
      rows: [row],
      classifyPdf: classifier,
      onPagePersisted: persisted,
      onPdfClassified: classified,
      pendingPdfTextKeys: new Set([row.key]),
    });
    expect(result.skippedExisting).toBe(1);
    expect(result.created).toBe(0);
    expect(persisted).toHaveBeenCalledWith(row.key, pageId);
    expect(classified).toHaveBeenCalledWith(row.key, classification);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual(["https://archive.test/same-run.pdf"]);
    expect(uploadFile).not.toHaveBeenCalled();
    expect(vi.mocked(notionRequest).mock.calls.some(([method, path]) => method === "POST" && path === "/pages")).toBe(false);
  });

  it("TDnet IDが一致する既存終端も、ページIDが無く本文未保存なら同じ回で本文が戻る", async () => {
    const pageId = "keyed-page";
    const classification = { sentiment: "unknown" as const, method: null, score: null, text: "ID一致の本文" };
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) {
        return { results: [notionTerminalPage(pageId, row.key, "uploaded")], has_more: false } as never;
      }
      if (method === "GET" && path === `/pages/${pageId}`) {
        return { properties: { "IR資料": { type: "files", files: [
          { name: "real.pdf", type: "file", file: { url: "https://archive.test/keyed.pdf" } },
        ] } } } as never;
      }
      return base(method, path, body);
    });
    const classified = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({
      service: "keyed-same-run",
      tagOptions: [],
      rows: [row],
      classifyPdf: vi.fn(async () => classification),
      onPdfClassified: classified,
      pendingPdfTextKeys: new Set([row.key]),
    });
    expect(result.skippedExisting).toBe(1);
    expect(classified).toHaveBeenCalledWith(row.key, classification);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual(["https://archive.test/keyed.pdf"]);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it.each([["同じTDnet ID", row.key], ["同じ原本で別のTDnet ID", "LEGACY"]])("同じ開示のページが2つあれば、D1が指すほうから本文を戻す (%s)", async (_label, tdnetId) => {
    const classification = { sentiment: "unknown" as const, method: null, score: null, text: "D1が指すページの本文" };
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) {
        return { results: [notionTerminalPage("pointed-page", tdnetId, "uploaded"), notionTerminalPage("twin-page", tdnetId, "uploaded")], has_more: false } as never;
      }
      if (method === "GET" && path === "/pages/pointed-page") {
        return { properties: { "IR資料": { type: "files", files: [
          { name: "real.pdf", type: "file", file: { url: "https://archive.test/pointed.pdf" } },
        ] } } } as never;
      }
      return base(method, path, body);
    });
    const classified = vi.fn(), persisted = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({
      service: `twin-pages-${tdnetId}`,
      tagOptions: [],
      rows: [row],
      classifyPdf: vi.fn(async () => classification),
      onPdfClassified: classified,
      onPagePersisted: persisted,
      recoverPdfTextPages: new Map([[row.key, "pointed-page"]]),
      pendingPdfTextKeys: new Set([row.key]),
    });
    expect(result.skippedExisting).toBe(1);
    expect(classified).toHaveBeenCalledWith(row.key, classification);
    expect(persisted).toHaveBeenCalledWith(row.key, "pointed-page");
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual(["https://archive.test/pointed.pdf"]);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it("表題一致でも回復対象と別ページなら上流取得へ進まず停止する", async () => {
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) {
        return { results: [notionTerminalPage("title-page", "LEGACY", "uploaded")], has_more: false } as never;
      }
      return base(method, path, body);
    });
    const classified = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    await expect(upsertDisclosuresByStock({
      service: "title-alias-mismatch",
      tagOptions: [],
      rows: [row],
      classifyPdf: vi.fn(),
      onPdfClassified: classified,
      recoverPdfTextPages: new Map([[row.key, "other-page"]]),
      pendingPdfTextKeys: new Set([row.key]),
    })).rejects.toThrow("ir_pdf_recovery_source_unqualified");
    expect(fetch).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(classified).not.toHaveBeenCalled();
    expect(vi.mocked(notionRequest).mock.calls.some(([method, path]) =>
      (method === "POST" && path === "/pages") || method === "PATCH")).toBe(false);
  });

  it("表題一致の原本なし終端は本文を作らず発行元を取りに行かない", async () => {
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (path.endsWith("/query")) {
        return { results: [notionTerminalPage("title-page", "LEGACY", "unavailable")], has_more: false } as never;
      }
      return base(method, path, body);
    });
    const persisted = vi.fn();
    const classified = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({
      service: "title-alias-unavailable",
      tagOptions: [],
      rows: [row],
      classifyPdf: vi.fn(),
      onPagePersisted: persisted,
      onPdfClassified: classified,
      pendingPdfTextKeys: new Set([row.key]),
    });
    expect(result.skippedExisting).toBe(1);
    expect(persisted).toHaveBeenCalledWith(row.key, "title-page");
    expect(classified).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it("既知の PDF 不在は明示 skippedNoFile で保持する", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({ service: "test", tagOptions: [], rows: [row] });
    expect(result.skippedNoFile).toBe(1);
    expect(result.created).toBe(0);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it.each([false, true])("同じ公式 PDF 名の JPX 原本は添付と来歴のfresh読戻し後だけ確定する (%s)", async (mismatch) => {
    pageError = null;
    const tdnet = "https://release.tdnet.info/inbs/140120260810517386.pdf";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(
      Object.defineProperty(new Response("", {status: 404}), "url", {value: tdnet}))
      .mockResolvedValueOnce(Object.defineProperty(new Response("%PDF-test"), "url", {
        value: "https://www2.jpx.co.jp/disc/10010/140120260810517386.pdf"})));
    const persisted = vi.fn();
    let storedOrigin = "";
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (method === "POST" && path === "/pages") {
        const properties = (body as {properties: {IR取得来歴: {rich_text: Array<{text: {content: string}}>}; 資料: {url: string}}}).properties;
        storedOrigin = properties.IR取得来歴.rich_text[0].text.content;
        expect(properties.資料.url).toBe(row.documentUrl);
      }
      if (method === "GET" && path === "/pages/written") {
        expect(persisted).not.toHaveBeenCalled();
        return {properties: {IR取得来歴: {type: "rich_text", rich_text: [{plain_text: mismatch ? "{}" : storedOrigin}]}}} as never;
      }
      return base(method, path, body);
    });
    vi.mocked(verifyArchivedAttachments).mockImplementationOnce(async (_page, files) => {
      expect(new TextDecoder().decode(files[0].bytes)).toBe("%PDF-test");
      expect(persisted).not.toHaveBeenCalled();
    });
    const {upsertDisclosuresByStock} = await import("./dataset.js");
    const pending = upsertDisclosuresByStock({service: "test", tagOptions: [], rows: [{...row, key: "1274696"}], onPagePersisted: persisted});
    if (mismatch) {
      await expect(pending).rejects.toThrow("archive_provenance_readback_mismatch");
      expect(persisted).not.toHaveBeenCalled();
    } else {
      expect((await pending).created).toBe(1);
      expect(persisted).toHaveBeenCalledWith("1274696", "written");
    }
    const origin = JSON.parse(storedOrigin);
    expect(origin).toMatchObject({schema: "ir-pdf-archive-provenance-v1", catalogId: "1274696", companyCode: "10010",
      source: "jpx", sourceUrl: "https://www2.jpx.co.jp/disc/10010/140120260810517386.pdf",
      officialDocumentId: "140120260810517386", publishedAt: row.pubdate, pdfBytes: 9});
    expect(origin.pdfSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isFinite(Date.parse(origin.retrievedAt))).toBe(true);
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(verifyArchivedAttachments).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[1][0]).toBe("https://www2.jpx.co.jp/disc/10010/140120260810517386.pdf");
  });

  it("既知の容量上限は未添付として保持する", async () => {
    vi.mocked(uploadFile).mockRejectedValueOnce(new NotionFileTooLargeError("test.pdf", 2, 1));
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({ service: "test", tagOptions: [], rows: [row] });
    expect(result.skippedNoFile).toBe(1);
    expect(result.created).toBe(0);
  });

  it("既存 primary の20MB超PDFは従来のupload容量判定へ渡す", async () => {
    pageError = null;
    const bytes = new Uint8Array(20_000_001);
    bytes.set(new TextEncoder().encode("%PDF-"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const result = await upsertDisclosuresByStock({ service: "test", tagOptions: [], rows: [row] });
    expect(result.created).toBe(1);
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(vi.mocked(uploadFile).mock.calls[0][0].bytes.byteLength).toBe(bytes.byteLength);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("入力が新しくても、公開が古い開示から取得する", async () => {
    pageError = null;
    const older = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const newer = new Date(Date.now() - 86_400_000).toISOString();
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (method === "GET" && path.startsWith("/blocks/")) {
        return {
          results: [
            { id: "child-a", type: "child_database", child_database: { title: "適時開示｜1001" } },
            { id: "child-b", type: "child_database", child_database: { title: "適時開示｜1002" } },
          ],
          has_more: false,
        } as never;
      }
      return base(method, path, body);
    });
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    await upsertDisclosuresByStock({
      service: "order-test",
      tagOptions: [],
      rows: [
        { ...row, key: "NEW", ticker: "1001", pubdate: newer, title: "新しい開示", documentUrl: "https://example.test/new.pdf" },
        { ...row, key: "OLD", ticker: "1002", pubdate: older, title: "古い開示", documentUrl: "https://example.test/old.pdf" },
      ],
    });
    expect(vi.mocked(fetch).mock.calls.map((call) => String(call[0]))).toEqual([
      "https://example.test/old.pdf",
      "https://example.test/new.pdf",
    ]);
  });

  it("予算切れの残りは件数と tdnetId を残し、未取得の行を unavailable にしない", async () => {
    const older = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const newer = new Date(Date.now() - 86_400_000).toISOString();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { upsertDisclosuresByStock } = await import("./dataset.js");
      const result = await upsertDisclosuresByStock({
        service: "deadline-test",
        tagOptions: [],
        deadlineMs: 0,
        rows: [
          { ...row, key: "NEW", pubdate: newer, title: "新しい開示" },
          { ...row, key: "OLD", pubdate: older, title: "古い開示" },
        ],
      });
      expect(result.reachedDeadline).toBe(true);
      expect(result.deadlineRemainderKeys).toEqual(["OLD", "NEW"]);
      expect(result.created).toBe(0);
      expect(result.skippedNoFile).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
      expect(queryUniqueRow).not.toHaveBeenCalled();
      const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).toContain("[INC-20261008-kabulab_tool_cloudflare-ir-pdf-502] deadline-remainder count=2");
      expect(logged).toContain("tdnetIds=OLD,NEW");
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["session", "second-source", "received-pdf"])("%s待機中のsoft到達では新sourceを止め、受信済PDFだけ閉鎖する", async (phase) => {
    pageError = null;
    const deadline = Date.now() + 10_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline - 1);
    const persisted = vi.fn();
    try {
      if (phase === "session") {
        const base = vi.mocked(queryUniqueRow).getMockImplementation()!;
        vi.mocked(queryUniqueRow).mockImplementationOnce(async (...args) => {
          clock.mockReturnValue(deadline);
          return base(...args);
        });
      } else {
        vi.stubGlobal("fetch", vi.fn(async () => {
          clock.mockReturnValue(deadline);
          return phase === "received-pdf" ? new Response("%PDF-test") :
            new Response("", { status: 404, headers: { } });
        }));
      }
      const { upsertDisclosuresByStock } = await import("./dataset.js");
      const result = await upsertDisclosuresByStock({ service: "source-deadline-test", tagOptions: [], deadlineMs: deadline,
        rows: [{ ...row, documentUrl: "https://www.release.tdnet.info/inbs/140120260810517386.pdf" }, { ...row, key: "T2" }],
        onPagePersisted: persisted });
      expect(result.reachedDeadline).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(phase === "session" ? 0 : 1);
      expect(result.created).toBe(phase === "received-pdf" ? 1 : 0);
      expect(result.skippedNoFile).toBe(0);
      expect(result.deadlineRemainderKeys).toEqual(phase === "received-pdf" ? ["T2"] : ["T1", "T2"]);
      expect(uploadFile).toHaveBeenCalledTimes(phase === "received-pdf" ? 1 : 0);
      expect(verifyArchivedAttachments).toHaveBeenCalledTimes(phase === "received-pdf" ? 1 : 0);
      expect(persisted).toHaveBeenCalledTimes(phase === "received-pdf" ? 1 : 0);
    } finally {
      clock.mockRestore();
    }
  });

  it("31日を超えても取得を試み、404 の tdnetId を記録する", async () => {
    const pubdate = new Date(Date.now() - 32 * 86_400_000).toISOString();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { upsertDisclosuresByStock } = await import("./dataset.js");
      const result = await upsertDisclosuresByStock({
        service: "purge-test",
        tagOptions: [],
        rows: [{ ...row, key: "OLD404", pubdate, title: "32日前の開示" }],
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(result.skippedNoFile).toBe(1);
      expect(result.skippedNoFileKeys).toEqual(["OLD404"]);
      expect(result.unavailableKeys).toEqual(["OLD404"]);
      expect(result.created).toBe(0);
      const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).toContain("[INC-20261008-kabulab_tool_cloudflare-ir-pdf-502] skippedNoFile count=1");
      expect(logged).toContain("tdnetIds=OLD404");
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["match", "bytes", "provenance"])("保管ページのGETは1回で全bytes・SHA・来歴を検査する (%s)", async (mode) => {
    pageError = null;
    const pdf = new TextEncoder().encode("%PDF-test");
    const tdnet = "https://release.tdnet.info/inbs/140120260810517386.pdf";
    const jpx = "https://www2.jpx.co.jp/disc/10010/140120260810517386.pdf";
    const actual = await vi.importActual<typeof import("./readback.js")>("./readback.js");
    vi.mocked(verifyArchivedAttachments).mockImplementation(actual.verifyArchivedAttachments);
    const started = Date.now();
    let storedOrigin = "";
    let storedName = "";
    const base = vi.mocked(notionRequest).getMockImplementation()!;
    vi.mocked(notionRequest).mockImplementation(async (method, path, body) => {
      if (method === "POST" && path === "/pages") {
        const properties = (body as { properties: {
          IR取得来歴: { rich_text: Array<{ text: { content: string } }> };
          IR資料: { files: Array<{ name: string }> };
        } }).properties;
        storedOrigin = properties.IR取得来歴.rich_text[0].text.content;
        storedName = properties.IR資料.files[0].name;
        return { id: "written" } as never;
      }
      if (method === "GET" && path === "/pages/written") {
        return { properties: {
          IR資料: { type: "files", files: [{ name: storedName, type: "file", file: { url: "https://file.notion.so/saved.pdf" } }] },
          IR取得来歴: { type: "rich_text", rich_text: [{ plain_text: mode === "provenance" ? "{}" : storedOrigin }] },
        } } as never;
      }
      return base(method, path, body);
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const target = String(url);
      if (target === tdnet) return Object.defineProperty(new Response("", { status: 404 }), "url", { value: tdnet });
      if (target === jpx) return Object.defineProperty(new Response(pdf), "url", { value: jpx });
      if (target === "https://file.notion.so/saved.pdf") {
        return new Response(mode === "bytes" ? new TextEncoder().encode("%PDF-DIFF") : pdf);
      }
      throw new Error(`unexpected fetch ${target}`);
    }));
    const persisted = vi.fn();
    const { upsertDisclosuresByStock } = await import("./dataset.js");
    const pending = upsertDisclosuresByStock({
      service: "shared-get", tagOptions: [], rows: [{
        ...row, key: "1274696", documentUrl: tdnet,
      }], onPagePersisted: persisted,
    });
    if (mode === "match") {
      expect((await pending).created).toBe(1);
      expect(persisted).toHaveBeenCalledWith("1274696", "written");
    } else if (mode === "bytes") {
      await expect(pending).rejects.toThrow(/SHA256|readback/);
      expect(persisted).not.toHaveBeenCalled();
    } else {
      await expect(pending).rejects.toThrow("archive_provenance_readback_mismatch");
      expect(persisted).not.toHaveBeenCalled();
    }
    const pageGets = vi.mocked(notionRequest).mock.calls.filter(([method, path]) => method === "GET" && path === "/pages/written");
    expect(pageGets).toHaveLength(1);
    const archiveGets = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("file.notion.so"));
    expect(archiveGets.length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(0);
  });
});
