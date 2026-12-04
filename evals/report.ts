// The eval results as a table: printed in the terminal, and on GitHub added
// to the check's summary page (GITHUB_STEP_SUMMARY), so the pull request
// shows which golden questions passed.
import { appendFileSync, writeFileSync } from "node:fs";

export type CaseRow = {
  id: string;
  topic: string;
  pass: boolean;
  /** Why it failed, or the judge's reason. */
  note: string;
  latencyMs: number;
  costUsd?: number;
  judge?: number;
};

export type RunSummary = {
  name: string;
  rows: CaseRow[];
  passRate: number;
  avgLatencyMs: number;
  /** Average cost of one answer, when the cost is known. */
  avgCostUsd?: number;
  /** Average judge score (0 to 1), once the AI judge runs. */
  avgJudge?: number;
  /** A link to the run in Langfuse, when it went there. */
  url?: string;
};

const pct = (x: number) => `${Math.round(x * 100)}%`;
const usd = (x?: number) => (x === undefined ? "–" : `$${x.toFixed(5)}`);
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const cell = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ");

export function summarize(
  name: string,
  rows: CaseRow[],
  url?: string,
): RunSummary {
  const avg = (xs: number[]) =>
    xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined;
  const costs = rows.flatMap((r) =>
    r.costUsd === undefined ? [] : [r.costUsd],
  );
  const judges = rows.flatMap((r) => (r.judge === undefined ? [] : [r.judge]));
  return {
    name,
    rows,
    passRate: rows.filter((r) => r.pass).length / Math.max(1, rows.length),
    avgLatencyMs: avg(rows.map((r) => r.latencyMs)) ?? 0,
    avgCostUsd: avg(costs),
    avgJudge: avg(judges),
    url,
  };
}

export function toMarkdown(runs: RunSummary[], threshold: number): string {
  const lines = [`## Golden-set evals`, ``];
  lines.push(`Pass mark: ${pct(threshold)} of the golden questions.`, ``);
  lines.push(
    `| Version | Pass rate | Avg judge score | Avg cost per answer | Avg time |`,
  );
  lines.push(`| --- | --- | --- | --- | --- |`);
  for (const r of runs)
    lines.push(
      `| ${r.url ? `[${r.name}](${r.url})` : r.name} | ${pct(r.passRate)} | ${
        r.avgJudge === undefined ? "–" : pct(r.avgJudge)
      } | ${usd(r.avgCostUsd)} | ${secs(r.avgLatencyMs)} |`,
    );
  if (runs.length === 2) lines.push(``, compare(runs[0], runs[1]));
  for (const r of runs) {
    lines.push(``, `### ${r.name}`, ``);
    lines.push(`| Question | Result | Time | Cost | Note |`);
    lines.push(`| --- | --- | --- | --- | --- |`);
    for (const row of r.rows)
      lines.push(
        `| ${cell(row.topic)} | ${row.pass ? "✅ pass" : "❌ fail"} | ${secs(row.latencyMs)} | ${usd(row.costUsd)} | ${cell(row.note)} |`,
      );
  }
  return lines.join("\n") + "\n";
}

/** One sentence comparing two runs: pass rate, cost and speed. */
export function compare(a: RunSummary, b: RunSummary): string {
  const change = (x: number, y: number) => {
    const p = Math.round(((y - x) / x) * 100);
    return p === 0 ? "the same" : p > 0 ? `${p}% more` : `${-p}% less`;
  };
  const parts = [
    `pass rate ${pct(b.passRate)} vs ${pct(a.passRate)}`,
    ...(a.avgCostUsd && b.avgCostUsd
      ? [
          `cost per answer ${usd(b.avgCostUsd)} vs ${usd(a.avgCostUsd)} (${change(a.avgCostUsd, b.avgCostUsd)})`,
        ]
      : []),
    `time ${secs(b.avgLatencyMs)} vs ${secs(a.avgLatencyMs)} (${change(a.avgLatencyMs, b.avgLatencyMs)})`,
  ];
  return `**${b.name} compared with ${a.name}:** ${parts.join("; ")}.`;
}

/** Prints the report, and adds it to the GitHub check summary when on GitHub. */
export function publish(markdown: string) {
  writeFileSync(RESULTS_FILE, markdown);
  process.stdout.write(`\n${markdown}\nSaved to ${RESULTS_FILE}\n`);
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, markdown);
}

/** The latest results, on your computer (not committed). */
export const RESULTS_FILE = "eval-results.md";
