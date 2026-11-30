"use server";
/**
 * Account: change the admin username and password. Signed in only (admitRequest, then
 * assertAdmin, which lets a default-password session through for this action alone), and
 * the current password is asked for again, so a session left open on someone's laptop
 * can't quietly take the admin area over. The attempt is counted against the sign-in
 * limiter before the current password is checked (../sign-in.ts).
 *
 * Saving is a compare-and-swap (saveCredentials' `expect`): if the file changed since the
 * current password was checked, nothing is written. Saving changes the credential stamp,
 * which signs every other session out (../session.ts); this browser gets a fresh cookie
 * and stays signed in.
 */
import { randomBytes } from "node:crypto";
import type { ActionError } from "../action";
import {
  checkNewCredentials,
  credentialIdentity,
  CredentialsChangedError,
  credentialsMatch,
  saveCredentials,
  type NewCredentialsField,
} from "../credentials";
import {
  AdminAuthError,
  adminAuth,
  admitRequest,
  assertAdmin,
  knownDevice,
  rememberDevice,
  startSession,
} from "../guard";
import { formField, reserveAttempt, tooMany } from "../sign-in";

export type AccountField = NewCredentialsField | "current";

export type AccountState =
  | { ok: null }
  | { ok: true; message: string; username: string }
  | {
      ok: false;
      code: ActionError;
      error: string;
      fields?: Partial<Record<AccountField, string>>;
      /** What was typed as the new username, to put back in the form. */
      username?: string;
    };

export async function changeAdminCredentials(
  _prev: AccountState,
  form: FormData,
): Promise<AccountState> {
  const origin = await admitRequest();
  try {
    await assertAdmin({ allowDefault: true });
  } catch (e) {
    if (e instanceof AdminAuthError) return { ok: false, code: e.code, error: e.message };
    throw e;
  }
  const auth = await adminAuth();
  if (!auth.enabled) return { ok: false, code: "disabled", error: "Not available." };

  const current = formField(form, "current");
  const typedUsername = formField(form, "username").slice(0, 200);
  // Counted now, synchronously, before the current password is checked.
  const attempt = reserveAttempt(origin, await knownDevice(auth));
  if (!attempt.allowed)
    return {
      ok: false,
      code: "invalid",
      error: tooMany(attempt.retryAfterMs),
      username: typedUsername,
    };

  const checked = checkNewCredentials({
    username: formField(form, "username"),
    password: formField(form, "password"),
    repeat: formField(form, "repeat"),
  });
  const fields: Partial<Record<AccountField, string>> = checked.ok ? {} : { ...checked.fields };
  if (await credentialsMatch(auth.credentials, auth.credentials.username, current))
    attempt.succeed();
  else fields.current = current ? "That isn't the current password." : "Type the current password.";
  if (!checked.ok || fields.current)
    return {
      ok: false,
      code: "invalid",
      error: "Nothing was changed. Fix the fields marked below.",
      fields,
      username: typedUsername,
    };

  try {
    await saveCredentials(auth.credentialsFile, checked.value, {
      expect: credentialIdentity(auth.credentials),
    });
  } catch (e) {
    if (e instanceof CredentialsChangedError)
      return {
        ok: false,
        code: "failed",
        error:
          "The username or password was changed somewhere else just now, so nothing was saved. Reload the page and try again.",
        username: typedUsername,
      };
    const ref = randomBytes(4).toString("hex");
    console.error(
      `[admin] saving the sign-in file ${auth.credentialsFile} failed (ref ${ref}): ${e instanceof Error ? e.message : String(e)}`,
    );
    return {
      ok: false,
      code: "failed",
      error: `Couldn't save the new password; nothing was changed. Details are in the server log (ref ${ref}).`,
      username: typedUsername,
    };
  }
  // Signed for the new credentials: this browser stays in, every other session is out.
  await startSession(origin);
  await rememberDevice(origin); // the old mark died with the old password
  return {
    ok: true,
    message: "Saved. Use the new username and password from now on. Other devices are signed out.",
    username: checked.value.username,
  };
}
