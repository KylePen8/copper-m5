import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { startObservation } from "@langfuse/tracing";
import { embedMany, generateText, Output, streamText } from "ai";
import type { z } from "zod";
import {
  defaultModel,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  MODELS,
  type ModelId,
} from "@/lib/ai/models";
import { costUsd } from "@/lib/ai/pricing";

// Every model call in the app goes through this file, so each one is logged
// with its tokens, cost and how long it took. The log goes to the terminal
// running the app, as a line starting "[ai_calls]".
// Module 5: each call is also a Langfuse observation (a "generation", or an
// "embedding" for search) with its input, output, tokens, cost and time. It
// sits inside whatever is running it, like an agent in Ask Copper. Without
// the Langfuse keys, nothing is sent (lib/ai/langfuse.ts).

export class AiNotConfiguredError extends Error {
  constructor() {
    super(
      "Set up AI to use this feature: add GOOGLE_GENERATIVE_AI_API_KEY to .env.local.",
    );
    this.name = "AiNotConfiguredError";
  }
}

export function isAiConfigured(): boolean {
  return Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY);
}

/** Which module and feature made the call, for the ai_calls log. */
export type CallInfo = { module: number; feature: string; model?: ModelId };

// Omit that keeps generateText's "prompt or messages" union intact.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
type TextOptions = DistributiveOmit<
  Parameters<typeof generateText>[0],
  "model" | "output"
>;

export type AiCallRow = {
  module: number;
  feature: string;
  model: ModelId | typeof EMBEDDING_MODEL;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number;
  ok: boolean;
  created_at: string;
};

function google() {
  const googleKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
  if (!googleKey) throw new AiNotConfiguredError();
  return createGoogleGenerativeAI({ apiKey: googleKey });
}

/** Google's own name for a model, like "gemini-3.5-flash-lite". */
export function googleModelName(model: ModelId): string {
  const entry = MODELS.find((m) => m.id === model);
  return entry && "googleId" in entry
    ? entry.googleId
    : model.slice("google/".length);
}

function languageModel(model: ModelId) {
  return google()(googleModelName(model));
}

/** What the model was given, for Langfuse: its instructions and messages or prompt. */
function inputOf(options: object) {
  const o = options as Record<string, unknown>;
  return {
    instructions: o.instructions ?? o.system,
    messages: o.messages ?? o.prompt,
  };
}

/**
 * Starts a Langfuse generation for one model call. Call the returned
 * function when the call ends, with its ai_calls row and output.
 */
function observeGeneration(info: CallInfo, model: ModelId, input: unknown) {
  const generation = startObservation(
    info.feature,
    {
      model: googleModelName(model),
      input,
      metadata: { module: info.module, feature: info.feature },
    },
    { asType: "generation" },
  );
  return (row: AiCallRow, output?: unknown) => {
    generation.update({
      output,
      level: row.ok ? "DEFAULT" : "ERROR",
      ...(row.input_tokens !== null &&
        row.output_tokens !== null && {
          usageDetails: {
            input: row.input_tokens,
            output: row.output_tokens,
            total: row.input_tokens + row.output_tokens,
          },
        }),
      ...(row.cost_usd !== null && { costDetails: { total: row.cost_usd } }),
    });
    generation.end();
  };
}

/** Prints one line per model call, so the cost and time are visible. */
async function logCall(row: AiCallRow): Promise<void> {
  console.info("[ai_calls]", JSON.stringify(row));
}

type Usage = { inputTokens?: number; outputTokens?: number };

/** Builds the ai_calls row for a call that started at `started`. */
function rowFor(info: CallInfo, model: ModelId, started: number) {
  return (ok: boolean, usage?: Usage): AiCallRow => {
    const input = usage?.inputTokens ?? null;
    const output = usage?.outputTokens ?? null;
    return {
      module: info.module,
      feature: info.feature,
      model,
      input_tokens: input,
      output_tokens: output,
      cost_usd:
        input !== null && output !== null
          ? costUsd(model, input, output)
          : null,
      latency_ms: Math.round(performance.now() - started),
      ok,
      created_at: new Date().toISOString(),
    };
  };
}

async function tracked<T extends { usage: Usage }>(
  info: CallInfo,
  input: unknown,
  run: (model: ModelId) => Promise<T>,
  outputOf: (result: T) => unknown,
): Promise<T> {
  const model = info.model ?? defaultModel();
  const row = rowFor(info, model, performance.now());
  const end = observeGeneration(info, model, input);
  try {
    const result = await run(model);
    const done = row(true, result.usage);
    end(done, outputOf(result));
    await logCall(done);
    return result;
  } catch (error) {
    const failed = row(false);
    end(failed, error instanceof Error ? error.message : String(error));
    if (!(error instanceof AiNotConfiguredError)) await logCall(failed);
    throw error;
  }
}

/** Generates text. Example: callText({ module: 3, feature: "support-answer" }, { prompt }) */
export async function callText(info: CallInfo, options: TextOptions) {
  return tracked(
    info,
    inputOf(options),
    (model) => generateText({ ...options, model: languageModel(model) }),
    (result) => result.text,
  );
}

/** Generates an object that matches a zod schema; read it from `result.output`. */
export async function callObject<Schema extends z.ZodType>(
  info: CallInfo,
  options: TextOptions & { schema: Schema },
) {
  const { schema, ...rest } = options;
  const result = await tracked(
    info,
    inputOf(rest),
    (model) =>
      generateText({
        ...rest,
        model: languageModel(model),
        output: Output.object({ schema }),
      }),
    (result) => result.output,
  );
  // Spreading `rest` loses generateText's output type; Output.object has
  // already validated it against `schema`, so restore the type here.
  return result as typeof result & { output: z.infer<Schema> };
}

/**
 * Embeds many texts in one go; read `result.embeddings` (same order as `values`).
 * Example: callEmbedMany({ module: 3, feature: "embed-docs" }, passages)
 */
export async function callEmbedMany(
  info: Omit<CallInfo, "model">,
  values: string[],
) {
  const started = performance.now();
  const embedding = startObservation(
    info.feature,
    {
      model: EMBEDDING_MODEL.slice("google/".length),
      input: values,
      metadata: { module: info.module, feature: info.feature },
    },
    { asType: "embedding" },
  );
  // Google doesn't report tokens for embeddings, so tokens and cost are null.
  const log = (ok: boolean) => {
    embedding.update({ level: ok ? "DEFAULT" : "ERROR" });
    embedding.end();
    return logCall({
      module: info.module,
      feature: info.feature,
      model: EMBEDDING_MODEL,
      input_tokens: null,
      output_tokens: null,
      cost_usd: null,
      latency_ms: Math.round(performance.now() - started),
      ok,
      created_at: new Date().toISOString(),
    });
  };
  try {
    const result = await embedMany({
      model: google().embedding(EMBEDDING_MODEL.slice("google/".length)),
      values,
      providerOptions: {
        google: { outputDimensionality: EMBEDDING_DIMENSIONS },
      },
    });
    await log(true);
    return result;
  } catch (error) {
    if (!(error instanceof AiNotConfiguredError)) await log(false);
    throw error;
  }
}

type StreamOptions = DistributiveOmit<
  Parameters<typeof streamText>[0],
  "model" | "output" | "onFinish" | "onError"
>;

/**
 * Streams a reply: read `result.fullStream` to see each step as it happens
 * (thinking, tool calls, tool results, text). Logged to ai_calls when it ends.
 * Example: callStream({ module: 2, feature: "ask-copper" }, { messages })
 */
export function callStream(info: CallInfo, options: StreamOptions) {
  const model = info.model ?? defaultModel();
  const row = rowFor(info, model, performance.now());
  const end = observeGeneration(info, model, inputOf(options));
  return streamText({
    ...options,
    model: languageModel(model),
    onFinish: ({ totalUsage, text, steps }) => {
      const done = row(true, totalUsage);
      end(done, {
        text,
        toolCalls: steps.flatMap((step) =>
          step.toolCalls.map((call) => ({
            name: call.toolName,
            input: call.input,
          })),
        ),
      });
      return logCall(done);
    },
    onError: ({ error }) => {
      const failed = row(false);
      end(failed, error instanceof Error ? error.message : String(error));
      return logCall(failed);
    },
  });
}

// Asking for some thinking (rather than letting the model decide) is what
// makes Gemini write a summary even for an easy question.
const THINKING = { includeThoughts: true, thinkingBudget: 1024 };

/**
 * Asks Gemini to include a summary of its thinking in the stream (as
 * reasoning parts). Other models ignore it. Pass as `providerOptions`.
 */
export const THOUGHT_SUMMARIES = {
  google: { thinkingConfig: THINKING },
};
