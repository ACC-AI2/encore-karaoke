// `pnpm test:integration`: the Supabase room client against the REAL project
// (network, real Auth/PostgREST/Realtime). Loads .env.local itself; every test
// skips when SUPABASE_SECRET_KEY is absent. Not part of `pnpm test`.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

if (existsSync(".env.local")) process.loadEnvFile(".env.local");

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["src/**/*.integration.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    // List every test, and always print the measurement report the suite logs in afterAll.
    reporters: ["verbose"],
    silent: false,
    onConsoleLog: () => true,
  },
});
