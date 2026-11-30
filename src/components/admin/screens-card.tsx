"use client";
/**
 * Admin → Files: the screens allowed to play the household's own karaoke files.
 * "Allow this screen" works on the TV's own browser: it hands this browser's
 * Encore session to the server (which verifies it); it never creates a session,
 * so a browser that hasn't opened the TV page yet is told to do that first.
 */
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { logout } from "@/lib/admin/actions/auth";
import { checkThisScreen, revokeTrustedScreen, trustThisScreen } from "@/lib/admin/actions/screens";
import type { TrustedScreen } from "@/lib/library/trusted-screens";
import { roomClientKind } from "@/lib/room";
import { formatDate } from "./format";
import { useAdminAction } from "./use-admin-action";

export type ScreensRead =
  | { state: "ok"; data: TrustedScreen[] }
  | { state: "not_migrated" }
  | { state: "error"; message: string };

/** This browser's existing Encore session token, or null (never signs in). */
export async function existingAccessToken(): Promise<string | null> {
  if (roomClientKind() !== "supabase") return null;
  const { getBrowserSupabase } = await import("@/lib/supabase/browser");
  const { data } = await getBrowserSupabase().auth.getSession();
  return data.session?.access_token ?? null;
}

type Here =
  | { kind: "loading" }
  | { kind: "no-session" }
  | { kind: "unknown" }
  | { kind: "known"; userId: string; trusted: boolean; label: string | null };

export function TrustedScreensCard({
  screens,
  getToken = existingAccessToken,
}: {
  screens: ScreensRead;
  /** Tests pass a fake. */
  getToken?: () => Promise<string | null>;
}) {
  const router = useRouter();
  const ids = useId();
  const { run, busy, flash } = useAdminAction();
  const token = useRef<string | null>(null);
  // The check runs once on mount: new functions on later renders mustn't re-run it.
  const tokenSource = useRef(getToken);
  const runRef = useRef(run);
  useEffect(() => {
    runRef.current = run;
  });
  const [here, setHere] = useState<Here>({ kind: "loading" });
  const [label, setLabel] = useState("Living room TV");
  const [justAllowed, setJustAllowed] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const t = await tokenSource.current().catch(() => null);
      if (cancelled) return;
      if (!t) {
        setHere({ kind: "no-session" });
        return;
      }
      token.current = t;
      const r = await runRef.current("Check this screen", checkThisScreen, { accessToken: t });
      if (cancelled) return;
      setHere(r ? { kind: "known", ...r } : { kind: "unknown" });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function allow(e: React.FormEvent) {
    e.preventDefault();
    if (!token.current) return;
    const r = await run("Allow this screen", trustThisScreen, {
      accessToken: token.current,
      label,
    });
    if (!r) return;
    setHere({ kind: "known", userId: r.userId, trusted: true, label: r.label });
    setJustAllowed(true);
    router.refresh();
  }

  async function remove(userId: string) {
    const r = await run("Remove screen", revokeTrustedScreen, { userId });
    setConfirm(null);
    if (!r) return;
    if (here.kind === "known" && here.userId === userId) setHere({ ...here, trusted: false });
    router.refresh();
  }

  const allowed = screens.state === "ok" ? screens.data.filter((s) => !s.revokedAt) : [];
  const thisId = here.kind === "known" ? here.userId : null;

  return (
    <section className="ad-section" aria-labelledby={`${ids}-h`} data-testid="screens-card">
      <h2 id={`${ids}-h`}>Screens allowed to play your files</h2>
      <div className="ad-panel ad-files-panel">
        <p className="ad-note" style={{ margin: 0 }}>
          Your own karaoke files only play on screens you allow, so they stay in the house. Allow a
          screen from its own browser: open this page on the TV, sign in to Admin, and press Allow
          this screen.
        </p>

        {flash && (
          <p className={flash.kind === "error" ? "ad-error" : "ad-okbox"} role="alert">
            {flash.text}
          </p>
        )}

        {screens.state === "not_migrated" ? (
          <p
            className="ad-warn"
            role="status"
            data-testid="screens-not-migrated"
            style={{ margin: 0 }}
          >
            The database change for allowed screens isn&apos;t applied yet, so no screen can play
            your files. Once it is, set them up here.
          </p>
        ) : (
          <>
            <div
              data-testid="screens-this"
              data-state={
                here.kind === "known" ? (here.trusted ? "allowed" : "not-allowed") : here.kind
              }
            >
              {here.kind === "loading" && (
                <p className="ad-muted" style={{ margin: 0 }}>
                  Checking this screen…
                </p>
              )}
              {here.kind === "no-session" && (
                <p style={{ margin: 0 }}>
                  This browser hasn&apos;t opened Encore yet, so it can&apos;t be allowed. Open the
                  TV page on this screen first (go to /tv), then come back here.
                </p>
              )}
              {here.kind === "unknown" && (
                <p className="ad-muted" style={{ margin: 0 }}>
                  Couldn&apos;t check this screen. Reload the page to try again.
                </p>
              )}
              {here.kind === "known" &&
                (here.trusted ? (
                  <p className="ad-okbox" style={{ margin: 0 }}>
                    This screen is allowed{here.label ? <> as &ldquo;{here.label}&rdquo;</> : null}.
                  </p>
                ) : (
                  <p style={{ margin: 0 }}>This screen isn&apos;t allowed to play your files.</p>
                ))}
            </div>

            {(here.kind === "known" && !here.trusted) || here.kind === "no-session" ? (
              <form className="ad-files-rescan" onSubmit={allow}>
                <label htmlFor={`${ids}-label`}>Name this screen</label>
                <input
                  id={`${ids}-label`}
                  className="ad-input"
                  value={label}
                  maxLength={60}
                  onChange={(e) => setLabel(e.target.value)}
                  disabled={here.kind !== "known"}
                />
                <button
                  type="submit"
                  className="ad-btn ad-btn-primary"
                  disabled={here.kind !== "known" || !!busy || !label.trim()}
                >
                  {busy === "Allow this screen" ? "Allowing…" : "Allow this screen"}
                </button>
              </form>
            ) : null}

            {justAllowed && (
              <div className="ad-warn" role="status" data-testid="screens-sign-out">
                <p style={{ margin: 0 }}>
                  Done. If this TV is shared, sign out of Admin now: the screen stays allowed, and
                  nobody can change the library from it.
                </p>
                <form action={logout} style={{ marginTop: 8 }}>
                  <button type="submit" className="ad-btn">
                    Sign out of admin
                  </button>
                </form>
              </div>
            )}

            <h3 style={{ margin: "4px 0 0" }}>Allowed screens</h3>
            {screens.state === "error" ? (
              <p className="ad-error" role="alert" style={{ margin: 0 }}>
                {screens.message}
              </p>
            ) : allowed.length === 0 ? (
              <p className="ad-muted" style={{ margin: 0 }} data-testid="screens-none">
                None yet: no screen can play your files.
              </p>
            ) : (
              <ul className="ad-files-screens" data-testid="screens-list">
                {allowed.map((s) => (
                  <li key={s.userId} data-testid={`screen-${s.userId}`}>
                    <span>
                      <b>{s.label}</b>
                      {s.userId === thisId && <span className="ad-faint"> (this screen)</span>}
                      <span className="ad-muted"> · allowed {formatDate(s.createdAt)}</span>
                    </span>
                    {confirm === s.userId ? (
                      <span
                        className="ad-files-confirm"
                        role="group"
                        aria-label={`Remove ${s.label}?`}
                      >
                        <span>
                          Remove {s.label}? Your own songs waiting in its queue won&rsquo;t play
                          there: each is skipped when its turn comes, and its singer&rsquo;s phone
                          says so. A song already playing finishes.
                        </span>
                        <button
                          className="ad-btn ad-btn-sm ad-btn-danger"
                          disabled={!!busy}
                          onClick={() => remove(s.userId)}
                        >
                          Yes, remove
                        </button>
                        <button
                          className="ad-btn ad-btn-sm ad-btn-ghost"
                          onClick={() => setConfirm(null)}
                        >
                          Keep it
                        </button>
                      </span>
                    ) : (
                      <button
                        className="ad-btn ad-btn-sm"
                        onClick={() => setConfirm(s.userId)}
                        aria-label={`Remove ${s.label}`}
                      >
                        Remove
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
