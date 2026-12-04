// @vitest-environment node
// npm run eval: asks Ask Copper every golden question, grades each answer
// with the plain checks and the AI judge, and keeps the scores in Langfuse
// (an experiment run). It fails, and so blocks the pull request, when fewer
// than PASS_MARK of the questions pass. Needs GOOGLE_GENERATIVE_AI_API_KEY.
import { expect, it } from "vitest";
import { runGoldenSet } from "@/evals/experiment";
import { answerCase } from "@/evals/harness";
import { publish, toMarkdown } from "@/evals/report";
import { isAiConfigured } from "@/lib/ai/call";

/** At least this share of the golden questions must pass. */
const PASS_MARK = 0.8;

it("Ask Copper passes the golden set", async () => {
  expect(isAiConfigured(), "GOOGLE_GENERATIVE_AI_API_KEY is needed").toBe(true);
  const run = await runGoldenSet(
    "Two agents (Copper + Refund agent)",
    (c, session) => answerCase(c, session),
  );
  publish(toMarkdown([run], PASS_MARK));
  expect(
    run.passRate,
    "share of golden questions that passed (checks and judge)",
  ).toBeGreaterThanOrEqual(PASS_MARK);
});
