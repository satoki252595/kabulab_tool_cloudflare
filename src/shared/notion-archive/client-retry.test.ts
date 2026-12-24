/**
 * Notion クライアントのリトライ方針のテスト (公式 /reference/request-limits 準拠)。
 *
 * - 429 (rate_limited) と 529 (service_overload) は Retry-After を尊重して再試行
 * - 真正 Notion エラー JSON の 4xx は恒久扱いで即 throw (1 コールのみ)
 * - 再試行の待ち時間そのものは測らない (Retry-After: 0 で即時化)。
 *   ペーシング待ちは Date.now を進めて消す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("notion-archive client retry", () => {
  const ORIG_ENV = { ...process.env };
  let originalFetch: typeof globalThis.fetch;
  let originalNow: typeof Date.now;
  let fetchCount: number;
  let script: Array<{ status: number; retryAfter?: string; body?: unknown; throwMsg?: string }>;

  const mockResponse = (entry: {
    status: number;
    retryAfter?: string;
    body?: unknown;
  }): Response => {
    const headers = new Headers();
    if (entry.retryAfter !== undefined) {
      headers.set("Retry-After", entry.retryAfter);
    }
    const text =
      entry.body === undefined ? "" : JSON.stringify(entry.body);
    return {
      ok: entry.status >= 200 && entry.status < 300,
      status: entry.status,
      headers,
      json: async () => (entry.body === undefined ? {} : entry.body),
      text: async () => text,
    } as Response;
  };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalNow = Date.now;
    fetchCount = 0;
    script = [];
    process.env.NOTION_TOKEN = "dummy-token";
    let t = 1_000_000;
    Date.now = (() => (t += 10_000)) as typeof Date.now;
    globalThis.fetch = (async () => {
      fetchCount++;
      const entry = script.shift();
      if (!entry) throw new Error("テスト: 応答スクリプト枯渇");
      if (entry.throwMsg !== undefined) throw new Error(entry.throwMsg);
      return mockResponse(entry);
    }) as typeof fetch;
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    process.env = { ...ORIG_ENV };
    vi.clearAllMocks();
    vi.resetModules();
  });

  const load = () => import("./client.js");

  it("529 は Retry-After を尊重して再試行し成功する", async () => {
    script = [
      { status: 529, retryAfter: "0" },
      { status: 529, retryAfter: "0" },
      { status: 200, body: { ok: true } },
    ];
    const { notionRequest } = await load();
    const got = await notionRequest<{ ok: boolean }>("GET", "/v1/test");
    expect(got).toEqual({ ok: true });
    expect(fetchCount).toBe(3);
  });

  it("529 が続くと 7 回投げて 529 を明記して throw", async () => {
    script = Array.from({ length: 7 }, () => ({
      status: 529,
      retryAfter: "0",
    }));
    const { notionRequest } = await load();
    await expect(notionRequest("GET", "/v1/test")).rejects.toThrow(
      "再試行後も 529"
    );
    expect(fetchCount).toBe(7);
  });

  it("429 は従来通り再試行する", async () => {
    script = [
      { status: 429, retryAfter: "0" },
      { status: 200, body: { ok: true } },
    ];
    const { notionRequest } = await load();
    const got = await notionRequest<{ ok: boolean }>("GET", "/v1/test");
    expect(got).toEqual({ ok: true });
    expect(fetchCount).toBe(2);
  });

  it("真正 Notion エラー JSON の 4xx は即 throw (再試行しない)", async () => {
    script = [
      {
        status: 400,
        body: { object: "error", code: "validation_error", message: "bad" },
      },
    ];
    const { notionRequest } = await load();
    await expect(notionRequest("GET", "/v1/test")).rejects.toThrow(
      "validation_error"
    );
    expect(fetchCount).toBe(1);
  });

  it("GET の 500 は再試行する (既存維持)", async () => {
    script = [
      { status: 500 },
      { status: 200, body: { ok: true } },
    ];
    const { notionRequest } = await load();
    const got = await notionRequest<{ ok: boolean }>("GET", "/v1/test");
    expect(got).toEqual({ ok: true });
    expect(fetchCount).toBe(2);
  });

  it("POST /pages の 500 は結果不明のため再送しない (1 コール)", async () => {
    script = [{ status: 500 }];
    const { notionRequest } = await load();
    await expect(notionRequest("POST", "/pages", {})).rejects.toThrow(
      "結果不明のため再送しません"
    );
    expect(fetchCount).toBe(1);
  });

  it("POST /pages の 529 は結果不明のため再送しない (1 コール)", async () => {
    script = [{ status: 529, retryAfter: "0" }];
    const { notionRequest } = await load();
    await expect(notionRequest("POST", "/pages", {})).rejects.toThrow(
      "結果不明のため再送しません"
    );
    expect(fetchCount).toBe(1);
  });

  it("POST /pages の network 例外は結果不明のため再送しない (1 コール)", async () => {
    script = [{ status: 0, throwMsg: "fetch failed" }];
    const { notionRequest } = await load();
    await expect(notionRequest("POST", "/pages", {})).rejects.toThrow(
      "結果不明のため再送しません"
    );
    expect(fetchCount).toBe(1);
  });

  it.each([["POST", "/pages"], ["POST", "/databases"], ["PATCH", "/pages/existing"]] as const)("%s %s の成功応答がJSON不正なら型付きの結果不明で再送しない", async (method, path) => {
    globalThis.fetch = async () => {
      fetchCount++;
      return new Response("{", { status: 200 });
    };
    const { notionRequest, NotionUnknownResultError } = await load();
    await expect(notionRequest(method, path, {})).rejects.toThrow(NotionUnknownResultError);
    expect(fetchCount).toBe(1);
  });

  it("POST /pages の明示 429 は拒否 (未作成確定) のため再送可", async () => {
    script = [
      { status: 429, retryAfter: "0" },
      { status: 200, body: { id: "new-page" } },
    ];
    const { notionRequest } = await load();
    const got = await notionRequest<{ id: string }>("POST", "/pages", {});
    expect(got).toEqual({ id: "new-page" });
    expect(fetchCount).toBe(2);
  });

  it("POST /databases の 500 は結果不明のため再送しない (1 コール)", async () => {
    script = [{ status: 500 }];
    const { notionRequest } = await load();
    await expect(notionRequest("POST", "/databases", {})).rejects.toThrow(
      "結果不明のため再送しません"
    );
    expect(fetchCount).toBe(1);
  });

  it("POST /databases の 529 は結果不明のため再送しない (1 コール)", async () => {
    script = [{ status: 529, retryAfter: "0" }];
    const { notionRequest } = await load();
    await expect(notionRequest("POST", "/databases", {})).rejects.toThrow(
      "結果不明のため再送しません"
    );
    expect(fetchCount).toBe(1);
  });

  it("POST /databases の network 例外は型付きエラーで再送しない (1 コール)", async () => {
    script = [{ status: 0, throwMsg: "fetch failed" }];
    const { notionRequest, NotionUnknownResultError } = await load();
    await expect(notionRequest("POST", "/databases", {})).rejects.toThrow(
      NotionUnknownResultError
    );
    expect(fetchCount).toBe(1);
  });

  it("POST /databases の明示 429 は拒否 (未作成確定) のため再送可", async () => {
    script = [
      { status: 429, retryAfter: "0" },
      { status: 200, body: { id: "new-db" } },
    ];
    const { notionRequest } = await load();
    const got = await notionRequest<{ id: string }>("POST", "/databases", {});
    expect(got).toEqual({ id: "new-db" });
    expect(fetchCount).toBe(2);
  });

  it("POST /pages の明示 429 は拒否 (未作成確定) のため再送可", async () => {
    script = [
      { status: 429, retryAfter: "0" },
      { status: 200, body: { id: "new-page" } },
    ];
    const { notionRequest } = await load();
    const got = await notionRequest<{ id: string }>("POST", "/pages", {});
    expect(got).toEqual({ id: "new-page" });
    expect(fetchCount).toBe(2);
  });

  it("POST /databases/{id}/query の 500 は読取のため再試行する", async () => {
    const page = { results: [], has_more: false, next_cursor: null };
    script = [{ status: 500 }, { status: 200, body: page }];
    const { notionRequest } = await load();
    const got = await notionRequest<{ results: unknown[] }>(
      "POST",
      "/databases/abc/query",
      {}
    );
    expect(got).toEqual(page);
    expect(fetchCount).toBe(2);
  });

  it.each([
    { status: 0, throwMsg: "fetch failed" },
    { status: 500 },
    { status: 529, retryAfter: "0" },
  ])("singleAttempt PATCHの結果不明は再送しない: %j", async (response) => {
    script = [response];
    const { notionRequest, NotionUnknownResultError } = await load();
    await expect(notionRequest("PATCH", "/pages/old", { archived: true }, { singleAttempt: true }))
      .rejects.toBeInstanceOf(NotionUnknownResultError);
    expect(fetchCount).toBe(1);
  });

  it("singleAttempt PATCHの明示429も追加送信せず、未実行と分かる型で返す", async () => {
    script = [{ status: 429, retryAfter: "0" }];
    const { notionRequest, NotionRejectedError } = await load();
    const failure = notionRequest("PATCH", "/pages/old", { archived: true }, { singleAttempt: true });
    await expect(failure).rejects.toBeInstanceOf(NotionRejectedError);
    await expect(failure).rejects.toThrow("429 で拒否");
    expect(fetchCount).toBe(1);
  });

  it("resendRejectedなら明示429だけを送り直す", async () => {
    script = [{ status: 429, retryAfter: "0" }, { status: 429, retryAfter: "0" }, { status: 200, body: { id: "old" } }];
    const { notionRequest } = await load();
    await expect(notionRequest("PATCH", "/pages/old", { archived: true }, { singleAttempt: true, resendRejected: true }))
      .resolves.toEqual({ id: "old" });
    expect(fetchCount).toBe(3);
  });

  it.each([
    { status: 0, throwMsg: "fetch failed" },
    { status: 500 },
    { status: 529, retryAfter: "0" },
  ])("resendRejectedでも結果不明は再送しない: %j", async (response) => {
    script = [{ status: 429, retryAfter: "0" }, response];
    const { notionRequest, NotionUnknownResultError } = await load();
    await expect(notionRequest("PATCH", "/pages/old", { archived: true }, { singleAttempt: true, resendRejected: true }))
      .rejects.toBeInstanceOf(NotionUnknownResultError);
    expect(fetchCount).toBe(2);
  });

  it.each([
    [429, true],
    [529, false],
  ])("%iが続いて尽きたとき、未実行の型にするのは429だけ", async (status, rejected) => {
    script = Array.from({ length: 7 }, () => ({ status, retryAfter: "0" }));
    const { notionRequest, NotionRejectedError } = await load();
    const error = await notionRequest("GET", "/pages/old").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof NotionRejectedError).toBe(rejected);
    expect(fetchCount).toBe(7);
  });

});
