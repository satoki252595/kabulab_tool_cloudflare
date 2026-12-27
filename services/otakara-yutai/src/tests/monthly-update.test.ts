import { describe, expect, it } from "vitest";
import type { DisclosurePlan } from "../../data-scripts/disclosure-update.js";
import { checkAnswer, finalAnswer, judge, planKey, readerPrompt } from "../../data-scripts/monthly-update.js";

const plan = (over: Partial<DisclosurePlan> = {}): DisclosurePlan => ({ stockId: 1, stockCode: "1299", finish: [], removeIds: [], rescale: [], inserts: [], notes: [],
  reviews: [{ tdnetId: "9", textSha256: "0", outcome: "reflected", reason: "理由", recheckOn: null }], ...over });
const insert = (shortSummary: string) => ({ tdnetId: "9", genre: "quo-card", minShares: 100, recordMonth: 3, recordDate: null, description: "", shortSummary, estimatedValue: 1000, publicFacts: {} }) as unknown as DisclosurePlan["inserts"][number];
const reading = (p: DisclosurePlan) => ({ answer: "{}", plan: p });

describe("月 1 回の読み手の突き合わせ", () => {
  it("言い回しと理由の違いは一致とみなし、量・株数・日付の違いは食い違いにする", () => {
    const a = plan({ inserts: [insert("QUOカード1,000円分、半年以上は2枚")] });
    const b = plan({ inserts: [insert("半年以上は2枚、QUOカード1000円分")], reviews: [{ ...plan().reviews[0], reason: "別の理由" }] });
    expect(planKey(a)).toBe(planKey(b));
    expect(judge("1299", [reading(a), reading(b)]).status).toBe("agreed");
    for (const other of [plan({ inserts: [insert("QUOカード2,000円分")] }), plan({ inserts: a.inserts, removeIds: [3] }), plan({ inserts: a.inserts, finish: [{ id: 1, recordDate: "2027-03-31" }] })]) {
      expect(judge("1299", [reading(a), reading(other)]).status).toBe("different");
    }
  });
  it("行を変えない答えの一致は反映の対象にしない", () => {
    expect(judge("1299", [reading(plan()), reading(plan())]).status).toBe("unchanged");
  });
  it("片方でも検証に落ちれば、理由を残して反映しない", () => {
    expect(judge("1299", [reading(plan({ removeIds: [1] })), { errors: ["引用が本文にありません"] }])).toEqual({ stockCode: "1299", status: "rejected", detail: ["引用が本文にありません"] });
  });
  it("読み手の出力から最後の答えだけを取り出し、答えが無ければ止める", () => {
    const line = (payload: unknown) => JSON.stringify({ payload });
    expect(finalAnswer([line({ kind: "task_lifecycle" }), line({ kind: "run_terminal", text: "```json\n{\"a\":1}\n```" })].join("\n"))).toBe('{"a":1}');
    expect(() => finalAnswer(line({ kind: "task_lifecycle" }))).toThrow("答えがありません");
  });
  it("JSON でない答えと形の違う答えは、読み直させる理由になる", () => {
    const task = {} as Parameters<typeof checkAnswer>[0];
    expect(checkAnswer(task, "はい")).toMatchObject({ errors: [expect.stringContaining("JSON として読めません")] });
    expect("errors" in checkAnswer(task, "{}")).toBe(true);
  });
  it("前回はじかれた理由を次の読み直しに渡し、点検の役は 2 人目だけに付ける", () => {
    expect(readerPrompt("仕様", "文書", "a", { answer: "{}", errors: ["株数が本文にありません"] })).toContain("- 株数が本文にありません");
    expect(readerPrompt("仕様", "文書", "a")).not.toContain("点検の係");
    expect(readerPrompt("仕様", "文書", "b")).toContain("点検の係");
  });
});
