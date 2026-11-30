"use server";
/**
 * Trusted screens for /admin/files: the browsers allowed to play the household's own
 * karaoke files. Every export runs through adminAction (session first).
 *
 * "Allow this screen" runs in the TV's own browser, where the admin is signed in to
 * /admin: the page passes that browser's Supabase access token (screenAccessToken() in
 * src/lib/library/screen-status.ts), and the server verifies it to learn the user id.
 * A user id sent by the client is never trusted.
 */
import { refresh } from "next/cache";
import { z } from "zod";
import { verifyAccessToken } from "../../supabase/admin";
import {
  cleanLabel,
  listScreens,
  revokeScreen,
  screenTrust,
  trustScreen,
  type TrustedScreen,
} from "../../library/trusted-screens";
import { adminAction, AdminActionError, parseInput } from "../action";
import { isMissingTable, type Read } from "../library-scans";

const Token = z.string().min(20).max(8000);
const TrustInput = z.object({ accessToken: Token, label: z.string().max(200) });
const CheckInput = z.object({ accessToken: Token });
const RevokeInput = z.object({ userId: z.uuid() });

const NOT_MIGRATED = "The trusted screens table isn't in the database yet (migration 14).";

async function userOf(db: Parameters<typeof verifyAccessToken>[0], token: string): Promise<string> {
  const uid = await verifyAccessToken(db, token);
  if (!uid)
    throw new AdminActionError("This screen's session isn't valid. Reload the page and try again.");
  return uid;
}

function migrated<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((e: unknown) => {
    if (isMissingTable(e) || isMissingTable({ message: (e as Error)?.message }))
      throw new AdminActionError(NOT_MIGRATED);
    throw e;
  });
}

/** Allow the browser this runs in (its access token) to play library songs. */
export async function trustThisScreen(input: unknown) {
  return adminAction("Allow this screen", async (db): Promise<TrustedScreen> => {
    const { accessToken, label } = parseInput(TrustInput, input);
    const clean = cleanLabel(label);
    if (!clean) throw new AdminActionError("Give the screen a name of 1 to 60 characters.");
    const userId = await userOf(db, accessToken);
    const screen = await migrated(() => trustScreen(db, userId, clean, "admin"));
    refresh();
    return screen;
  });
}

/** Is the browser this runs in (its access token) a trusted screen? */
export async function checkThisScreen(input: unknown) {
  return adminAction("Check this screen", async (db) => {
    const { accessToken } = parseInput(CheckInput, input);
    const userId = await userOf(db, accessToken);
    const trust = await migrated(() => screenTrust(db, userId));
    return { userId, ...trust };
  });
}

/** Every screen ever allowed (allowed ones first). */
export async function listTrustedScreens() {
  return adminAction("List trusted screens", async (db): Promise<Read<TrustedScreen[]>> => {
    try {
      return { state: "ok", data: await listScreens(db) };
    } catch (e) {
      if (isMissingTable(e) || isMissingTable({ message: (e as Error)?.message }))
        return { state: "not_migrated" };
      throw e;
    }
  });
}

/** Take a screen's permission away (its library songs stop at the next ticket). */
export async function revokeTrustedScreen(input: unknown) {
  return adminAction("Revoke screen", async (db) => {
    const { userId } = parseInput(RevokeInput, input);
    const revoked = await migrated(() => revokeScreen(db, userId));
    refresh();
    return { revoked };
  });
}
