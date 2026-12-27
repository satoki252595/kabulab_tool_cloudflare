import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { R2PutRejectedError, R2PutUnknownError } from "../vwap/lib/r2.js";
import { SHARED_WRITER_KEY, currentPublishingWriter, fenceUnconfirmedPublishingInitialization, initializeSharedPublishingWriter, publishingReadOnly, withSharedPublishingWriter, type PublishingStore } from "./shared-writer.js";

/** Protocol-only CAS server. No financial values or production credentials. */
function server(seed = true) {
  let version = 0;
  const objects = new Map<string, { body: string; etag: string }>();
  const puts: string[] = [], reads: string[] = [];
  if (seed) objects.set(SHARED_WRITER_KEY, { body: JSON.stringify({ version: 1, baselineSha256: "0".repeat(64), owner: null, pending: null }) + "\n", etag: "initial" });
  let unknownRequest = false;
  const store: PublishingStore = {
    async get(key, maxBytes) { reads.push(key); const value = objects.get(key); if (!value) return null; expect(Buffer.byteLength(value.body)).toBeLessThanOrEqual(maxBytes); return { ...value }; },
    async put(key, body, etag) {
      if ((objects.get(key)?.etag ?? null) !== etag) throw new Error("412 protocol CAS rejection");
      puts.push(key); objects.set(key, { body, etag: `version-${++version}` });
      if (unknownRequest && key.endsWith("/request.json")) throw new Error("protocol ACK unknown");
    },
  };
  return { store, objects, puts, reads, unknown: () => { unknownRequest = true; } };
}
describe("cross-host publication owner and sticky pending", () => {
  it("missing shared baseline cannot be replaced by an empty Linux/local state", async () => {
    const s = server(false); let business = 0;
    await expect(withSharedPublishingWriter(async () => { business++; }, s.store)).rejects.toThrow("未初期化");
    expect(business).toBe(0); expect(s.puts).toEqual([]);
  });
  it("two hosts observing the same released state cannot both acquire its ETag", async () => {
    const s = server(); let entered = 0;
    const result = await Promise.allSettled([1, 2].map(() => withSharedPublishingWriter(async () => { entered++; }, s.store)));
    expect(entered).toBe(1); expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(JSON.parse(s.objects.get(SHARED_WRITER_KEY)!.body).owner).toBeNull();
  });
  it("unknown request archive leaves one shared pending intent and never resends through another host", async () => {
    const s = server(); s.unknown(); let business = 0;
    await expect(withSharedPublishingWriter(async () => {
      const op = await currentPublishingWriter()!.reserve("supplement-update", { pageId: "protocol-row" }, '{"protocol":"whole PRE"}');
      business++; await op.complete({ postPageSha256: "1".repeat(64) });
    }, s.store)).rejects.toThrow("ACK unknown");
    const snapshot = [...s.objects.entries()];
    await expect(withSharedPublishingWriter(async () => { business++; }, s.store)).rejects.toThrow("期限では解除しません");
    expect(business).toBe(0); expect([...s.objects.entries()]).toEqual(snapshot);
    expect(s.puts.filter(key => key.endsWith("/request.json"))).toHaveLength(1);
  });
  it("a resolved publication may reuse only its identical unfinished PRE archive", async () => {
    const run = async (left: { request: string; completed?: boolean; error?: (key: string) => Error }) => {
      const s = server(); let business = 0, key = "";
      const snapshot = '{"protocol":"whole PRE"}';
      const put = s.store.put;
      s.store.put = async (target, body, etag) => {
        if (target.endsWith("/request.json")) {
          key = target.slice(0, -"/request.json".length);
          s.objects.set(target, { body: left.request, etag: "old" });
          if (left.completed) s.objects.set(`${key}/completed.json`, { body: "{}", etag: "old" });
          throw (left.error ?? (k => new R2PutRejectedError(k, "PreconditionFailed", 412, { $metadata: { httpStatusCode: 412 } })))(target);
        }
        await put(target, body, etag);
      };
      const result = withSharedPublishingWriter(async () => {
        const op = await currentPublishingWriter()!.reserve("supplement-update", { pageId: "protocol-row" }, snapshot);
        business++; await op.complete({ postPageSha256: "1".repeat(64) });
      }, s.store);
      return { result, held: () => JSON.parse(s.objects.get(SHARED_WRITER_KEY)!.body).owner !== null, business: () => business };
    };
    const same = await run({ request: '{"protocol":"whole PRE"}' });
    await same.result; expect([same.business(), same.held()]).toEqual([1, false]);
    for (const [left, message] of [
      [{ request: '{"protocol":"other PRE"}' }, "今回と異なります"],
      [{ request: '{"protocol":"whole PRE"}', completed: true }, "すでに完了"],
      [{ request: '{"protocol":"whole PRE"}', error: () => new Error("ACK unknown") }, "ACK unknown"],
    ] as const) {
      const other = await run(left);
      await expect(other.result).rejects.toThrow(message); expect([other.business(), other.held()]).toEqual([0, true]);
    }
  });
  it("only complete publication can clear pending, persist the cursor and release the owner", async () => {
    const s = server();
    await withSharedPublishingWriter(async () => {
      const writer = currentPublishingWriter()!;
      expect(await writer.readCursor("supplement-texts")).toBeNull();
      const op = await writer.reserve("supplement-update", { pageId: "protocol-row" }, '{"protocol":"whole PRE"}');
      await expect(writer.writeCursor("supplement-texts", '{"afterCode":"1301"}')).rejects.toThrow("未閉鎖");
      // A rejected transition is sticky, so this run must remain blocked.
      await expect(op.complete({})).rejects.toThrow("sticky STOP");
    }, s.store).catch(error => { expect(error.message).toContain("sticky STOP"); });
    expect(JSON.parse(s.objects.get(SHARED_WRITER_KEY)!.body).pending).not.toBeNull();
    const clean = server();
    await withSharedPublishingWriter(async () => {
      const writer = currentPublishingWriter()!;
      expect(await writer.readCursor("supplement-texts")).toBeNull();
      const op = await writer.reserve("supplement-update", { pageId: "protocol-row" }, '{"protocol":"whole PRE"}');
      await op.complete({ archivePageId: "protocol-archive", postPageSha256: "1".repeat(64) });
      await writer.writeCursor("supplement-texts", '{"afterCode":"1301"}');
    }, clean.store);
    await withSharedPublishingWriter(async () => {
      expect(await currentPublishingWriter()!.readCursor("supplement-texts")).toBe('{"afterCode":"1301"}');
    }, clean.store);
    expect(JSON.parse(clean.objects.get(SHARED_WRITER_KEY)!.body)).toMatchObject({ owner: null, pending: null });
    expect(clean.puts.filter(key => key.endsWith("/completed.json"))).toHaveLength(1);
  });
  it("malformed shared state cannot authorize a publication", async () => {
    const s = server(); s.objects.get(SHARED_WRITER_KEY)!.body = '{}';
    await expect(withSharedPublishingWriter(async () => {}, s.store)).rejects.toThrow(); expect(s.puts).toEqual([]);
  });
  it("a declared pure read failure releases only before any publication/cursor attempt", async () => {
    const s = server();
    await expect(withSharedPublishingWriter(() => publishingReadOnly(async () => { throw new Error("offline GET fault"); }), s.store)).rejects.toThrow("publishing_read_only_failed");
    expect(JSON.parse(s.objects.get(SHARED_WRITER_KEY)!.body)).toMatchObject({ owner: null, pending: null });
    await withSharedPublishingWriter(async () => {}, s.store);
    await expect(withSharedPublishingWriter(async () => {
      const op = await currentPublishingWriter()!.reserve("supplement-update", {}, '{"protocol":"PRE"}');
      await op.complete({ protocol: "POST verified" });
      await publishingReadOnly(async () => { throw new Error("later GET fault"); });
    }, s.store)).rejects.toThrow("publishing_read_only_failed");
    expect(JSON.parse(s.objects.get(SHARED_WRITER_KEY)!.body).owner).not.toBeNull();
    await expect(withSharedPublishingWriter(async () => {}, s.store)).rejects.toThrow("期限では解除しません");
  });
  it("an unknown cursor PUT stays blocked even when the bytes were applied", async () => {
    const s = server(), original = s.store.put;
    s.store.put = async (key, body, etag) => { await original(key, body, etag); if (key.includes("/cursors/")) throw new Error("cursor ACK unknown"); };
    await expect(withSharedPublishingWriter(async () => {
      const writer = currentPublishingWriter()!; await writer.readCursor("supplement-texts");
      await writer.writeCursor("supplement-texts", '{}');
    }, s.store)).rejects.toThrow("cursor ACK unknown");
    const writes = s.puts.length;
    await expect(withSharedPublishingWriter(async () => {}, s.store)).rejects.toThrow("期限では解除しません");
    expect(s.puts).toHaveLength(writes);
  });
  it("initialization rejects every non-Mac host before any remote mutation", async () => {
    if (process.platform === "darwin" && process.arch === "arm64") return;
    const s = server(false);
    await expect(initializeSharedPublishingWriter({ protocol: "empty local state" }, s.store)).rejects.toThrow("Mac");
    expect(s.puts).toEqual([]);
  });
});

describe("explicit fence of an unconfirmed old initializer", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!, arch = Object.getOwnPropertyDescriptor(process, "arch")!;
  beforeEach(() => { Object.defineProperty(process, "platform", { value: "darwin" }); Object.defineProperty(process, "arch", { value: "arm64" }); });
  afterEach(() => { Object.defineProperty(process, "platform", platform); Object.defineProperty(process, "arch", arch); });
  const plan = { baseline: '{"protocol":"qualified canonical snapshot"}\n', initialCursors: { "yutai-summary": '{"cursor":"0123456789abcdef"}\n' },
    owner: { id: "00000000-0000-4000-8000-000000000001", startedAt: "2026-10-25T00:00:00.000Z" } };
  it("a confirmed fence rejects a late old writer and accepts only the same cursor when its old conditional create wins", async () => {
    const s = server(false), get = s.store.get, put = s.store.put;
    let late = false, cursorRace = false;
    s.store.get = async (key, maximum) => {
      const found = await get(key, maximum);
      if (key === SHARED_WRITER_KEY && !late) {
        late = true; expect(JSON.parse(found!.body).owner).toEqual(plan.owner);
        await expect(put(key, '{"protocol":"old late terminal"}', null)).rejects.toThrow("412");
      }
      return found;
    };
    s.store.put = async (key, body, etag) => {
      if (key.endsWith("/cursors/yutai-summary.json") && !cursorRace) {
        cursorRace = true; await put(key, body, null); // Old request commits the same canonical bytes first.
        throw new R2PutRejectedError(key, "PreconditionFailed", 412, { $metadata: { httpStatusCode: 412 } });
      }
      await put(key, body, etag);
    };
    await fenceUnconfirmedPublishingInitialization(plan, s.store);
    expect(late && cursorRace).toBe(true); expect(s.puts[0]).toBe(SHARED_WRITER_KEY);
    expect(s.puts.at(-1)).toBe(SHARED_WRITER_KEY); expect(s.puts.filter(key => key === SHARED_WRITER_KEY)).toHaveLength(2);
    expect(JSON.parse(s.objects.get(SHARED_WRITER_KEY)!.body)).toMatchObject({ owner: null, pending: null });
    expect(s.objects.get("mechanical-publishing/v1/cursors/yutai-summary.json")!.body).toBe(plan.initialCursors["yutai-summary"]);
  });
  it("an old writer that wins first is preserved and no baseline, cursor or release is attempted", async () => {
    const s = server(), before = [...s.objects.entries()];
    await expect(fenceUnconfirmedPublishingInitialization(plan, s.store)).rejects.toThrow("412");
    expect(s.reads).toEqual([]); expect(s.puts).toEqual([]); expect([...s.objects.entries()]).toEqual(before);
  });
  it("an applied fence with an unknown ACK retains the owner and performs no further read or write", async () => {
    const s = server(false), put = s.store.put;
    s.store.put = async (key, body, etag) => { await put(key, body, etag); throw new R2PutUnknownError(key, "offline_fault", 500, null); };
    await expect(fenceUnconfirmedPublishingInitialization(plan, s.store)).rejects.toBeInstanceOf(R2PutUnknownError);
    expect(s.puts).toEqual([SHARED_WRITER_KEY]); expect(s.reads).toEqual([]);
    expect(JSON.parse(s.objects.get(SHARED_WRITER_KEY)!.body)).toMatchObject({ owner: plan.owner, pending: null });
    await expect(withSharedPublishingWriter(async () => { throw new Error("must not enter"); }, s.store)).rejects.toThrow("期限では解除しません");
  });
  it("a different existing cursor is never replaced and the migration fence stays held", async () => {
    const s = server(false), key = "mechanical-publishing/v1/cursors/yutai-summary.json";
    const old = { body: '{"protocol":"different saved cursor"}\n', etag: "old" }; s.objects.set(key, old);
    await expect(fenceUnconfirmedPublishingInitialization(plan, s.store)).rejects.toThrow("canonical入力と異なります");
    expect(s.objects.get(key)).toBe(old); expect(s.puts).toHaveLength(2); expect(s.puts.filter(k => k === SHARED_WRITER_KEY)).toHaveLength(1);
    expect(JSON.parse(s.objects.get(SHARED_WRITER_KEY)!.body).owner).toEqual(plan.owner);
  });
});
