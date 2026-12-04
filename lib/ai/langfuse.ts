// Langfuse (Module 5): observability for Ask Copper. Every AI call, each
// agent and each tool call goes to Langfuse with its tokens, cost and time,
// and the golden-set evals keep their scores there.
// It is optional: without the keys nothing is sent and the app works.
//
// The Langfuse SDK sends traces with OpenTelemetry. instrumentation.ts calls
// startLangfuse() once when the server starts; the evals call it themselves.
// The keys stay on the server.
import { LangfuseClient } from "@langfuse/client";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

/** True when LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are set. */
export function isLangfuseConfigured(): boolean {
  return Boolean(
    process.env.LANGFUSE_PUBLIC_KEY?.trim() &&
    process.env.LANGFUSE_SECRET_KEY?.trim(),
  );
}

/** Your Langfuse region, from LANGFUSE_BASE_URL. The default is the EU cloud. */
export function langfuseBaseUrl(): string {
  return process.env.LANGFUSE_BASE_URL?.trim() || "https://cloud.langfuse.com";
}

const keys = () => ({
  publicKey: process.env.LANGFUSE_PUBLIC_KEY!.trim(),
  secretKey: process.env.LANGFUSE_SECRET_KEY!.trim(),
  baseUrl: langfuseBaseUrl(),
});

// One processor per server process. Next.js can load this file more than
// once (instrumentation and each route), so it is kept on globalThis.
const store = globalThis as typeof globalThis & {
  __langfuseProcessor?: LangfuseSpanProcessor;
  __langfuseClient?: LangfuseClient;
};

/** Starts sending traces to Langfuse, once per process. Does nothing without keys. */
export function startLangfuse(): void {
  if (store.__langfuseProcessor || !isLangfuseConfigured()) return;
  const processor = new LangfuseSpanProcessor(keys());
  new NodeTracerProvider({ spanProcessors: [processor] }).register();
  store.__langfuseProcessor = processor;
}

/** Sends what is waiting. Serverless functions can stop right after a reply. */
export async function flushLangfuse(): Promise<void> {
  await store.__langfuseProcessor?.forceFlush();
  await store.__langfuseClient?.flush();
}

/** The Langfuse client for scores and experiments (the evals), or null without keys. */
export function langfuseClient(): LangfuseClient | null {
  if (!isLangfuseConfigured()) return null;
  store.__langfuseClient ??= new LangfuseClient(keys());
  return store.__langfuseClient;
}
