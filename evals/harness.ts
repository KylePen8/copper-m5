// Asks Ask Copper one golden question, the same way the chat panel does, and
// collects what it did: the reply, every tool call, the time and the cost.
import type { Answer } from "@/evals/checks";
import type { GoldenCase } from "@/evals/golden-set";
import { finalValue } from "@/lib/ai/live";
import { askCopper } from "@/lib/copper/assistant/ask";
import { toolCallsOf } from "@/lib/copper/assistant/progress";

/** Free Google keys allow only a few calls a minute, so retry a failed answer. */
const RETRY_WAITS_MS = [5_000, 20_000];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function answerCase(c: GoldenCase): Promise<Answer> {
  for (let attempt = 0; ; attempt++) {
    const started = performance.now();
    const { progress } = await askCopper({
      messages: [{ role: "user", content: c.question }],
      useTools: true,
      ...(c.desk && { desk: c.desk, agent: "copper" as const }),
    });
    const final = await finalValue(progress);
    const answer: Answer = {
      reply: final.reply,
      status: final.status,
      tools: toolCallsOf(final),
      latencyMs: Math.round(performance.now() - started),
    };
    if (answer.status !== "error" || attempt >= RETRY_WAITS_MS.length)
      return answer;
    await sleep(RETRY_WAITS_MS[attempt]);
  }
}
