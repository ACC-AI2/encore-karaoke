/**
 * The wrapper every admin server action runs through: session check first, then input
 * validation, then the service-role client. Results are plain serialisable objects;
 * failures never carry stack traces, keys or raw database errors to the browser.
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { getAdminClient } from "../supabase/admin";
import { AdminAuthError, assertAdmin } from "./guard";

export type ActionError =
  "signed_out" | "disabled" | "change_password" | "invalid" | "not_configured" | "failed";

export type ActionResult<T> =
  { ok: true; data: T } | { ok: false; code: ActionError; error: string };

/** A failure whose message is safe and useful to show the admin as is. */
export class AdminActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminActionError";
  }
}

class InvalidInput extends Error {}

export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const r = schema.safeParse(input);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new InvalidInput(
      first ? `${first.path.join(".") || "input"}: ${first.message}` : "invalid input",
    );
  }
  return r.data;
}

export async function adminAction<T>(
  name: string,
  run: (db: SupabaseClient) => Promise<T>,
): Promise<ActionResult<T>> {
  try {
    await assertAdmin();
  } catch (e) {
    if (e instanceof AdminAuthError) return { ok: false, code: e.code, error: e.message };
    throw e;
  }
  const db = getAdminClient();
  if (!db)
    return {
      ok: false,
      code: "not_configured",
      error: "Supabase isn't configured on the server (URL or secret key missing).",
    };
  try {
    return { ok: true, data: await run(db) };
  } catch (e) {
    if (e instanceof InvalidInput) return { ok: false, code: "invalid", error: e.message };
    if (e instanceof AdminActionError) return { ok: false, code: "failed", error: e.message };
    // The detail (a database or network message) stays in the server log; the browser
    // gets a reference to find it there.
    const ref = randomBytes(4).toString("hex");
    console.error(
      `[admin] ${name} failed (ref ${ref}): ${e instanceof Error ? e.message : String(e)}`,
    );
    return {
      ok: false,
      code: "failed",
      error: `${name} failed. Details are in the server log (ref ${ref}).`,
    };
  }
}
