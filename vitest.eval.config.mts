// npm run eval: the golden-set evals in evals/, with real model calls. Kept
// apart from npm test, which needs no keys and makes no network calls.
import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// On your computer the keys are in .env.local; on GitHub they come from the
// repo's Actions secrets.
if (existsSync(".env.local")) process.loadEnvFile(".env.local");

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    environment: "node",
    include: ["evals/**/*.eval.ts"],
    testTimeout: 20 * 60_000,
  },
});
