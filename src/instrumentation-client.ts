// Runs in the browser before the app hydrates (Next's instrumentation-client convention).
//
// Zod 4 probes whether eval is allowed with `try { Function("") } catch {}` the first
// time it parses an object, to decide whether to JIT-compile its parsers. The
// production CSP has no 'unsafe-eval' (next.config.ts), so the probe fails as intended,
// but the browser still logs and reports a CSP violation for it on every page.
// jitless skips the probe and uses the interpreter, which is all Encore's small schemas need.
import { config } from "zod";

config({ jitless: true });
