import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "jsdom",
    // The database tests build a fresh Postgres (PGlite) per file in their hooks: allow a
    // busy machine 30 s (a test that needs more says so itself).
    hookTimeout: 30_000,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "supabase/tests/**/*.test.ts", "scripts/**/*.test.ts"],
    // *.integration.test.ts talk to the real Supabase project: `pnpm test:integration`.
    exclude: ["e2e/**", "node_modules/**", ".next/**", "**/*.integration.test.ts"],
  },
});
