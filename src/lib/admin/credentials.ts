/**
 * The admin username and password, kept in a small JSON file on the server, outside the
 * repo: ENCORE_ADMIN_CREDENTIALS_FILE (an absolute path), default
 * ~/.config/encore/admin-credentials.json in production and the repo's gitignored
 * .data/admin-credentials.dev.json anywhere else (the file `pnpm admin:password --dev`
 * writes, and the one PM2's dev server and the tests' dev server are pinned to), so a
 * dev server never writes production's file. The file holds the username and a salted scrypt hash,
 * never the password. It is written with mode 0600 in a 0700 folder, atomically (a temp
 * file, a rename, then the folder is synced).
 *
 * - No file: the default sign-in, `admin` / `admin`, but only where
 *   ENCORE_ADMIN_ALLOW_DEFAULT is on (production's PM2 app; see ./guard.ts and the host
 *   rule in ./origin.ts). Elsewhere no file means the admin area is off.
 * - A file that can't be read, doesn't parse, or is a symbolic link: "broken". The admin
 *   area is then switched off with the reason in the server log. It never falls back to
 *   admin / admin, so damaging the file can't reopen the default. Deleting it does, on
 *   purpose: that is how a forgotten password is reset (docs/ADMIN-GUIDE.md,
 *   `pnpm admin:password`).
 *
 * Usernames and passwords are NFC-normalised when set and when checked, so the same text
 * typed on two keyboards (é as one character or as e + accent) matches.
 *
 * No Next imports, so it is unit-tested against a temp folder and used by the CLI.
 */
import {
  createHash,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
  type ScryptOptions,
} from "node:crypto";
import { promises as fs, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";

export const DEFAULT_USERNAME = "admin";
export const DEFAULT_PASSWORD = "admin";
export const MIN_NEW_PASSWORD_LENGTH = 8;
export const MAX_NEW_PASSWORD_LENGTH = 200;
export const MAX_USERNAME_LENGTH = 32;
/** Longest password or username a sign-in even compares; anything longer is just wrong. */
export const MAX_GIVEN_LENGTH = 1000;
const MAX_FILE_BYTES = 4096;

export type Credentials =
  | { kind: "default"; username: typeof DEFAULT_USERNAME }
  | { kind: "custom"; username: string; hash: string; changedAt: string | null };

export type CustomCredentials = Extract<Credentials, { kind: "custom" }>;

export type LoadedCredentials = Credentials | { kind: "broken"; reason: string };

export const DEFAULT_CREDENTIALS: Credentials = { kind: "default", username: DEFAULT_USERNAME };

/** Production's file (also pinned in ecosystem.config.cjs for encore-prod). */
export const PROD_CREDENTIALS_FILE = join(homedir(), ".config", "encore", "admin-credentials.json");
/**
 * The default anywhere but production: never production's file. In the repo (Next and
 * the CLIs run from its root), gitignored.
 */
export function devCredentialsFile(repoRoot: string = process.cwd()): string {
  return join(repoRoot, ".data", "admin-credentials.dev.json");
}

/**
 * The `pnpm admin:password` command for this sign-in file, as it works when typed:
 * `--prod`, `--dev`, or `--file <path>` for any other file (`extra`: e.g. "--reset").
 */
export function passwordCommand(file: string, extra = ""): string {
  const which =
    file === PROD_CREDENTIALS_FILE
      ? "--prod"
      : file === devCredentialsFile()
        ? "--dev"
        : `--file ${/\s/.test(file) ? JSON.stringify(file) : file}`;
  return `pnpm admin:password ${which}${extra ? ` ${extra}` : ""}`;
}

/** Where the file lives: an absolute ENCORE_ADMIN_CREDENTIALS_FILE, or the default for NODE_ENV. */
export function credentialsFile(
  env: Record<string, string | undefined> = process.env,
): { ok: true; file: string } | { ok: false; reason: string } {
  const set = env.ENCORE_ADMIN_CREDENTIALS_FILE?.trim();
  if (set) {
    if (!isAbsolute(set))
      return {
        ok: false,
        reason: `ENCORE_ADMIN_CREDENTIALS_FILE must be an absolute path (it is "${set}")`,
      };
    return { ok: true, file: set };
  }
  return {
    ok: true,
    file: env.NODE_ENV === "production" ? PROD_CREDENTIALS_FILE : devCredentialsFile(),
  };
}

/** ENCORE_ADMIN_ALLOW_DEFAULT: may admin / admin be used while there is no file? Off by default. */
export function defaultAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.ENCORE_ADMIN_ALLOW_DEFAULT?.trim() ?? "");
}

const nfc = (s: string) => s.normalize("NFC");

// -- hashing ----------------------------------------------------------------

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 } as const; // 16 MiB a check
/** The most memory one check may take (scrypt needs about 128 * N * r bytes). */
const MAX_SCRYPT_BYTES = 128 * 1024 * 1024;
const HASH =
  /^scrypt\$(\d{1,7})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]{16,64})\$([A-Za-z0-9_-]{43})$/;

function scrypt(password: string, salt: Buffer, opts: ScryptOptions & { keylen: number }) {
  const { keylen, ...o } = opts;
  return new Promise<Buffer>((ok, fail) =>
    scryptCb(
      password,
      salt,
      keylen,
      { ...o, maxmem: 128 * o.N! * o.r! + 2 * 1024 * 1024 },
      (e, k) => (e ? fail(e) : ok(k)),
    ),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/**
 * The cost parameters a stored hash may claim. A doctored file can't make one check take
 * more than MAX_SCRYPT_BYTES (128 MiB) of memory, or run p > 4 passes.
 */
function parseHash(hash: string) {
  const m = HASH.exec(hash);
  if (!m) return null;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const powerOfTwo = N > 1 && (N & (N - 1)) === 0;
  if (!powerOfTwo || N < 1024 || r < 1 || r > 16 || p < 1 || p > 4) return null;
  if (128 * N * r > MAX_SCRYPT_BYTES) return null;
  return { N, r, p, salt: Buffer.from(m[4], "base64url"), key: Buffer.from(m[5], "base64url") };
}

async function hashMatches(password: string, hash: string): Promise<boolean> {
  const h = parseHash(hash);
  if (!h) return false;
  const got = await scrypt(password, h.salt, { N: h.N, r: h.r, p: h.p, keylen: h.key.length });
  return got.length === h.key.length && timingSafeEqual(got, h.key);
}

/** Constant-time equality: both sides are hashed to the same length first. */
function sameText(a: string, b: string): boolean {
  const x = createHash("sha256").update(a, "utf8").digest();
  const y = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(x, y);
}

// A hash of a random password, so a sign-in with an unknown username still spends one scrypt.
let dummyHash: Promise<string> | null = null;

/**
 * Do this username and password match? Both are always checked (no early return on a wrong
 * username), so the answer and its timing don't say which of the two was wrong.
 */
export async function credentialsMatch(
  creds: Credentials,
  username: string,
  password: string,
): Promise<boolean> {
  if (!password || password.length > MAX_GIVEN_LENGTH || username.length > MAX_GIVEN_LENGTH)
    return false;
  const user = nfc(username.trim());
  const pass = nfc(password);
  if (creds.kind === "default") {
    const u = sameText(user, DEFAULT_USERNAME);
    const p = sameText(pass, DEFAULT_PASSWORD);
    return u && p;
  }
  const u = sameText(user, creds.username);
  const p = await hashMatches(pass, creds.hash);
  return u && p;
}

/** For a sign-in that is refused before comparing: spend the same time as a real check. */
export async function spendCheckTime(password: string): Promise<void> {
  dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
  await hashMatches(password.slice(0, MAX_GIVEN_LENGTH), await dummyHash);
}

/**
 * What the session key is derived from (with the secret and the server's scope, see
 * sessionKeys in ./guard.ts): changes whenever the username, the password or the file's
 * location changes, so every other session is signed out. `defaultEpoch` is a random
 * value the server keeps while the default is in use (./guard.ts), so a session made
 * under admin / admin doesn't come back to life when the file is deleted later.
 */
export function credentialStamp(creds: Credentials, file: string, defaultEpoch = ""): string {
  return creds.kind === "default"
    ? `default\n${file}\n${defaultEpoch}`
    : `custom\n${file}\n${creds.username}\n${creds.hash}`;
}

/** Which credentials these are, for compare-and-swap: "default", or the username and hash. */
export function credentialIdentity(creds: LoadedCredentials): string {
  if (creds.kind === "default") return "default";
  if (creds.kind === "broken") return `broken\n${creds.reason}`;
  return `custom\n${creds.username}\n${creds.hash}`;
}

// -- the file ---------------------------------------------------------------

const FileSchema = z.object({
  version: z.literal(1),
  username: z.string().min(1).max(MAX_USERNAME_LENGTH),
  hash: z.string().regex(HASH),
  changedAt: z.string().max(40).nullish(),
});

/**
 * Read on every admin request. Synchronously, on purpose: the file is under 4 KB, and a
 * sync read keeps the guard free of I/O waits (a few microseconds, no event-loop turn).
 */
export async function loadCredentials(file: string): Promise<LoadedCredentials> {
  let text: string;
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink())
      return { kind: "broken", reason: `${file} is a symbolic link, not the file itself` };
    if (!st.isFile()) return { kind: "broken", reason: `${file} is not a file` };
    if (st.size > MAX_FILE_BYTES) return { kind: "broken", reason: `${file} is too large` };
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_CREDENTIALS;
    return { kind: "broken", reason: `${file} can't be read (${(e as Error).message})` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: "broken", reason: `${file} is not valid JSON` };
  }
  const r = FileSchema.safeParse(json);
  const u = r.success ? r.data.username : "";
  if (!r.success || u !== u.trim() || u !== nfc(u) || !parseHash(r.data.hash))
    return { kind: "broken", reason: `${file} doesn't hold a username and password hash` };
  return {
    kind: "custom",
    username: r.data.username,
    hash: r.data.hash,
    changedAt: r.data.changedAt ?? null,
  };
}

// -- changing them ----------------------------------------------------------

export type NewCredentialsField = "username" | "password" | "repeat";

export const NewCredentialsSchema = z
  .object({
    username: z
      .string()
      .max(MAX_GIVEN_LENGTH)
      .transform((s) => nfc(s.trim()))
      .pipe(
        z
          .string()
          .min(1, "Type a username.")
          .max(MAX_USERNAME_LENGTH, `At most ${MAX_USERNAME_LENGTH} characters.`)
          .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "No control characters."),
      ),
    password: z
      .string()
      .max(MAX_GIVEN_LENGTH, `At most ${MAX_NEW_PASSWORD_LENGTH} characters.`)
      .transform(nfc)
      .pipe(
        z
          .string()
          .min(MIN_NEW_PASSWORD_LENGTH, `At least ${MIN_NEW_PASSWORD_LENGTH} characters.`)
          .max(MAX_NEW_PASSWORD_LENGTH, `At most ${MAX_NEW_PASSWORD_LENGTH} characters.`)
          .refine(
            (s) => s.toLowerCase() !== DEFAULT_PASSWORD,
            `It can't be "${DEFAULT_PASSWORD}".`,
          ),
      ),
    repeat: z.string().max(MAX_GIVEN_LENGTH).transform(nfc),
  })
  .refine((v) => v.password === v.repeat, {
    path: ["repeat"],
    message: "The two new passwords are different.",
  });

export type NewCredentials = { username: string; password: string };

/** Per-field messages for the form, or the checked values. */
export function checkNewCredentials(
  input: unknown,
):
  | { ok: true; value: NewCredentials }
  | { ok: false; fields: Partial<Record<NewCredentialsField, string>> } {
  const r = NewCredentialsSchema.safeParse(input);
  if (r.success)
    return { ok: true, value: { username: r.data.username, password: r.data.password } };
  const fields: Partial<Record<NewCredentialsField, string>> = {};
  for (const issue of r.error.issues) {
    const f = issue.path[0];
    if ((f === "username" || f === "password" || f === "repeat") && !fields[f])
      fields[f] = issue.message;
  }
  if (!Object.keys(fields).length) fields.password = "Check the new username and password.";
  return { ok: false, fields };
}

/** The file changed between the form's check and the write: nothing was saved. */
export class CredentialsChangedError extends Error {
  constructor() {
    super("The admin username or password was changed meanwhile; nothing was saved.");
    this.name = "CredentialsChangedError";
  }
}

let writing: Promise<unknown> = Promise.resolve();

/**
 * Write new credentials: the folder is created 0700 if missing, the file 0600, through a
 * temp file and a rename, so a reader sees the old file or the new one, never half of one;
 * then the folder is synced so the rename survives a power cut. Changes are queued, one at
 * a time, within this process.
 *
 * `expect` (credentialIdentity of what the caller checked the current password against)
 * makes it a compare-and-swap: inside the queue the file is read again, and if it no
 * longer matches, CredentialsChangedError and nothing is written. Two changes made at
 * once can't both win.
 */
export function saveCredentials(
  file: string,
  value: NewCredentials,
  opts: { expect?: string; now?: Date } = {},
): Promise<CustomCredentials> {
  const run = async (): Promise<CustomCredentials> => {
    if (opts.expect !== undefined) {
      const current = await loadCredentials(file);
      if (credentialIdentity(current) !== opts.expect) throw new CredentialsChangedError();
    }
    const username = nfc(value.username.trim());
    const hash = await hashPassword(nfc(value.password));
    const changedAt = (opts.now ?? new Date()).toISOString();
    const body = `${JSON.stringify({ version: 1, username, hash, changedAt }, null, 2)}\n`;
    const dir = dirname(file);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(tmp, "wx", 0o600);
      await handle.writeFile(body, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, file);
    } catch (e) {
      await handle?.close().catch(() => {});
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    await syncDir(dir);
    return { kind: "custom", username, hash, changedAt };
  };
  const next = writing.then(run, run);
  writing = next.catch(() => {});
  return next;
}

/** Remove the file (back to the default, where allowed). Queued like a save. */
export function deleteCredentials(file: string): Promise<boolean> {
  const run = async () => {
    try {
      await fs.rm(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
    await syncDir(dirname(file));
    return true;
  };
  const next = writing.then(run, run);
  writing = next.catch(() => {});
  return next;
}

async function syncDir(dir: string): Promise<void> {
  const d = await fs.open(dir, "r").catch(() => null);
  if (!d) return;
  try {
    await d.sync();
  } catch {
    // Some file systems can't sync a folder; the rename is still done.
  } finally {
    await d.close().catch(() => {});
  }
}
