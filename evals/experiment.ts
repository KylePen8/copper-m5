// Runs the golden set once, as a Langfuse experiment: each answer is traced,
// graded by the plain checks and the AI judge, and its scores are stored in
// Langfuse with it. The run gets run-level scores too (pass rate, average
// judge score, cost and time), so runs can be compared side by side.
// Without the Langfuse keys it runs the same steps and sends nothing.
import { type Answer, checkAnswer } from "@/evals/checks";
import { GOLDEN_SET, type GoldenCase } from "@/evals/golden-set";
import { judgeAnswer } from "@/evals/judge";
import { type CaseRow, type RunSummary, summarize } from "@/evals/report";
import { flushLangfuse, langfuseClient } from "@/lib/ai/langfuse";

/** Asks Ask Copper one golden question (one version of it). */
export type AskOne = (c: GoldenCase, sessionId: string) => Promise<Answer>;

type Graded = {
  answer: Answer;
  checks: ReturnType<typeof checkAnswer>;
  verdict: Awaited<ReturnType<typeof judgeAnswer>>;
};

async function grade(c: GoldenCase, answer: Answer): Promise<Graded> {
  return {
    answer,
    checks: checkAnswer(c, answer),
    verdict: await judgeAnswer(c, answer),
  };
}

const passes = (g: Graded) => g.checks.pass && g.verdict.pass;

function rowOf(c: GoldenCase, g: Graded): CaseRow {
  const note = [
    ...g.checks.failures,
    `judge ${Math.round(g.verdict.score * 4) + 1}/5: ${g.verdict.reason}`,
  ].join("; ");
  return {
    id: c.id,
    topic: c.topic,
    pass: passes(g),
    note,
    latencyMs: g.answer.latencyMs,
    costUsd: g.answer.usage?.costUsd,
    judge: g.verdict.score,
  };
}

/** The scores one answer gets in Langfuse. */
function scoresOf(g: Graded) {
  return [
    {
      name: "pass",
      value: passes(g) ? 1 : 0,
      comment: passes(g) ? "checks and judge passed" : "failed",
    },
    {
      name: "checks",
      value: g.checks.pass ? 1 : 0,
      comment: g.checks.failures.join("; ") || "all checks passed",
    },
    { name: "judge", value: g.verdict.score, comment: g.verdict.reason },
    { name: "cost_usd", value: g.answer.usage?.costUsd ?? 0 },
    { name: "latency_s", value: g.answer.latencyMs / 1000 },
  ];
}

const average = (xs: number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

/** Runs every golden question on one version of Ask Copper. */
export async function runGoldenSet(
  name: string,
  ask: AskOne,
): Promise<RunSummary> {
  const runName = `${name} · ${process.env.EVAL_RUN_NAME ?? new Date().toISOString()}`;
  const session = `eval ${runName}`;
  const client = langfuseClient();

  if (!client) {
    const rows: CaseRow[] = [];
    for (const c of GOLDEN_SET)
      rows.push(rowOf(c, await grade(c, await ask(c, session))));
    return summarize(name, rows);
  }

  // Graded answers by case id, filled in as the experiment runs.
  const graded = new Map<string, Graded>();
  const byId = new Map(GOLDEN_SET.map((c) => [c.id, c]));
  const caseOf = (metadata: unknown) =>
    byId.get((metadata as { id: string }).id)!;
  const result = await client.experiment.run({
    name: "Copper golden set",
    runName,
    description: `Golden set on: ${name}`,
    metadata: { version: name },
    data: GOLDEN_SET.map((c) => ({
      input: { question: c.question, desk: c.desk ?? null },
      expectedOutput: c.expect,
      metadata: { id: c.id, topic: c.topic },
    })),
    task: async ({ metadata }) => {
      const c = caseOf(metadata);
      const answer = await ask(c, session);
      return { reply: answer.reply, tools: answer.tools, answer };
    },
    evaluators: [
      async ({ output, metadata }) => {
        const c = caseOf(metadata);
        const g = await grade(c, (output as { answer: Answer }).answer);
        graded.set(c.id, g);
        return scoresOf(g);
      },
    ],
    runEvaluators: [
      async () => {
        const all = [...graded.values()];
        return [
          {
            name: "pass_rate",
            value: average(all.map((g) => (passes(g) ? 1 : 0))),
          },
          {
            name: "avg_judge",
            value: average(all.map((g) => g.verdict.score)),
          },
          {
            name: "avg_cost_usd",
            value: average(all.map((g) => g.answer.usage?.costUsd ?? 0)),
          },
          {
            name: "avg_latency_s",
            value: average(all.map((g) => g.answer.latencyMs / 1000)),
          },
        ];
      },
    ],
    // One question at a time, to stay under a free key's per-minute limit.
    maxConcurrency: 1,
  });
  await flushLangfuse();

  // A question whose answer or grading failed for good counts as a fail.
  const rows = GOLDEN_SET.map((c) => {
    const g = graded.get(c.id);
    if (g) return rowOf(c, g);
    return {
      id: c.id,
      topic: c.topic,
      pass: false,
      note: "the answer or its grading failed",
      latencyMs: 0,
    };
  });
  return summarize(name, rows, result.experimentUrl);
}
