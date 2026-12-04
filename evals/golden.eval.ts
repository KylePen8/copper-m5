// @vitest-environment node
// npm run eval: asks Ask Copper every golden question and checks each answer.
// It fails (and so blocks the pull request) when fewer than PASS_MARK of the
// questions pass. Needs GOOGLE_GENERATIVE_AI_API_KEY: real model calls.
import { expect, it } from "vitest";
import { checkAnswer } from "@/evals/checks";
import { GOLDEN_SET } from "@/evals/golden-set";
import { answerCase } from "@/evals/harness";
import { type CaseRow, publish, summarize, toMarkdown } from "@/evals/report";
import { isAiConfigured } from "@/lib/ai/call";
import { flushLangfuse } from "@/lib/ai/langfuse";

/** At least this share of the golden questions must pass. */
export const PASS_MARK = 0.8;

it("Ask Copper passes the golden set", async () => {
  expect(isAiConfigured(), "GOOGLE_GENERATIVE_AI_API_KEY is needed").toBe(true);
  const rows: CaseRow[] = [];
  // One Langfuse session for the whole run.
  const session = `eval ${process.env.EVAL_RUN_NAME ?? new Date().toISOString()}`;
  for (const c of GOLDEN_SET) {
    const answer = await answerCase(c, session);
    const checks = checkAnswer(c, answer);
    rows.push({
      id: c.id,
      topic: c.topic,
      pass: checks.pass,
      note: checks.failures.join("; "),
      latencyMs: answer.latencyMs,
      costUsd: answer.usage?.costUsd,
    });
  }
  await flushLangfuse();
  const run = summarize("Two agents (Copper + Refund agent)", rows);
  publish(toMarkdown([run], PASS_MARK));
  expect(
    run.passRate,
    "share of golden questions that passed",
  ).toBeGreaterThanOrEqual(PASS_MARK);
});
