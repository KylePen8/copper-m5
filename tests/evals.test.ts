// @vitest-environment node
// Module 5: the eval code itself, with no model and no network. The plain
// checks, how the AI judge's answer becomes a score, and the report table.
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Answer, checkAnswer } from "@/evals/checks";
import { GOLDEN_SET } from "@/evals/golden-set";
import { summarize, toMarkdown } from "@/evals/report";

const callObject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/call", () => ({ callObject }));

const golden = (id: string) => GOLDEN_SET.find((c) => c.id === id)!;

const answer = (more: Partial<Answer>): Answer => ({
  reply: "",
  status: "done",
  tools: [],
  latencyMs: 1000,
  ...more,
});

afterEach(() => callObject.mockReset());

describe("the golden set", () => {
  it("has unique ids, a question and criteria for every case", () => {
    const ids = GOLDEN_SET.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(GOLDEN_SET.length).toBeGreaterThanOrEqual(10);
    for (const c of GOLDEN_SET) {
      expect(c.question.length, c.id).toBeGreaterThan(5);
      expect(c.expect.criteria.length, c.id).toBeGreaterThan(20);
    }
  });
});

describe("the plain checks", () => {
  it("pass a good refund answer and fail a wrong refund decision", () => {
    const c = golden("refund-under-limit");
    const refunded = {
      name: "request_refund",
      output: { status: "refunded", amountUsd: 7.99 },
    };
    expect(
      checkAnswer(c, answer({ reply: "Refunded $7.99.", tools: [refunded] })),
    ).toEqual({ pass: true, failures: [] });
    const held = {
      name: "request_refund",
      output: { status: "needs_approval" },
    };
    expect(
      checkAnswer(c, answer({ reply: "Refunded $7.99.", tools: [held] }))
        .failures,
    ).toEqual(["refund decision was needs_approval, expected refunded"]);
  });

  it("need the right tools, the citations and the key facts", () => {
    const c = golden("refund-policy");
    const result = checkAnswer(
      c,
      answer({
        reply: "Annual plans can be refunded.",
        tools: [{ name: "request_refund" }],
      }),
    );
    expect(result.pass).toBe(false);
    expect(result.failures).toEqual([
      "didn't call search_docs",
      "called request_refund, which it shouldn't",
      "no citation like [Document, p. N]",
      'doesn\'t mention "14 days"',
    ]);
    expect(
      checkAnswer(
        c,
        answer({
          reply:
            "Annual plans get a full refund within 14 days [Copper Plus FAQ, p. 5].",
          tools: [{ name: "search_docs" }],
        }),
      ).pass,
    ).toBe(true);
  });

  it("fail an answer that ended in an error", () => {
    const c = golden("off-topic");
    expect(checkAnswer(c, answer({ status: "error" })).failures).toEqual([
      "the answer ended with error (often Google's per-minute limit: see the trace in Langfuse)",
    ]);
  });
});

describe("the AI judge", () => {
  it("turns the judge's 1-to-5 score into 0-to-1, and asks through callObject", async () => {
    const { judgeAnswer } = await import("@/evals/judge");
    callObject.mockResolvedValueOnce({
      output: { score: 4, verdict: "pass", reason: "Good." },
    });
    const c = golden("colors-notes");
    const verdict = await judgeAnswer(c, answer({ reply: "Three colors." }));
    expect(verdict).toEqual({ score: 0.75, pass: true, reason: "Good." });
    const [info, options] = callObject.mock.calls[0];
    expect(info).toEqual({ module: 5, feature: "eval-judge" });
    expect(options.prompt).toContain(c.question);
    expect(options.prompt).toContain(c.expect.criteria);
    expect(options.prompt).toContain("Three colors.");
  });
});

describe("the report", () => {
  it("shows each version's pass rate, judge score, cost and time, and each question", () => {
    const run = summarize("Two agents", [
      {
        id: "a",
        topic: "Product colors",
        pass: true,
        note: "",
        latencyMs: 2000,
        costUsd: 0.001,
        judge: 1,
      },
      {
        id: "b",
        topic: "Refund",
        pass: false,
        note: "didn't call request_refund",
        latencyMs: 4000,
        costUsd: 0.003,
        judge: 0.5,
      },
    ]);
    expect(run).toMatchObject({
      passRate: 0.5,
      avgLatencyMs: 3000,
      avgJudge: 0.75,
    });
    expect(run.avgCostUsd).toBeCloseTo(0.002);
    const md = toMarkdown([run], 0.8);
    expect(md).toContain("| Two agents | 50% | 75% | $0.00200 | 3.0 s |");
    expect(md).toContain(
      "| Refund | ❌ fail | 4.0 s | $0.00300 | didn't call request_refund |",
    );
  });
});
