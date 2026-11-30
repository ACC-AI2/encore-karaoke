"use server";
/**
 * Sign in and out. These are the only admin actions that run without a session:
 * `login` is how one is made, and `logout` only ever clears the cookie. Both still
 * start with admitRequest(), so through the public tunnel they are a 404 unless
 * ENCORE_ADMIN_PUBLIC is on.
 *
 * Sign-in takes a username and a password (../credentials.ts). The attempt is counted
 * (reserveAttempt, ../sign-in.ts) synchronously before the password is checked, so a
 * burst of concurrent attempts can't slip past the limit. A wrong username and a wrong
 * password get the same answer and cost the same time. The default admin / admin is
 * refused unless the request is at home (defaultSignInVerdict in ../origin.ts); from the
 * internet that refusal reads like a wrong password, so it doesn't confirm the default.
 */
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { credentialsMatch, spendCheckTime } from "../credentials";
import { defaultSignInVerdict } from "../origin";
import { defaultAwayFromHome, formField, reserveAttempt, tooMany, WRONG_SIGN_IN } from "../sign-in";
import {
  ACCOUNT_PATH,
  adminAuth,
  admitRequest,
  ADMIN_PATH,
  endSession,
  knownDevice,
  LOGIN_PATH,
  logDisabledReason,
  rememberDevice,
  startSession,
} from "../guard";

export interface LoginState {
  error: string | null;
}

export async function login(_prev: LoginState, form: FormData): Promise<LoginState> {
  const origin = await admitRequest();
  const auth = await adminAuth();
  if (!auth.enabled) {
    logDisabledReason(auth.reason);
    return { error: "Not available." };
  }
  const device = await knownDevice(auth);
  // Counted now, before any await on the password check. While refused, nothing is
  // compared (and no scrypt is spent: a flood stays cheap).
  const attempt = reserveAttempt(origin, device);
  if (!attempt.allowed) return { error: tooMany(attempt.retryAfterMs) };
  const username = formField(form, "username");
  const password = formField(form, "password");
  if (!(await credentialsMatch(auth.credentials, username, password))) {
    // Custom credentials always spend a scrypt; keep the default's answer as slow.
    if (auth.credentials.kind === "default") await spendCheckTime(password);
    return { error: WRONG_SIGN_IN };
  }
  if (auth.credentials.kind === "default") {
    const verdict = defaultSignInVerdict(await headers());
    if (!verdict.ok)
      return {
        error: verdict.reason === "host" ? defaultAwayFromHome(verdict.address) : WRONG_SIGN_IN,
      };
  }
  attempt.succeed();
  await startSession(origin);
  await rememberDevice(origin);
  redirect(auth.credentials.kind === "default" ? ACCOUNT_PATH : ADMIN_PATH);
}

export async function logout(): Promise<void> {
  const origin = await admitRequest();
  await endSession(origin);
  redirect(LOGIN_PATH);
}
