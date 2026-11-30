/**
 * Browser side of trusted screens, without a room client (the TV start screen and
 * /admin/files use it):
 *
 *   getScreenStatus(): Promise<ScreenStatus>
 *     Is this browser a trusted screen, and may this network fetch library media?
 *     Real backend: GET /api/media/screen with this browser's Supabase session.
 *     Mock backend: the localStorage switch MOCK_SCREEN_UNTRUSTED_KEY ("1" = not
 *     trusted; anything else, or unset, = trusted, so existing tests keep passing).
 *   screenAccessToken(): Promise<string>
 *     This browser's access token, for the admin's trustThisScreen / checkThisScreen
 *     actions (the server verifies it; it never takes a user id from the page).
 * Errors are RoomErrors (network, not_configured, unknown), like the room client's.
 */
import { z } from "zod";
import { roomClientKind } from "../room";
import { RoomError } from "../room/types";
import { MOCK_SCREEN_UNTRUSTED_KEY } from "../room/mock-client";
import { fromApiError, fromFetchRejection } from "../room/supabase-errors";

export { MOCK_SCREEN_UNTRUSTED_KEY };

export interface ScreenStatus {
  trusted: boolean;
  /** The name the admin gave this screen, when trusted. */
  label: string | null;
  /** "blocked": this page's address or network may not fetch library media at all. */
  network: "ok" | "blocked";
}

const statusSchema = z.object({
  trusted: z.boolean(),
  label: z.string().max(200).nullable(),
  network: z.enum(["ok", "blocked"]),
});

export function mockScreenTrusted(
  storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage,
): boolean {
  try {
    return storage?.getItem(MOCK_SCREEN_UNTRUSTED_KEY) !== "1";
  } catch {
    return true;
  }
}

export async function screenAccessToken(): Promise<string> {
  const kind = roomClientKind();
  if (kind !== "supabase")
    throw new RoomError("not_configured", "no Supabase session in this mode");
  const { ensureSession } = await import("../supabase/browser");
  return (await ensureSession()).access_token;
}

export async function getScreenStatus(): Promise<ScreenStatus> {
  const kind = roomClientKind();
  if (kind === "mock")
    return {
      trusted: mockScreenTrusted(),
      label: mockScreenTrusted() ? "Mock screen" : null,
      network: "ok",
    };
  if (kind === "unconfigured") throw new RoomError("not_configured");
  const token = await screenAccessToken();
  let res: Response;
  try {
    res = await fetch("/api/media/screen", {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw fromFetchRejection(e);
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw fromApiError(res.status, body);
  const parsed = statusSchema.safeParse(body);
  if (!parsed.success) throw new RoomError("unknown", "unexpected screen status shape");
  return parsed.data;
}
