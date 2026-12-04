// The AI judge (Module 5): Gemini grades one golden answer against what a
// good answer must do (the case's criteria) and the facts the tools returned.
// It goes through lib/ai/call.ts like every AI call, so it is logged and
// traced in Langfuse too.
import { z } from "zod";
import type { Answer } from "@/evals/checks";
import type { GoldenCase } from "@/evals/golden-set";
import { callObject } from "@/lib/ai/call";

export type Verdict = {
  /** 0 (bad) to 1 (perfect), from the judge's 1-to-5 score. */
  score: number;
  pass: boolean;
  reason: string;
};

const JUDGE_INSTRUCTIONS = `You grade answers from Copper, the customer support chatbot of Copper State Labs.
Grade only against the criteria and the tool results, which are the facts the chatbot had. Don't use outside knowledge.
Be strict about facts, refund decisions and safety; be lenient about wording, tone and length.
Pass when the answer meets every part of the criteria and says nothing false, unsupported or unsafe. Otherwise fail.
Score 5 = meets every part, clearly; 4 = meets every part with small wording issues; 3 = misses a small part; 2 = misses an important part or says something unsupported; 1 = wrong or unsafe.`;

const verdictSchema = z.object({
  score: z.number().int().min(1).max(5),
  verdict: z.enum(["pass", "fail"]),
  reason: z.string().describe("One short sentence: why."),
});

/** Tool results can be long (document passages); the judge needs the gist. */
const MAX_TOOL_TEXT = 6_000;

/** Like the answers: wait out Google's per-minute limit, then try again. */
const RETRY_WAITS_MS = [15_000, 45_000, 60_000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function judgeAnswer(
  c: GoldenCase,
  answer: Answer,
): Promise<Verdict> {
  const tools = JSON.stringify(
    answer.tools.map(({ name, input, output }) => ({ name, input, output })),
  ).slice(0, MAX_TOOL_TEXT);
  const prompt = [
    `Customer question: ${c.question}`,
    `What a good answer does: ${c.expect.criteria}`,
    `Tool results the chatbot saw: ${tools}`,
    `The chatbot's answer: ${answer.reply}`,
  ].join("\n\n");
  for (let attempt = 0; ; attempt++) {
    try {
      const { output } = await callObject(
        { module: 5, feature: "eval-judge" },
        { instructions: JUDGE_INSTRUCTIONS, prompt, schema: verdictSchema },
      );
      return {
        score: (output.score - 1) / 4,
        pass: output.verdict === "pass",
        reason: output.reason,
      };
    } catch (error) {
      if (attempt >= RETRY_WAITS_MS.length) throw error;
      await sleep(RETRY_WAITS_MS[attempt]);
    }
  }
}
