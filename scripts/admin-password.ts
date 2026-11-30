// pnpm admin:password: set or reset the admin sign-in on the box. See
// src/lib/admin/password-cli.ts for the options; `--help` prints them.
import { fileURLToPath } from "node:url";
import { runPasswordCli } from "../src/lib/admin/password-cli";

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

async function readStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
runPasswordCli(
  process.argv.slice(2),
  {
    askHidden: process.stdin.isTTY ? askHidden : null,
    readStdin,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  },
  repoRoot,
).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
