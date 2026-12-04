// Asks Ask Copper one golden question, the same way the chat panel does, and
// collects what it did: the reply, every tool call, the time and the cost.
import type { Answer } from "@/evals/checks";
import type { GoldenCase } from "@/evals/golden-set";
import { startLangfuse } from "@/lib/ai/langfuse";
import { finalValue } from "@/lib/ai/live";
import { type AgentMode, askCopper } from "@/lib/copper/assistant/ask";
import { toolCallsOf } from "@/lib/copper/assistant/progress";

/**
 * Free Google keys allow only a few calls a minute ("You exceeded your
 * current quota"), so a failed answer waits and tries again, up to a minute.
 */
const RETRY_WAITS_MS = [15_000, 45_000, 60_000];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Each golden conversation is traced in Langfuse, like a real one (no keys:
// nothing is sent).
startLangfuse();

/**
 * Asks one golden question. `sessionId` groups the run's traces in Langfuse;
 * `mode` picks the two agents (default) or the single support agent.
 */
export async function answerCase(
  c: GoldenCase,
  sessionId?: string,
  mode: AgentMode = "two-agents",
): Promise<Answer> {
  for (let attempt = 0; ; attempt++) {
    const started = performance.now();
    const { progress } = await askCopper({
      messages: [{ role: "user", content: c.question }],
      useTools: true,
      ...(c.desk && { desk: c.desk, agent: "copper" as const }),
      ...(sessionId && { sessionId }),
      mode,
    });
    const final = await finalValue(progress);
    const answer: Answer = {
      reply: final.reply,
      status: final.status,
      tools: toolCallsOf(final),
      latencyMs: Math.round(performance.now() - started),
      ...(final.usage && { usage: final.usage }),
    };
    if (answer.status !== "error" || attempt >= RETRY_WAITS_MS.length)
      return answer;
    await sleep(RETRY_WAITS_MS[attempt]);
  }
}
