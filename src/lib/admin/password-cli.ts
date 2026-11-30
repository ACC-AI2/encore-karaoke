/**
 * `pnpm admin:password`: set or reset the admin sign-in on the box itself, through the same
 * store code as the Account page (./credentials.ts). For a forgotten password, and for when
 * the admin area can't be reached in a browser (production on 127.0.0.1 behind the tunnel).
 *
 *   pnpm admin:password --prod              set production's (asks twice, or one line on stdin)
 *   pnpm admin:password --dev --user sam    set the dev server's, with a new username
 *   pnpm admin:password --prod --reset      delete production's file: admin / admin again
 *   pnpm admin:password --file /abs/path    any other file
 *
 * The change counts at once (the server reads the file on every request) and signs every
 * session out. No Next imports: plain Node runs it (scripts/admin-password.ts).
 */
import { isAbsolute } from "node:path";
import {
  checkNewCredentials,
  DEFAULT_USERNAME,
  deleteCredentials,
  devCredentialsFile,
  loadCredentials,
  PROD_CREDENTIALS_FILE,
  saveCredentials,
} from "./credentials";

export interface CliIo {
  /** Asks for a secret on the terminal without echoing it; null when stdin isn't a terminal. */
  askHidden: ((prompt: string) => Promise<string>) | null;
  /** All of stdin (when it isn't a terminal). */
  readStdin(): Promise<string>;
  out(line: string): void;
  err(line: string): void;
}

export const USAGE = `Usage: pnpm admin:password (--prod | --dev | --file <absolute path>) [--user <name>] [--reset]
  --prod    production's sign-in file (${PROD_CREDENTIALS_FILE})
  --dev     the dev server's (.data/admin-credentials.dev.json in the repo)
  --user    the username (default: the current one, or "admin")
  --reset   delete the file instead: production goes back to admin / admin (home only),
            the dev server's admin area is off until a password is set
The new password is asked twice on a terminal, or read as one line from stdin.`;

export async function runPasswordCli(argv: string[], io: CliIo, repoRoot: string): Promise<number> {
  const targets: string[] = [];
  let user: string | null = null;
  let reset = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--prod") targets.push(PROD_CREDENTIALS_FILE);
    else if (a === "--dev") targets.push(devCredentialsFile(repoRoot));
    else if (a === "--file") targets.push(argv[++i] ?? "");
    else if (a === "--user") user = argv[++i] ?? "";
    else if (a === "--reset") reset = true;
    else if (a === "--help" || a === "-h") {
      io.out(USAGE);
      return 0;
    } else {
      io.err(`Unknown option: ${a}\n${USAGE}`);
      return 2;
    }
  }
  if (targets.length !== 1 || !targets[0]) {
    io.err(`Say which sign-in file: exactly one of --prod, --dev or --file.\n${USAGE}`);
    return 2;
  }
  const file = targets[0];
  if (!isAbsolute(file)) {
    io.err(`--file must be an absolute path (got "${file}").`);
    return 2;
  }

  if (reset) {
    const removed = await deleteCredentials(file);
    io.out(
      removed
        ? `Deleted ${file}. Every admin session there is signed out. Production goes back to admin / admin (home addresses only); a server without ENCORE_ADMIN_ALLOW_DEFAULT keeps its admin area off until a password is set.`
        : `There was no file at ${file}; nothing changed.`,
    );
    return 0;
  }

  const current = await loadCredentials(file);
  const username = user ?? (current.kind === "custom" ? current.username : DEFAULT_USERNAME);
  let password: string;
  let repeat: string;
  if (io.askHidden) {
    password = await io.askHidden("New admin password: ");
    repeat = await io.askHidden("Same again: ");
  } else {
    password = (await io.readStdin()).split(/\r?\n/)[0] ?? "";
    repeat = password;
  }
  const checked = checkNewCredentials({ username, password, repeat });
  if (!checked.ok) {
    for (const [field, message] of Object.entries(checked.fields))
      io.err(`${field === "repeat" ? "repeat" : field}: ${message}`);
    io.err("Nothing was changed.");
    return 1;
  }
  await saveCredentials(file, checked.value);
  io.out(
    `Saved the admin sign-in for "${checked.value.username}" in ${file}. Every admin session there is signed out; sign in with the new password.`,
  );
  return 0;
}
