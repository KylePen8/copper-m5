"use server";

// The server action the Ask Copper chat calls. It streams the conversation to
// the model through callStream (lib/ai/call.ts), with or without the tools,
// and sends back each step as it happens, so the panel can show Copper
// thinking and using its tools.
// Module 4: on the Support page the chat also sends the Refund Console's
// "desk" (the auto-refund limit and the refunds so far) and which agent is
// talking. Copper can hand the conversation to the Refund agent, a second
// agent with its own instructions and tools, and the Refund agent can hand it
// back. The agent that ends the turn answers the next message too.
// Module 5: each turn is one Langfuse trace ("ask-copper"; its top step is
// "turn"), in a session per
// conversation. Inside it, each agent is an "agent" observation holding its
// model call (a generation, from lib/ai/call.ts) and each of its tool calls,
// with tokens, cost and time. The turn's total tokens, cost and time also
// come back in progress.usage, for the evals.
import {
  type LangfuseAgent,
  type LangfuseTool,
  propagateAttributes,
  startActiveObservation,
} from "@langfuse/tracing";
import { hasToolCall, stepCountIs } from "ai";
import { after } from "next/server";
import { callStream, googleModelName, THOUGHT_SUMMARIES } from "@/lib/ai/call";
import { flushLangfuse } from "@/lib/ai/langfuse";
import { createLive, type Live } from "@/lib/ai/live";
import { defaultModel } from "@/lib/ai/models";
import { costUsd } from "@/lib/ai/pricing";
import {
  COPPER_HANDOFF,
  COPPER_INSTRUCTIONS,
  REFUND_AGENT_INSTRUCTIONS,
  SINGLE_AGENT_INSTRUCTIONS,
} from "@/lib/copper/assistant/instructions";
import {
  type Agent,
  AGENT_NAMES,
  type Progress,
  type ToolStep,
} from "@/lib/copper/assistant/progress";
import {
  copperTools,
  refundAgentTools,
  singleAgentTools,
  transferToRefundAgent,
} from "@/lib/copper/assistant/tools";
import type { Desk } from "@/lib/copper/orders";

export type ChatMessage = { role: "user" | "assistant"; content: string };

export type AskCopperRequest = {
  messages: ChatMessage[];
  useTools: boolean;
  /** The Refund Console's limit and refunds (Support page only). */
  desk?: Desk;
  /** Who answers first: whoever ended the last turn. Copper by default. */
  agent?: Agent;
  /** One id per conversation, so Langfuse groups its turns in a session. */
  sessionId?: string;
  /**
   * Module 5: "two-agents" (Copper and the Refund agent, the default) or
   * "single-agent" (one support agent with every tool), for the evals.
   */
  mode?: AgentMode;
};

export type AgentMode = "two-agents" | "single-agent";

/** The single support agent's name in Langfuse. */
const SINGLE_AGENT_NAME = "Support agent";

export type AskCopperResult = { progress: Live<Progress> };

/** At most this many model steps (tool calls plus the reply) per agent. */
const MAX_STEPS = 5;

/** Copper → Refund agent → Copper at most, so a turn can't bounce forever. */
const MAX_HANDOFFS = 2;

const HANDOFF_TOOLS: Record<string, Agent> = {
  transfer_to_refund_agent: "refund",
  transfer_to_copper: "copper",
};

// A handoff ends the agent's turn: the other agent answers.
const STOP = [
  stepCountIs(MAX_STEPS),
  hasToolCall("transfer_to_refund_agent", "transfer_to_copper"),
];

const SORRY = "Sorry, something went wrong on my end. Please try again.";

/** The single support agent: every tool, no handoffs (Module 5). */
function singleAgentCall(messages: ChatMessage[], desk: Desk) {
  return callStream(
    { module: 5, feature: "support-agent" },
    {
      messages,
      providerOptions: THOUGHT_SUMMARIES,
      instructions: SINGLE_AGENT_INSTRUCTIONS,
      tools: singleAgentTools(desk),
      stopWhen: stepCountIs(MAX_STEPS),
    },
  );
}

/** One agent's call: its instructions and only its own tools. */
function agentCall(agent: Agent, messages: ChatMessage[], desk?: Desk) {
  if (agent === "refund" && desk)
    return callStream(
      { module: 4, feature: "refund-agent" },
      {
        messages,
        providerOptions: THOUGHT_SUMMARIES,
        instructions: REFUND_AGENT_INSTRUCTIONS,
        tools: refundAgentTools(desk),
        stopWhen: STOP,
      },
    );
  return callStream(
    { module: 2, feature: "ask-copper" },
    {
      messages,
      providerOptions: THOUGHT_SUMMARIES,
      instructions: desk
        ? `${COPPER_INSTRUCTIONS}\n\n${COPPER_HANDOFF}`
        : COPPER_INSTRUCTIONS,
      tools: desk
        ? { ...copperTools, transfer_to_refund_agent: transferToRefundAgent }
        : copperTools,
      stopWhen: STOP,
    },
  );
}

/** Runs `task` after the reply is sent; outside a request (tests, evals), now. */
function afterReply(task: () => Promise<void>) {
  try {
    after(task);
  } catch {
    void task();
  }
}

export async function askCopper({
  messages,
  useTools,
  desk,
  agent = "copper",
  sessionId,
  mode = "two-agents",
}: AskCopperRequest): Promise<AskCopperResult> {
  const { live, update, done } = createLive<Progress>();
  const first: Agent = desk && useTools ? agent : "copper";
  const progress: Progress = {
    steps: [],
    reply: "",
    status: "working",
    agent: first,
  };
  // A fresh copy each time, so earlier updates never change underneath the
  // panel.
  const snapshot = (): Progress => ({
    ...progress,
    steps: progress.steps.map((step) => ({ ...step })),
  });
  // Tool call ids are per agent call, so each call's are kept apart.
  let call = 0;
  // The turn's tokens and cost, added up over every agent call.
  const model = defaultModel();
  const started = performance.now();
  const totals = { inputTokens: 0, outputTokens: 0 };
  const usage = () => ({
    model: googleModelName(model),
    ...totals,
    costUsd: costUsd(model, totals.inputTokens, totals.outputTokens),
    latencyMs: Math.round(performance.now() - started),
  });
  const toolStep = (id: string) =>
    progress.steps.find(
      (step): step is ToolStep =>
        step.type === "tool" && step.id === `${call}:${id}`,
    );

  /** Reads one agent's stream into progress. Returns who to hand off to. */
  async function follow(
    current: Agent,
    result: ReturnType<typeof callStream>,
    trace?: LangfuseAgent,
  ): Promise<Agent | undefined> {
    let handoff: Agent | undefined;
    // Each tool call is a Langfuse "tool" observation inside the agent.
    const tools = new Map<string, LangfuseTool>();
    const toolTrace = (id: string, name: string, input: unknown) => {
      if (!trace || tools.has(id)) return;
      tools.set(
        id,
        trace.startObservation(name, { input }, { asType: "tool" }),
      );
    };
    const endTool = (id: string, output: unknown, failed = false) => {
      tools.get(id)?.update({ output, ...(failed && { level: "ERROR" }) });
      tools.get(id)?.end();
      tools.delete(id);
    };
    for await (const part of result.fullStream) {
      switch (part.type) {
        case "reasoning-delta": {
          const last = progress.steps.at(-1);
          if (last?.type === "thinking" && last.agent === current)
            last.text += part.text;
          else
            progress.steps.push({
              type: "thinking",
              text: part.text,
              agent: current,
            });
          break;
        }
        case "tool-input-start":
          progress.steps.push({
            type: "tool",
            id: `${call}:${part.id}`,
            agent: current,
            name: part.toolName,
            state: "calling",
          });
          break;
        case "tool-call": {
          toolTrace(part.toolCallId, part.toolName, part.input);
          const step = toolStep(part.toolCallId);
          if (step) step.input = part.input;
          else
            progress.steps.push({
              type: "tool",
              id: `${call}:${part.toolCallId}`,
              agent: current,
              name: part.toolName,
              state: "calling",
              input: part.input,
            });
          break;
        }
        case "tool-result": {
          endTool(part.toolCallId, part.output);
          const step = toolStep(part.toolCallId);
          if (step) Object.assign(step, { output: part.output, state: "done" });
          if (part.toolName in HANDOFF_TOOLS)
            handoff = HANDOFF_TOOLS[part.toolName];
          break;
        }
        case "tool-error": {
          const step = toolStep(part.toolCallId);
          const message =
            part.error instanceof Error
              ? part.error.message
              : String(part.error);
          if (step) Object.assign(step, { output: message, state: "error" });
          endTool(part.toolCallId, message, true);
          break;
        }
        case "text-delta":
          progress.reply += part.text;
          break;
        case "error":
          throw part.error;
        default:
          continue;
      }
      update(snapshot());
    }
    const used = await result.totalUsage;
    totals.inputTokens += used.inputTokens ?? 0;
    totals.outputTokens += used.outputTokens ?? 0;
    for (const id of [...tools.keys()]) endTool(id, "no result");
    return handoff;
  }

  // The single support agent needs the desk (Support page) to do refunds.
  const single = mode === "single-agent" && useTools && desk;

  /** One agent's call, traced as a Langfuse "agent" observation. */
  const runAgent = (current: Agent) =>
    startActiveObservation(
      single ? SINGLE_AGENT_NAME : AGENT_NAMES[current],
      async (trace) => {
        const next = await follow(
          current,
          single
            ? singleAgentCall(messages, desk)
            : agentCall(current, messages, desk),
          trace,
        );
        trace.update({
          output: { reply: progress.reply, ...(next && { handoffTo: next }) },
        });
        return next;
      },
      { asType: "agent" },
    );

  // Read the stream in the background, so the panel gets the first update now.
  // The whole turn is one Langfuse trace, in this conversation's session.
  const question = messages.at(-1)?.content ?? "";
  const turn = () =>
    startActiveObservation(
      "turn",
      async (trace) => {
        trace.update({ input: question });
        await answer();
        trace.update({
          output: progress.reply,
          metadata: { status: progress.status, usage: progress.usage },
          ...(progress.status === "error" && { level: "ERROR" }),
        });
      },
      { asType: "chain" },
    );
  const finished = propagateAttributes(
    {
      traceName: "ask-copper",
      ...(sessionId && { sessionId }),
      tags: [
        desk ? "support-page" : "site",
        useTools ? "tools" : "no-tools",
        mode,
      ],
      metadata: { useTools, mode, firstAgent: first, ...(desk && { desk }) },
    },
    turn,
  );
  // Send the trace to Langfuse after the reply, so the customer never waits.
  afterReply(async () => {
    await finished;
    try {
      await flushLangfuse();
    } catch (error) {
      console.warn(
        "[langfuse] could not send the trace:",
        error instanceof Error ? error.message : error,
      );
    }
  });

  return { progress: live };

  async function answer() {
    try {
      if (!useTools) {
        // Without tools, send no instructions either: "always use your
        // tools" with no tools makes the model answer with nothing.
        await follow(
          "copper",
          callStream(
            { module: 2, feature: "ask-copper" },
            { messages, providerOptions: THOUGHT_SUMMARIES },
          ),
        );
      } else {
        let current: Agent = single ? "copper" : first;
        for (let handoffs = 0; ; handoffs++) {
          const next = await runAgent(current);
          if (single) break;
          if (!next || next === current || handoffs >= MAX_HANDOFFS) break;
          progress.steps.push({ type: "handoff", from: current, to: next });
          progress.agent = current = next;
          progress.reply = "";
          call++;
          update(snapshot());
        }
      }
      progress.status = "done";
      if (!progress.reply.trim()) progress.reply = SORRY;
    } catch {
      progress.status = "error";
      if (!progress.reply.trim()) progress.reply = SORRY;
    }
    progress.usage = usage();
    done(snapshot());
  }
}
