// @vitest-environment node
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createSessionKeeper, fetchWithTimeout } from "./browser";

function fakeAuth(opts: { stored?: boolean; anonError?: unknown } = {}) {
  let session: { access_token: string } | null = opts.stored ? { access_token: "stored" } : null;
  const signInAnonymously = vi.fn(async () => {
    await new Promise((r) => setTimeout(r, 5));
    if (opts.anonError) return { data: { session: null, user: null }, error: opts.anonError };
    session = { access_token: "anon" };
    return { data: { session, user: {} }, error: null };
  });
  const getSession = vi.fn(async () => ({ data: { session }, error: null }));
  const supabase = { auth: { getSession, signInAnonymously } } as unknown as SupabaseClient;
  return { supabase, signInAnonymously, getSession };
}

describe("createSessionKeeper", () => {
  it("signs in anonymously once, even for concurrent callers", async () => {
    const f = fakeAuth();
    const ensure = createSessionKeeper(f.supabase);
    const sessions = await Promise.all([ensure(), ensure(), ensure()]);
    expect(f.signInAnonymously).toHaveBeenCalledTimes(1);
    expect(sessions.map((s) => s.access_token)).toEqual(["anon", "anon", "anon"]);
    await ensure();
    expect(f.signInAnonymously).toHaveBeenCalledTimes(1); // stored now
  });

  it("uses a stored session without signing in", async () => {
    const f = fakeAuth({ stored: true });
    const s = await createSessionKeeper(f.supabase)();
    expect(s.access_token).toBe("stored");
    expect(f.signInAnonymously).not.toHaveBeenCalled();
  });

  it("anonymous sign-ins disabled -> not_configured, and the next call tries again", async () => {
    const f = fakeAuth({
      anonError: {
        name: "AuthApiError",
        status: 422,
        code: "anonymous_provider_disabled",
        message: "Anonymous sign-ins are disabled",
      },
    });
    const ensure = createSessionKeeper(f.supabase);
    await expect(ensure()).rejects.toMatchObject({ name: "RoomError", code: "not_configured" });
    await expect(ensure()).rejects.toMatchObject({ code: "not_configured" });
    expect(f.signInAnonymously).toHaveBeenCalledTimes(2);
  });
});

describe("fetchWithTimeout", () => {
  it("aborts a request that takes too long", async () => {
    const slow: typeof fetch = (_input, init) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(init.signal!.reason));
      });
    await expect(fetchWithTimeout(20, slow)("http://x.test")).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });

  it("passes a caller's abort through", async () => {
    const slow: typeof fetch = (_input, init) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError")));
      });
    const c = new AbortController();
    const p = fetchWithTimeout(10_000, slow)("http://x.test", { signal: c.signal });
    c.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});
