/**
 * The one admin guard. Every admin page calls `requireAdminPage()` in the component
 * that loads its data, and every admin server action goes through `adminAction()`
 * (./action.ts), which calls `assertAdmin()` before anything else; `login` and
 * `logout` call `admitRequest()` themselves. Nothing relies on a proxy/middleware, on
 * the URL path (an action can be POSTed to any path) or on a page having been
 * rendered first.
 *
 * While the password is still the default admin / admin, a session opens the Account
 * page only: every other page redirects there and every other action refuses with
 * "change_password". Such a session lasts at most an hour.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { readAdminConfig, type AdminConfig } from "./config";
import { credentialStamp, loadCredentials, passwordCommand, type Credentials } from "./credentials";
import { cookieSecure, originAllowed, requestOrigin, type RequestOrigin } from "./origin";
import {
  DEFAULT_SESSION_TTL_SECONDS,
  DEVICE_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  sessionScope,
  signDevice,
  signSession,
  verifyDevice,
  verifySession,
  type SessionKeyInput,
} from "./session";

export const ADMIN_PATH = "/admin";
export const LOGIN_PATH = "/admin/login";
export const ACCOUNT_PATH = "/admin/account";

/** "default": signed in, but with admin / admin, so the Account page only. */
export type AdminState = "ok" | "default" | "signed_out" | "disabled";

export type AdminAuthCode = "signed_out" | "disabled" | "change_password";

export class AdminAuthError extends Error {
  readonly code: AdminAuthCode;
  constructor(code: AdminAuthCode) {
    super(
      code === "disabled"
        ? "Not available."
        : code === "change_password"
          ? "Choose your own admin password first (Account)."
          : "Sign in again.",
    );
    this.name = "AdminAuthError";
    this.code = code;
  }
}

export function adminConfig(): AdminConfig {
  return readAdminConfig(process.env);
}

/**
 * The default's epoch: part of the default credential stamp, so sessions made under
 * admin / admin are tied to it. A fresh random value on every server start, and again
 * whenever the default comes back after this server has seen a real password (the file
 * deleted by hand or by `pnpm admin:password --reset`). So a default session can't come
 * back to life when the file is deleted later. One gap, accepted: a password set and
 * reset entirely from the command line between two requests, with no restart, leaves the
 * epoch as it was; to this server nothing changed. Kept on globalThis so a dev reload
 * doesn't change it.
 */
const g = globalThis as unknown as { __encoreAdminEpoch?: { value: string; sawCustom: boolean } };
function defaultEpoch(credentials: Credentials): string {
  const e = (g.__encoreAdminEpoch ??= {
    value: randomBytes(16).toString("base64url"),
    sawCustom: false,
  });
  if (credentials.kind === "custom") e.sawCustom = true;
  else if (e.sawCustom) {
    e.value = randomBytes(16).toString("base64url");
    e.sawCustom = false;
  }
  return e.value;
}

/** The session key material for these credentials on this server (scope: NODE_ENV and port). */
export function sessionKeys(
  secret: string,
  credentials: Credentials,
  file: string,
  env: Record<string, string | undefined> = process.env,
): SessionKeyInput {
  const epoch = defaultEpoch(credentials); // also notes that a real password was seen
  return {
    secret,
    credential: `${sessionScope(env)}\n${credentialStamp(credentials, file, epoch)}`,
  };
}

export type AdminAuth =
  | {
      enabled: true;
      credentials: Credentials;
      credentialsFile: string;
      secret: string;
      keys: SessionKeyInput;
    }
  | { enabled: false; reason: string };

/**
 * The configuration plus the credentials file, read on every call (a few hundred bytes),
 * so a change made by another request, or a deleted file, counts at once. A file that
 * can't be read disables the admin area: it never falls back to admin / admin. With no
 * file, admin / admin is used only where ENCORE_ADMIN_ALLOW_DEFAULT is on; elsewhere the
 * admin area is off until a password is set on this computer (`pnpm admin:password`).
 */
export async function adminAuth(): Promise<AdminAuth> {
  const config = adminConfig();
  if (!config.enabled) return config;
  const credentials = await loadCredentials(config.credentialsFile);
  if (credentials.kind === "broken")
    return {
      enabled: false,
      reason: `The admin area is switched off: the sign-in file ${credentials.reason}. Fix it, or delete it (${passwordCommand(config.credentialsFile, "--reset")}; docs/ADMIN-GUIDE.md).`,
    };
  if (credentials.kind === "default" && !config.allowDefault)
    return {
      enabled: false,
      reason: `The admin area is switched off: no admin password is set (${config.credentialsFile} doesn't exist) and the default admin / admin isn't allowed on this server (ENCORE_ADMIN_ALLOW_DEFAULT is off). Set one on this computer with ${passwordCommand(config.credentialsFile)}.`,
    };
  return {
    enabled: true,
    credentials,
    credentialsFile: config.credentialsFile,
    secret: config.secret,
    keys: sessionKeys(config.secret, credentials, config.credentialsFile),
  };
}

const loggedReasons = new Set<string>();

/** Why the admin area is off goes to the server log (once), never to the page. */
export function logDisabledReason(reason: string): void {
  if (loggedReasons.has(reason)) return;
  loggedReasons.add(reason);
  console.error(`[admin] ${reason}`);
}

/**
 * First check of every admin request: one that came through the public tunnel gets
 * a 404 (Next's not-found) unless ENCORE_ADMIN_PUBLIC is on. Returns the origin.
 */
export async function admitRequest(): Promise<RequestOrigin> {
  const origin = requestOrigin(await headers());
  if (!originAllowed(origin)) notFound();
  return origin;
}

const ttlFor = (credentials: Credentials) =>
  credentials.kind === "default" ? DEFAULT_SESSION_TTL_SECONDS : SESSION_TTL_SECONDS;

/** Reads the session cookie (a request-time read: call inside a Suspense boundary). */
export async function adminState(): Promise<AdminState> {
  await connection(); // request time only: the check reads the clock
  await admitRequest();
  const auth = await adminAuth();
  if (!auth.enabled) {
    logDisabledReason(auth.reason);
    return "disabled";
  }
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!verifySession(auth.keys, token, new Date(), ttlFor(auth.credentials)).ok)
    return "signed_out";
  return auth.credentials.kind === "default" ? "default" : "ok";
}

/**
 * For server actions and route handlers: throws AdminAuthError unless signed in. A
 * default-password session passes only with `allowDefault` (the Account action).
 */
export async function assertAdmin(opts: { allowDefault?: boolean } = {}): Promise<void> {
  const state = await adminState();
  if (state === "ok" || (state === "default" && opts.allowDefault)) return;
  throw new AdminAuthError(state === "default" ? "change_password" : state);
}

/**
 * For pages: sends anyone not signed in (or a disabled admin area) to the sign-in page,
 * and a default-password session to the Account page (unless `allowDefault`).
 * Returns the state it let through.
 */
export async function requireAdminPage(
  opts: { allowDefault?: boolean } = {},
): Promise<"ok" | "default"> {
  const state = await adminState();
  if (state === "ok") return state;
  if (state === "default") {
    if (opts.allowDefault) return state;
    redirect(ACCOUNT_PATH);
  }
  redirect(LOGIN_PATH);
}

/** Sets a session cookie signed for the credentials as they are now. */
export async function startSession(origin: RequestOrigin): Promise<void> {
  const auth = await adminAuth();
  if (!auth.enabled) throw new AdminAuthError("disabled");
  const { token, expiresAt } = signSession(auth.keys, new Date(), ttlFor(auth.credentials));
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: cookieSecure(origin),
    path: ADMIN_PATH,
    expires: expiresAt,
  });
}

export async function endSession(origin: RequestOrigin): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "strict",
    secure: cookieSecure(origin),
    path: ADMIN_PATH,
    maxAge: 0,
  });
}

/**
 * This browser's "known device" id (./session.ts), or null. The mark is bound to the
 * current username and password, so changing them revokes every mark; and there are no
 * known devices while the default password is in use (anyone at home can sign in then).
 */
export async function knownDevice(
  auth: Extract<AdminAuth, { enabled: true }>,
): Promise<string | null> {
  if (auth.credentials.kind === "default") return null;
  return verifyDevice(
    auth.secret,
    auth.keys.credential,
    (await cookies()).get(DEVICE_COOKIE)?.value,
  );
}

/**
 * After a successful sign-in or a password change: mark this browser as a known device
 * (its own limiter bucket from now on, ./sign-in.ts). Kept if it already has a valid
 * mark. Not cleared on sign-out. Never under the default password.
 */
export async function rememberDevice(origin: RequestOrigin): Promise<void> {
  const auth = await adminAuth();
  if (!auth.enabled || auth.credentials.kind === "default") return;
  if (await knownDevice(auth)) return;
  const { token, expiresAt } = signDevice(auth.secret, auth.keys.credential);
  (await cookies()).set(DEVICE_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: cookieSecure(origin),
    path: ADMIN_PATH,
    expires: expiresAt,
  });
}
