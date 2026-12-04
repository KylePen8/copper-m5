// @vitest-environment node
// Module 5: every Ask Copper turn is traced in Langfuse. A fake Langfuse
// records each observation (with its parent and the trace's session), and a
// mock model plays a refund conversation, so no keys and no network.
import type { LanguageModelV4StreamPart as ModelStreamPart } from "@ai-sdk/provider";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalValue } from "@/lib/ai/live";
import { costUsd } from "@/lib/ai/pricing";

type Obs = {
  name: string;
  type: string;
  attributes: Record<string, unknown>;
  parent?: Obs;
  trace: Record<string, unknown>;
  ended: boolean;
};

const lf = vi.hoisted(() => ({ obs: [] as Obs[] }));

vi.mock("@langfuse/tracing", async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const traceAttributes = new AsyncLocalStorage<Record<string, unknown>>();
  const active = new AsyncLocalStorage<Obs>();
  type Opts = { asType?: string };
  const make = (
    name: string,
    attributes: Record<string, unknown> = {},
    opts: Opts = {},
    parent: Obs | undefined = active.getStore(),
  ) => {
    const obs: Obs = {
      name,
      type: opts.asType ?? "span",
      attributes: { ...attributes },
      parent,
      trace: { ...traceAttributes.getStore() },
      ended: false,
    };
    lf.obs.push(obs);
    const self = {
      obs,
      update: (more: Record<string, unknown>) => (
        Object.assign(obs.attributes, more),
        self
      ),
      end: () => void (obs.ended = true),
      startObservation: (n: string, a?: Record<string, unknown>, o?: Opts) =>
        make(n, a, o, obs),
    };
    return self;
  };
  return {
    startObservation: (n: string, a?: Record<string, unknown>, o?: Opts) =>
      make(n, a, o),
    startActiveObservation: (
      name: string,
      fn: (o: ReturnType<typeof make>) => unknown,
      opts?: Opts,
    ) => {
      const self = make(name, {}, opts);
      return active.run(self.obs, async () => {
        try {
          return await fn(self);
        } finally {
          self.end();
        }
      });
    },
    propagateAttributes: <T>(params: Record<string, unknown>, fn: () => T) =>
      traceAttributes.run({ ...traceAttributes.getStore(), ...params }, fn),
  };
});

let model: MockLanguageModelV4;
vi.mock("@ai-sdk/google", () => ({
  createGoogleGenerativeAI: () => () => model,
}));

type StreamPart = Parameters<
  typeof convertArrayToReadableStream<ModelStreamPart>
>[0][number];

const finish = (reason: "stop" | "tool-calls"): StreamPart => ({
  type: "finish",
  finishReason: { unified: reason, raw: undefined },
  usage: {
    inputTokens: {
      total: 500,
      noCache: 500,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: 50, text: 50, reasoning: undefined },
  },
});

const says = (text: string): StreamPart[] => [
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: text },
  { type: "text-end", id: "t1" },
  finish("stop"),
];

const calls = (toolName: string, input: unknown): StreamPart[] => [
  { type: "tool-input-start", id: "call-1", toolName },
  { type: "tool-input-end", id: "call-1" },
  {
    type: "tool-call",
    toolCallId: "call-1",
    toolName,
    input: JSON.stringify(input),
  },
  finish("tool-calls"),
];

function modelStreaming(...steps: StreamPart[][]) {
  let step = 0;
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: convertArrayToReadableStream(steps[step++] ?? says("")),
    }),
  });
}

async function refundTurn(mode?: "two-agents" | "single-agent") {
  model =
    mode === "single-agent"
      ? modelStreaming(
          calls("request_refund", { orderId: "1001" }),
          says("Order 1001 is refunded: $7.99 back to your card."),
        )
      : modelStreaming(
          calls("transfer_to_refund_agent", { reason: "refund order #1001" }),
          calls("request_refund", { orderId: "1001" }),
          says("Order 1001 is refunded: $7.99 back to your card."),
        );
  vi.resetModules();
  vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "AIza-test-key");
  const { askCopper } = await import("@/lib/copper/assistant/ask");
  const { progress } = await askCopper({
    messages: [{ role: "user", content: "Please refund order #1001." }],
    useTools: true,
    desk: { limitUsd: 50, refunds: [] },
    sessionId: "conversation-1",
    ...(mode && { mode }),
  });
  return finalValue(progress);
}

const named = (name: string) => lf.obs.filter((o) => o.name === name);
const one = (name: string) => {
  const found = named(name);
  expect(found, name).toHaveLength(1);
  return found[0];
};

beforeEach(() => {
  lf.obs.length = 0;
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Langfuse tracing of Ask Copper", () => {
  it("traces a refund turn: the turn, both agents, their tool calls and model calls, in the conversation's session", async () => {
    const final = await refundTurn();
    expect(final.reply).toMatch(/refunded/);

    // One trace for the turn, named, in the conversation's session.
    const turn = one("turn");
    expect(turn.type).toBe("chain");
    expect(turn.parent).toBeUndefined();
    expect(turn.trace).toMatchObject({
      traceName: "ask-copper",
      sessionId: "conversation-1",
      tags: ["support-page", "tools", "two-agents"],
    });
    expect(turn.attributes).toMatchObject({
      input: "Please refund order #1001.",
      output: final.reply,
    });

    // Each agent inside it.
    const copper = one("Copper");
    const refund = one("Refund agent");
    for (const agent of [copper, refund]) {
      expect(agent.type).toBe("agent");
      expect(agent.parent).toBe(turn);
      expect(agent.ended).toBe(true);
    }
    expect(copper.attributes.output).toMatchObject({ handoffTo: "refund" });

    // Each tool call inside the agent that made it, with what came back.
    const handoff = one("transfer_to_refund_agent");
    expect(handoff).toMatchObject({
      type: "tool",
      parent: copper,
      ended: true,
    });
    const request = one("request_refund");
    expect(request).toMatchObject({
      type: "tool",
      parent: refund,
      ended: true,
    });
    expect(request.attributes).toMatchObject({
      input: { orderId: "1001" },
      output: { status: "refunded", amountUsd: 7.99 },
    });

    // Each model call inside its agent, with the model, tokens and cost.
    const generations = lf.obs.filter((o) => o.type === "generation");
    expect(generations.map((g) => [g.name, g.parent?.name])).toEqual([
      ["ask-copper", "Copper"],
      ["refund-agent", "Refund agent"],
    ]);
    const refundCall = generations[1];
    expect(refundCall.attributes).toMatchObject({
      model: "gemini-3.5-flash-lite",
      usageDetails: { input: 1000, output: 100, total: 1100 },
      costDetails: {
        total: costUsd("google/gemini-3.5-flash-lite", 1000, 100),
      },
    });
    expect(refundCall.ended).toBe(true);
  });

  it("adds up the turn's tokens, cost and time for the evals", async () => {
    const final = await refundTurn();
    expect(final.usage).toMatchObject({
      model: "gemini-3.5-flash-lite",
      inputTokens: 1500,
      outputTokens: 150,
      costUsd: costUsd("google/gemini-3.5-flash-lite", 1500, 150),
    });
    expect(final.usage!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("traces the single support agent (Module 5 comparison): one agent with every tool, no handoff", async () => {
    const final = await refundTurn("single-agent");
    expect(final.reply).toMatch(/refunded/);
    const turn = one("turn");
    expect(turn.trace.tags).toEqual(["support-page", "tools", "single-agent"]);
    const agents = lf.obs.filter((o) => o.type === "agent");
    expect(agents.map((a) => a.name)).toEqual(["Support agent"]);
    expect(named("transfer_to_refund_agent")).toHaveLength(0);
    expect(one("request_refund")).toMatchObject({ parent: agents[0] });
    expect(one("request_refund").attributes.output).toMatchObject({
      status: "refunded",
    });
    const generations = lf.obs.filter((o) => o.type === "generation");
    expect(generations.map((g) => g.name)).toEqual(["support-agent"]);
    expect(final.usage).toMatchObject({ inputTokens: 1000, outputTokens: 100 });
  });
});
