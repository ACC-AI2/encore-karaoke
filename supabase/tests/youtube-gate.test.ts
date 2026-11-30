// @vitest-environment node
/**
 * The YouTube routes' membership gate, end to end below HTTP: the real route
 * handlers and the real SupabaseCatalogueStore, whose `rpc` runs on PGlite as
 * service_role (as the secret key does). So this checks the one rule in SQL
 * (is_live_participant over private.in_live_room), not a fake: a guest the
 * host removed is refused before any quota is spent.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  handleResolveSong,
  handleSearchYouTube,
  type RouteDeps,
} from "../../src/lib/youtube/handlers";
import { SupabaseCatalogueStore } from "../../src/lib/youtube/supabase-store";
import { expectError, freshDb, hostAs, joinAs, makeRoom, newUser, type TestDb } from "./harness";

let db: TestDb;
beforeAll(async () => {
  db = await freshDb();
}, 30_000);
afterAll(async () => {
  await db?.close();
});

/** Just enough of supabase-js for isLiveParticipant: rpc, answered by PGlite as service_role. */
function pgliteSupabase(): SupabaseClient {
  return {
    async rpc(fn: string, args: Record<string, unknown>) {
      try {
        return {
          data: await db.rpcValue(null, fn, args, "service_role"),
          error: null,
          status: 200,
        };
      } catch (e) {
        const err = e as { message: string; code?: string };
        return { data: null, error: { message: err.message, code: err.code ?? "" }, status: 400 };
      }
    },
    from() {
      throw new Error("the gate must not query tables directly");
    },
  } as unknown as SupabaseClient;
}

function deps(tokens: Record<string, string>): RouteDeps {
  return {
    store: new SupabaseCatalogueStore(pgliteSupabase()),
    verifyToken: async (t) => tokens[t] ?? null,
    youtube: null,
    log: () => {},
  };
}

const post = (path: string, token: string | null, body: unknown) =>
  new Request(`http://app.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

async function call(
  route: "search" | "resolve",
  d: RouteDeps,
  token: string | null,
  body: unknown = route === "search" ? { query: "last christmas" } : { input: "dQw4w9WgXcQ" },
) {
  const res =
    route === "search"
      ? await handleSearchYouTube(post("/api/search/youtube", token, body), d)
      : await handleResolveSong(post("/api/songs/resolve", token, body), d);
  return { status: res.status, body: (await res.json()) as { error?: { code: string } } };
}

describe("YouTube routes refuse a removed guest", () => {
  it("is_live_participant is service_role only", async () => {
    await expectError(
      db.rpc(newUser(), "is_live_participant", { p_user: newUser() }),
      /permission denied/,
    );
    await expectError(
      db.rpc(null, "is_live_participant", { p_user: newUser() }, "anon"),
      /permission denied/,
    );
  });

  for (const route of ["search", "resolve"] as const) {
    it(`${route}: member passes the gate; removed and outsider get 403 not_joined`, async () => {
      const room = await makeRoom(db);
      const host = await hostAs(db, room.code, room.hostKey);
      const ann = await joinAs(db, room.code, "Ann");
      const outsider = newUser();
      const d = deps({ ann: ann.user, outsider });

      // Ann is a member: past the gate, refused only for the empty body (400).
      expect((await call(route, d, "ann", {})).status).toBe(400);

      await db.rpc(host, "remove_participant", {
        p_room_id: room.roomId,
        p_participant_id: ann.participantId,
      });
      expect(await call(route, d, "ann")).toEqual({
        status: 403,
        body: { error: { code: "not_joined", message: "join a room first" } },
      });
      expect((await call(route, d, "outsider")).body.error?.code).toBe("not_joined");
      expect((await call(route, d, null)).status).toBe(401);
    });
  }

  it("a removed guest who is live in another room still passes (removal is per room)", async () => {
    const a = await makeRoom(db);
    const host = await hostAs(db, a.code, a.hostKey);
    const ann = await joinAs(db, a.code, "Ann");
    const b = await makeRoom(db);
    await joinAs(db, b.code, "Ann", ann.user);
    await db.rpc(host, "remove_participant", {
      p_room_id: a.roomId,
      p_participant_id: ann.participantId,
    });
    expect((await call("search", deps({ ann: ann.user }), "ann", {})).status).toBe(400);
  });
});
