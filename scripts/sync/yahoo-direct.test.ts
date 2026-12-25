import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createFinmathD1, type FinmathD1 } from "../../services/financial-math/src/tests/helpers/finmath-d1.js";
vi.mock("../../src/shared/yahoo/client.js", async original => ({
  ...await original<typeof import("../../src/shared/yahoo/client.js")>(), yahooFetchDirect: vi.fn(),
}));
import { fetchChart, fetchStockRawData, YahooRateLimitError, yahooFetchDirect } from "../../src/shared/yahoo/client.js";
import { YahooSharedCooldownError, YAHOO_COOLDOWN_SELECT, YAHOO_COOLDOWN_UPSERT } from "../../src/shared/yahoo/shared-cooldown.js";
import { ingestProxyRoute } from "../../src/routes/ingest-proxy.js";
import { createStockYahooDirectTransport } from "./yahoo-direct.js";
import { installStockSyncDeadline } from "../../src/shared/stock-sync-window.js";

const now = Date.parse("2026-10-14T09:00:00Z"), target = "https://query1.finance.yahoo.com/v8/finance/chart/7203.T";
const COOLDOWN_READ_DIAG_TAG = "[INC-20261029-kabulab_tool_cloudflare-yahoo-cooldown-read-fail]";

function cooldownReadDiag(log: { mock: { calls: unknown[][] } }, lines = 1): Record<string, unknown> {
  expect(log.mock.calls).toHaveLength(lines);
  const line = String(log.mock.calls.at(-1)?.[0]);
  expect(line.startsWith(`${COOLDOWN_READ_DIAG_TAG} `)).toBe(true);
  expect(line).not.toMatch(/\r|\n/);
  const detail: unknown = JSON.parse(line.slice(COOLDOWN_READ_DIAG_TAG.length + 1));
  if (typeof detail !== "object" || detail === null || Array.isArray(detail)) throw new Error("diag is not an object");
  return detail as Record<string, unknown>;
}
/** 読み直しの待ち時間 (2秒・10秒) だけを早送りする。 */
async function skipWaits<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const settled = run().then((value) => () => value, (error: unknown) => () => { throw error; });
    await vi.runAllTimersAsync();
    return (await settled)();
  } finally { vi.useRealTimers(); }
}
let d1: FinmathD1;
const direct = vi.mocked(yahooFetchDirect);
let requests: Array<{ sql: string; params: number[] }>;
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  for (const key of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "D1_DATABASE_ID", "CRON_SECRET"]) vi.stubEnv(key, "protocol-test-only");
  vi.stubEnv("YAHOO_PROXY_BASE", "https://proxy.test.invalid");
  d1 = createFinmathD1(readFileSync(new URL("../../drizzle/d1/0033_yahoo_proxy_cooldown.sql", import.meta.url), "utf8"));
  requests = [];
  direct.mockReset();
  vi.stubGlobal("fetch", vi.fn(async (input, init) => {
    expect(String(input)).toBe("https://api.cloudflare.com/client/v4/accounts/protocol-test-only/d1/database/protocol-test-only/query");
    const q = JSON.parse(String(init?.body)); requests.push(q);
    const statement = d1.sqlite.prepare(q.sql);
    const results = q.sql.startsWith("SELECT") ? statement.all(...q.params) : [];
    const changes = q.sql.startsWith("SELECT") ? 0 : Number(statement.run(...q.params).changes);
    return Response.json({ success: true, result: [{ success: true, results, meta: { changes } }] });
  }));
});
afterEach(() => { d1.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("Actions株式の明示direct transport", () => {
  it("現在の共有停止を読み、Yahooもproxyも取得しない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    d1.sqlite.prepare("UPDATE yahoo_proxy_cooldown SET retry_at_ms=?,upstream_status=503").run(now + 120_000);
    const response = await createStockYahooDirectTransport()(target);
    expect(response.status).toBe(503);
    expect(response.headers.get("X-Kabulab-Yahoo-Cooldown")).toBe("active");
    expect(response.headers.get("X-Kabulab-Yahoo-Status")).toBeNull();
    expect(direct).not.toHaveBeenCalled(); expect(requests).toEqual([{ sql: YAHOO_COOLDOWN_SELECT, params: [] }]);
    await expect(fetchChart("7203", "5y", { transport: createStockYahooDirectTransport() }))
      .rejects.toThrow("source=shared-cooldown");
    expect(direct).not.toHaveBeenCalled();
    expect(log.mock.calls.some((call) => String(call[0]).startsWith(COOLDOWN_READ_DIAG_TAG))).toBe(false);
  });

  it.each([
    ["missing", "row-missing", "Yahoo cooldown row missing", 200],
    ["malformed", "row-invalid", "Yahoo shared cooldown row is missing or invalid", 200],
    ["unknown", "exception", "private SQL/token must not escape", undefined],
  ] as const)("共有read %sは専用typed STOP・Yahoo0のまま、計測行に失敗種別を残す", async (fault, kind, message, httpStatus) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    if (fault === "missing") d1.sqlite.exec("DELETE FROM yahoo_proxy_cooldown");
    if (fault === "malformed") { d1.sqlite.exec("PRAGMA ignore_check_constraints=ON"); d1.sqlite.exec("UPDATE yahoo_proxy_cooldown SET retry_at_ms=-1"); }
    if (fault === "unknown") vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("private SQL/token must not escape")));
    const error = await skipWaits(() => createStockYahooDirectTransport()(target).then(() => undefined, (caught: unknown) => caught));
    expect(error).toEqual(new YahooSharedCooldownError());
    expect(error).toBeInstanceOf(YahooSharedCooldownError);
    expect(error).not.toHaveProperty("cause");
    expect(direct).not.toHaveBeenCalled();
    // 応答を受け取る前の通信断だけ3回まで読む。行の欠損・不正は1回で止める。
    const attempts = fault === "unknown" ? 3 : 1;
    const detail = cooldownReadDiag(log, attempts);
    expect(detail.kind).toBe(kind);
    expect(detail.error_name).toBe("Error");
    expect(detail.error_message).toBe(message);
    expect(detail.attempt).toBe(attempts);
    expect(detail.elapsed_ms).toEqual(expect.any(Number));
    expect(detail.http_status).toBe(httpStatus);
    expect(detail.cause_name).toBeUndefined();
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).not.toContain("protocol-test-only");
    expect(line).not.toContain("Bearer");
    expect(line).not.toContain("api.cloudflare.com");
    expect(line).not.toContain("Authorization");
  });

  it.each([429, 503])("同じD1行へ%s停止を保存し、Chartの全原文capture後にtyped停止する", async status => {
    const onRaw = vi.fn();
    const source = new Response("unaltered source bytes", { status, headers: { "Retry-After": "120", "Set-Cookie": "private-test-cookie" } });
    Object.defineProperty(source, "url", { value: target + "?crumb=protocol-test-only" });
    direct.mockResolvedValue(source);
    await expect(fetchChart("7203", "5y", { transport: createStockYahooDirectTransport(), onRaw }))
      .rejects.toMatchObject({ name: "YahooRateLimitError", status, retryAtMs: now + 120_000 });
    expect(new TextDecoder().decode(onRaw.mock.calls[0][0].bytes)).toBe("unaltered source bytes");
    expect(onRaw.mock.calls[0][0].url).toBe(target + "?crumb=[redacted]");
    expect(d1.sqlite.prepare("SELECT * FROM yahoo_proxy_cooldown").get()).toEqual({ id: 1, retry_at_ms: now + 120_000, upstream_status: status });
    const proxy = await ingestProxyRoute.request("https://proxy.test.invalid/yahoo?u=" + encodeURIComponent(target),
      { headers: { Authorization: "Bearer protocol-test-only" } }, { DB: d1.binding });
    expect(proxy.status).toBe(status); expect(direct).toHaveBeenCalledTimes(1); // 別hostも同じ行で停止。
    expect(requests.map(q => q.sql)).toEqual([YAHOO_COOLDOWN_SELECT, YAHOO_COOLDOWN_UPSERT]);
  });

  it("authの既知絶対期限を延長せず保存し、短い遅着期限で既存長期停止を縮めない", async () => {
    const error = new YahooRateLimitError(429, 1000, now + 1000, "auth-crumb");
    direct.mockImplementation(async () => {
      d1.sqlite.prepare("UPDATE yahoo_proxy_cooldown SET retry_at_ms=?,upstream_status=503").run(now + 3600_000);
      throw error;
    });
    await expect(createStockYahooDirectTransport()(target)).rejects.toBe(error);
    expect(requests[1].params).toEqual([now + 1000, 429]);
    expect(d1.sqlite.prepare("SELECT retry_at_ms,upstream_status FROM yahoo_proxy_cooldown").get())
      .toEqual({ retry_at_ms: now + 3600_000, upstream_status: 503 });
  });

  it.each([429, 503])("停止保存unknownでも元%s本文をcaptureし、markerと固定logの後STOPする", async status => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {}), onRaw = vi.fn();
    direct.mockImplementation(async () => {
      d1.sqlite.exec("DELETE FROM yahoo_proxy_cooldown"); // preflight後の行消失。再seedしない。
      return new Response("source preserved after unknown persist", { status });
    });
    await expect(fetchChart("7203", "5y", { transport: createStockYahooDirectTransport(), onRaw }))
      .rejects.toMatchObject({ name: "YahooRateLimitError", status });
    expect(new TextDecoder().decode(onRaw.mock.calls[0][0].bytes)).toBe("source preserved after unknown persist");
    expect(onRaw.mock.calls[0][0].headers.cooldown).toBe("persist-failed");
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({ event: "yahoo_stock_direct_cooldown_failed", operation: "persist", globalCooldownGuaranteed: false });
    expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM yahoo_proxy_cooldown").get()).toEqual({ n: 0 });
  });

  it("D1待機後のsource期限で止まり、別transportへ切り替えない", async () => {
    const before = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error("source deadline"); });
    await expect(createStockYahooDirectTransport()(target, before)).rejects.toThrow("source deadline");
    expect(direct).not.toHaveBeenCalled(); expect(requests).toHaveLength(1);
  });

  it("Chartの共有DB不明でQuoteSummaryのD1再IOも送らない", async () => {
    const native = vi.fn().mockRejectedValue(new Error("D1 result unknown"));
    vi.stubGlobal("fetch", native);
    await expect(skipWaits(() => fetchStockRawData("7203", "5y", { transport: createStockYahooDirectTransport() })))
      .rejects.toBeInstanceOf(YahooSharedCooldownError);
    // Chartの前の読み取り3回だけ。QuoteSummaryの分は送らない。
    expect(native).toHaveBeenCalledTimes(3); expect(direct).not.toHaveBeenCalled();
  });

  it.each([
    ["接続リセット", () => new TypeError("fetch failed", { cause: new Error("read ECONNRESET") })],
    ["タイムアウト", () => new DOMException("The operation was aborted due to timeout", "TimeoutError")],
  ])("共有readの%sが1回なら読み直して、その銘柄も残りの銘柄も続ける", async (_label, fault) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const d1Fetch = vi.mocked(globalThis.fetch);
    d1Fetch.mockRejectedValueOnce(fault());
    direct.mockImplementation(async () => new Response("{}", { status: 200 }));
    const transport = createStockYahooDirectTransport();
    expect((await skipWaits(() => transport(target))).status).toBe(200);
    expect((await transport(target)).status).toBe(200);
    expect(d1Fetch).toHaveBeenCalledTimes(3); // 失敗1 + 読み直し1 + 次の銘柄1
    expect(direct).toHaveBeenCalledTimes(2);
    expect(cooldownReadDiag(log)).toMatchObject({ kind: "exception", attempt: 1 });
  });

  /** 2026-12-25 17:28 に日足の保管を止めた応答。 */
  const overloaded = () => Response.json({ messages: [], result: null, success: false,
    errors: [{ code: 7429, message: "D1 DB is overloaded. Too many resources consumed within a 10 second window." }] }, { status: 429 });

  it("D1の一時的な過負荷は、10秒の枠が明けるまで待って読み直し、その銘柄も残りの銘柄も続ける", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const d1Fetch = vi.mocked(globalThis.fetch);
    d1Fetch.mockResolvedValueOnce(overloaded());
    direct.mockImplementation(async () => new Response("{}", { status: 200 }));
    const transport = createStockYahooDirectTransport();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = transport(target);
      await vi.advanceTimersByTimeAsync(14_000);
      expect(d1Fetch).toHaveBeenCalledTimes(1); expect(direct).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      expect((await pending).status).toBe(200);
    } finally { vi.useRealTimers(); }
    expect((await transport(target)).status).toBe(200);
    expect(d1Fetch).toHaveBeenCalledTimes(3); // 過負荷1 + 読み直し1 + 次の銘柄1
    expect(direct).toHaveBeenCalledTimes(2);
    const detail = cooldownReadDiag(log);
    expect(detail).toMatchObject({ kind: "http-non-ok", http_status: 429, attempt: 1 });
    expect(String(detail.body_prefix)).toContain("D1 DB is overloaded");
  });

  it("D1の過負荷が続けば3回で停止し、Yahooへは送らない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const native = vi.fn(async () => overloaded());
    vi.stubGlobal("fetch", native);
    await expect(skipWaits(() => createStockYahooDirectTransport()(target))).rejects.toEqual(new YahooSharedCooldownError());
    expect(native).toHaveBeenCalledTimes(3); expect(direct).not.toHaveBeenCalled();
    expect(cooldownReadDiag(log, 3)).toMatchObject({ kind: "http-non-ok", http_status: 429, attempt: 3 });
  });

  it.each([401, 403, 503])("過負荷以外のHTTP %sは読み直さず、1回で停止する", async (status) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const native = vi.fn(async () => new Response("denied", { status }));
    vi.stubGlobal("fetch", native);
    await expect(createStockYahooDirectTransport()(target)).rejects.toEqual(new YahooSharedCooldownError());
    expect(native).toHaveBeenCalledTimes(1); expect(direct).not.toHaveBeenCalled();
    expect(cooldownReadDiag(log)).toMatchObject({ http_status: status, attempt: 1 });
  });

  it("読み直した行が停止中なら、Yahooへ送らず停止として返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("fetch failed"));
    d1.sqlite.prepare("UPDATE yahoo_proxy_cooldown SET retry_at_ms=?,upstream_status=429").run(now + 120_000);
    const response = await skipWaits(() => createStockYahooDirectTransport()(target));
    expect(response.status).toBe(429);
    expect(response.headers.get("X-Kabulab-Yahoo-Cooldown")).toBe("active");
    expect(direct).not.toHaveBeenCalled();
  });

  it("待つ間にsource期限を過ぎたら、読み直さず期限の停止を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const native = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", native);
    const before = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {})
      .mockImplementation(() => { throw new Error("source deadline"); });
    await expect(skipWaits(() => createStockYahooDirectTransport()(target, before))).rejects.toThrow("source deadline");
    expect(native).toHaveBeenCalledTimes(1); expect(direct).not.toHaveBeenCalled();
  });

  it("D1待機中のclock停止は元の停止型を保持する", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("deadline", "TimeoutError")));
    const stopped = new Error("declared source clock stop");
    const before = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw stopped; });
    await expect(createStockYahooDirectTransport()(target, before)).rejects.toBe(stopped);
    expect(direct).not.toHaveBeenCalled();
  });

  it("既存hard wrapperはdirectの開始済みHTTPにも残signalを渡し、復元する", async () => {
    vi.mocked(Date.now).mockReturnValue(Date.parse("2026-10-14T14:30:00Z") - 50);
    const d1Fetch = globalThis.fetch;
    const source: { signal: AbortSignal | null } = { signal: null };
    const native = vi.fn<typeof fetch>((input, init) => String(input).startsWith("https://api.cloudflare.com/") ? d1Fetch(input, init) : new Promise((_resolve, reject) => {
      source.signal = init!.signal!;
      if (source.signal.aborted) reject(source.signal.reason);
      else source.signal.addEventListener("abort", () => reject(source.signal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", native);
    direct.mockImplementation(url => fetch(url)); // 認証/値は扱わない、transportの未完HTTPだけ。
    const restore = installStockSyncDeadline("2026-10-14", { scheduled: true });
    try {
      await expect(createStockYahooDirectTransport()(target)).rejects.toMatchObject({ name: "TimeoutError" });
      expect(source.signal?.aborted).toBe(true); expect(native).toHaveBeenCalledTimes(2);
    } finally { restore(); }
    expect(globalThis.fetch).toBe(native);
  });

  it.each([403, 500])("実directの%sはproxy envが残ってもupstream障害と記録し、応答原文を保持する", async status => {
    const onRaw = vi.fn();
    direct.mockResolvedValue(new Response("direct upstream failure", { status }));
    await expect(fetchChart("7203", "5y", { transport: createStockYahooDirectTransport(), onRaw }))
      .rejects.toThrow(`source=yahoo-upstream; yahoo-status=${status}; yahoo-stage=chart`);
    expect(onRaw.mock.calls[0][0].status).toBe(status);
    expect(onRaw.mock.calls[0][0].headers.upstreamStatus).toBe(String(status));
    expect(new TextDecoder().decode(onRaw.mock.calls[0][0].bytes)).toBe("direct upstream failure");
    expect(requests).toHaveLength(1); expect(direct).toHaveBeenCalledTimes(1);
  });

  it.each(["https://other.test/v8/finance/chart/7203.T", target + "?crumb=not-allowed"])("対象外URLはD1/Yahoo前に拒否: %s", async url => {
    await expect(createStockYahooDirectTransport()(url)).rejects.toThrow("not allowed");
    expect(requests).toHaveLength(0); expect(direct).not.toHaveBeenCalled();
  });

  it("D1 non-ok の共有readは同じSTOPのまま、statusと伏字した本文先頭だけ残す", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = "protocol-test-only";
    const body = `upstream said\nBearer ${secret} see https://api.cloudflare.com/client/v4/accounts/${secret}/d1/database/${secret}/query?token=${secret} Authorization: Bearer ${secret} hello ${"A".repeat(400)}`;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
      status: 500,
      headers: { Authorization: `Bearer ${secret}` },
    })));
    const before = vi.fn();
    const rejected = createStockYahooDirectTransport()(target, before).then(() => undefined, (error: unknown) => error);
    await expect(rejected).resolves.toEqual(new YahooSharedCooldownError());
    expect(await rejected).not.toHaveProperty("cause");
    expect(before).toHaveBeenCalledTimes(2);
    expect(direct).not.toHaveBeenCalled();
    const detail = cooldownReadDiag(log);
    expect(detail.kind).toBe("http-non-ok");
    expect(detail.http_status).toBe(500);
    expect(detail.attempt).toBe(1);
    expect(detail.elapsed_ms).toEqual(expect.any(Number));
    expect(detail.error_name).toBeUndefined();
    const prefix = String(detail.body_prefix);
    expect(Array.from(prefix).length).toBeLessThanOrEqual(200);
    expect(prefix.startsWith("upstream said Bearer [redacted] see [url] Authorization: [redacted] hello AAA")).toBe(true);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).not.toContain(secret);
    expect(line).not.toContain("api.cloudflare.com");
    expect(line).not.toContain("token=");
    expect(line).not.toContain("accounts/");
  });

  it("D1 non-ok の本文が止まってもsource時計の後に同じSTOPへ戻り、待ちは上限で切る", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream({
      pull() { return new Promise(() => {}); },
    }), { status: 502 })));
    const marks: number[] = [];
    const started = performance.now();
    const before = vi.fn(() => { marks.push(performance.now()); });
    const rejected = createStockYahooDirectTransport()(target, before).then(() => undefined, (error: unknown) => error);
    await expect(rejected).resolves.toEqual(new YahooSharedCooldownError());
    expect(before).toHaveBeenCalledTimes(2);
    expect(marks[1]! - started).toBeLessThan(1_000);
    expect(performance.now() - marks[1]!).toBeGreaterThanOrEqual(200);
    expect(performance.now() - started).toBeLessThan(5_000);
    const detail = cooldownReadDiag(log);
    expect(detail.kind).toBe("http-non-ok");
    expect(detail.http_status).toBe(502);
    expect(detail.body_prefix).toBeUndefined();
    expect(detail.body_error_name).toBe("Error");
    expect(detail.body_error_message).toBe("body prefix wait exceeded");
    expect(detail.attempt).toBe(1);
    expect(detail.elapsed_ms).toEqual(expect.any(Number));
    expect(Number(detail.elapsed_ms)).toBeLessThan(1_000);
    expect(direct).not.toHaveBeenCalled();
  });

  it("D1本文がJSONでなければ同じSTOPのまま、パース例外の先頭だけ残す", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = "protocol-test-only";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(`${secret} not-json`, { status: 200 })));
    await expect(createStockYahooDirectTransport()(target)).rejects.toEqual(new YahooSharedCooldownError());
    const detail = cooldownReadDiag(log);
    expect(detail.kind).toBe("body-parse");
    expect(detail.http_status).toBe(200);
    expect(detail.error_name).toBe("SyntaxError");
    expect(String(detail.error_message).length).toBeGreaterThan(0);
    expect(detail.attempt).toBe(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).not.toContain(secret);
    expect(line).not.toContain("protocol-t");
    expect(direct).not.toHaveBeenCalled();
  });

  it("D1応答の形が違えば同じSTOPのまま、検証例外の先頭だけ残す", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ success: false, errors: [{ code: 7000, message: "db read failed" }] }, { status: 200 })));
    await expect(createStockYahooDirectTransport()(target)).rejects.toEqual(new YahooSharedCooldownError());
    const detail = cooldownReadDiag(log);
    expect(detail.kind).toBe("response-shape");
    expect(detail.http_status).toBe(200);
    expect(detail.error_name).toBe("Error");
    expect(detail.error_message).toBe('D1 HTTP error: [{"code":7000,"message":"db read failed"}]');
    expect(detail.attempt).toBe(1);
    expect(direct).not.toHaveBeenCalled();
  });

  it("停止保存のHTTP失敗は読取計測行を足さず、元の429を返す", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = "protocol-test-only";
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return Response.json({ success: true, result: [{ success: true, results: [{ retry_at_ms: 0, upstream_status: null }], meta: { changes: 0 } }] });
      }
      return new Response(`upsert failed Bearer ${secret}`, { status: 500 });
    }));
    direct.mockResolvedValue(new Response("limited", { status: 429, headers: { "Retry-After": "60" } }));
    const response = await createStockYahooDirectTransport()(target);
    expect(response.status).toBe(429);
    expect(calls).toBe(2);
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.startsWith(COOLDOWN_READ_DIAG_TAG))).toBe(false);
    expect(JSON.parse(lines[0] ?? "")).toEqual({ event: "yahoo_stock_direct_cooldown_failed", operation: "persist", globalCooldownGuaranteed: false });
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).not.toContain("upsert failed");
  });

  it("細かいチャンクが続いても本文待ちは合計約250msで打ち切られ、同じSTOPを投げる", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const chunkEveryMs = 30;
      let pulls = 0;
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream({
        pull(controller) {
          pulls += 1;
          return new Promise((resolve) => {
            setTimeout(() => {
              controller.enqueue(new Uint8Array([0x61]));
              resolve();
            }, chunkEveryMs);
          });
        },
      }), { status: 502 })));
      const before = vi.fn();
      let settled = false;
      const pending = createStockYahooDirectTransport()(target, before).then(
        () => { settled = true; return undefined; },
        (error: unknown) => { settled = true; return error; },
      );
      await vi.advanceTimersByTimeAsync(249);
      expect(settled).toBe(false);
      expect(before).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const error = await pending;
      expect(error).toEqual(new YahooSharedCooldownError());
      expect(error).not.toHaveProperty("cause");
      expect(direct).not.toHaveBeenCalled();
      const detail = cooldownReadDiag(log);
      expect(detail.kind).toBe("http-non-ok");
      expect(detail.http_status).toBe(502);
      expect(detail.body_prefix).toBe("a".repeat(Math.floor(249 / chunkEveryMs)));
      expect(detail.body_error_name).toBeUndefined();
      expect(detail.body_error_message).toBeUndefined();
      expect(detail.attempt).toBe(1);
      expect(detail.elapsed_ms).toEqual(expect.any(Number));
      expect(Number(detail.elapsed_ms)).toBeLessThan(1_000);
      expect(pulls).toBe(Math.floor(249 / chunkEveryMs) + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bodyがnullでtext()が返らないときも合計約250msで同じSTOPとbody_errorになる", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const response = new Response(null, { status: 500 });
      expect(response.body).toBeNull();
      const text = vi.spyOn(response, "text").mockReturnValue(new Promise(() => {}));
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      const before = vi.fn();
      let settled = false;
      const pending = createStockYahooDirectTransport()(target, before).then(
        () => { settled = true; return undefined; },
        (error: unknown) => { settled = true; return error; },
      );
      await vi.advanceTimersByTimeAsync(249);
      expect(settled).toBe(false);
      expect(before).toHaveBeenCalledTimes(2);
      expect(text).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const error = await pending;
      expect(error).toEqual(new YahooSharedCooldownError());
      expect(error).not.toHaveProperty("cause");
      expect(direct).not.toHaveBeenCalled();
      const detail = cooldownReadDiag(log);
      expect(detail.kind).toBe("http-non-ok");
      expect(detail.http_status).toBe(500);
      expect(detail.body_prefix).toBeUndefined();
      expect(detail.body_error_name).toBe("Error");
      expect(detail.body_error_message).toBe("body prefix wait exceeded");
      expect(detail.attempt).toBe(1);
      expect(detail.elapsed_ms).toEqual(expect.any(Number));
      expect(Number(detail.elapsed_ms)).toBeLessThan(1_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
