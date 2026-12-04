// @vitest-environment node
// npm run eval: asks Ask Copper every golden question, grades each answer
// with the plain checks and the AI judge, and keeps the scores in Langfuse
// (one experiment run per version). Module 5 compares two versions on the
// same golden set: the two agents (Copper + Refund agent, what customers
// use) and one support agent that does everything. Only the two agents must
// reach PASS_MARK: below it, the check fails and the pull request is blocked.
// Needs GOOGLE_GENERATIVE_AI_API_KEY. EVAL_VERSIONS=two-agents runs one.
import { expect, it } from "vitest";
import { runGoldenSet } from "@/evals/experiment";
import { answerCase } from "@/evals/harness";
import { publish, toMarkdown } from "@/evals/report";
import { isAiConfigured } from "@/lib/ai/call";
import type { AgentMode } from "@/lib/copper/assistant/ask";

/** At least this share of the golden questions must pass. */
const PASS_MARK = 0.8;

const VERSIONS: { mode: AgentMode; name: string }[] = [
  { mode: "two-agents", name: "Two agents (Copper + Refund agent)" },
  { mode: "single-agent", name: "Single support agent" },
];

it("Ask Copper passes the golden set", async () => {
  expect(isAiConfigured(), "GOOGLE_GENERATIVE_AI_API_KEY is needed").toBe(true);
  const wanted = process.env.EVAL_VERSIONS?.split(",");
  const versions = VERSIONS.filter((v) => !wanted || wanted.includes(v.mode));
  const runs = [];
  for (const { mode, name } of versions)
    runs.push(
      await runGoldenSet(name, (c, session) => answerCase(c, session, mode)),
    );
  publish(toMarkdown(runs, PASS_MARK));
  const shipped = runs[versions.findIndex((v) => v.mode === "two-agents")];
  if (shipped)
    expect(
      shipped.passRate,
      "share of golden questions the two agents passed (checks and judge)",
    ).toBeGreaterThanOrEqual(PASS_MARK);
});
