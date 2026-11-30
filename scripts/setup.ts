// pnpm encore:setup: guided first-time setup; `--check` reports without changing anything.
// The flow is in ./setup-lib.ts; this file connects it to the terminal, child processes
// and the network. (Not `pnpm setup`: that name is pnpm's own command.)
import { spawn } from "node:child_process";
import { homedir, networkInterfaces } from "node:os";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, runCheck, runSetup, USAGE, type SetupDeps } from "./setup-lib";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** Reads one line from the terminal without echoing it. */
function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const done = (fail?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stdout.write("\n");
      if (fail) reject(fail);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new Error("Cancelled."));
        if (ch === "\u007f" || ch === "\b") value = [...value].slice(0, -1).join("");
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

const run: SetupDeps["run"] = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: repoRoot,
      env: opts.env as NodeJS.ProcessEnv,
      stdio: [
        opts.input !== undefined ? "pipe" : "inherit",
        opts.capture ? "pipe" : "inherit",
        opts.capture ? "pipe" : "inherit",
      ],
    });
    let out = "";
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (out += d));
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    child.on("error", () => resolve({ code: null, out }));
    child.on("close", (code) => resolve({ code, out }));
  });

const parsed = parseArgs(process.argv.slice(2), process.env, repoRoot);
if (!parsed.ok) {
  console.error(`${parsed.error}\n\n${USAGE}`);
  process.exit(2);
}
const options = parsed.options;
if (options.mode === "help") {
  console.log(USAGE);
  process.exit(0);
}

const deps: SetupDeps = {
  repoRoot,
  env: process.env,
  interactive,
  out: (line) => console.log(line),
  ask,
  askHidden: interactive ? askHidden : ask,
  run,
  fetch: globalThis.fetch,
  interfaces: () => networkInterfaces(),
  nodeVersion: process.version,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  homedir: homedir(),
};

(options.mode === "check" ? runCheck(options, deps) : runSetup(options, deps)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
