// Lets plain Node 24 run the worker's TypeScript without a build step or a dependency.
// Node strips the types itself; this hook only fills in the two things it can't
// resolve on its own: the "@/..." alias from tsconfig and extensionless relative
// imports ("./api" -> "./api.ts"), both of which Next and Vitest allow.
//   node --import ./worker/register.mjs worker/main.ts
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const SRC = new URL("../src/", import.meta.url);
const HAS_EXT = /\.(?:[cm]?[jt]s|json|node)$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    let spec = specifier;
    if (spec.startsWith("@/")) spec = new URL(spec.slice(2), SRC).href;
    const relative = spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("file:");
    if (relative && !HAS_EXT.test(spec) && context.parentURL) {
      const base = new URL(spec, context.parentURL).href;
      for (const suffix of [".ts", "/index.ts"]) {
        const candidate = base + suffix;
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate, context);
      }
    }
    return nextResolve(spec, context);
  },
});
