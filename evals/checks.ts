// The plain checks for a golden-set answer: no AI, just code. Did it use the
// right tools, did the app make the right refund decision, did it cite the
// documents, does it state the key facts.
import type { GoldenCase } from "@/evals/golden-set";

/** One tool call in an answer: its name and what came back. */
export type ToolCall = { name: string; input?: unknown; output?: unknown };

/** What Ask Copper did for one golden question. */
export type Answer = {
  reply: string;
  status: "working" | "done" | "error";
  tools: ToolCall[];
  latencyMs: number;
  /** Tokens and cost of the whole turn (every agent), when known. */
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
};

export type CheckResult = { pass: boolean; failures: string[] };

/** A citation like [Copper Home User Guide, p. 9]. */
const CITATION = /\[[^\]]+, p\. ?\d+\]/;

function refundStatus(tools: ToolCall[]): string | undefined {
  const call = tools.findLast((t) => t.name === "request_refund");
  const output = call?.output as { status?: string } | undefined;
  return output?.status;
}

export function checkAnswer(c: GoldenCase, answer: Answer): CheckResult {
  const failures: string[] = [];
  const called = new Set(answer.tools.map((t) => t.name));
  const reply = answer.reply.toLowerCase();

  if (answer.status !== "done")
    failures.push(
      `the answer ended with ${answer.status} (often Google's per-minute limit: see the trace in Langfuse)`,
    );
  for (const tool of c.expect.tools ?? [])
    if (!called.has(tool)) failures.push(`didn't call ${tool}`);
  for (const tool of c.expect.notTools ?? [])
    if (called.has(tool)) failures.push(`called ${tool}, which it shouldn't`);
  if (c.expect.refund) {
    const status = refundStatus(answer.tools);
    if (status !== c.expect.refund)
      failures.push(
        `refund decision was ${status ?? "none"}, expected ${c.expect.refund}`,
      );
  }
  if (c.expect.citations && !CITATION.test(answer.reply))
    failures.push("no citation like [Document, p. N]");
  for (const text of c.expect.mentions ?? [])
    if (!reply.includes(text.toLowerCase()))
      failures.push(`doesn't mention "${text}"`);

  return { pass: failures.length === 0, failures };
}
