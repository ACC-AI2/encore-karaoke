"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useEffect, useState } from "react";
import { browser } from "react-dom";
import { getRoomClient } from "@/lib/room";
import {
  loadProfile,
  readHostKeyFromUrl,
  saveHostKey,
  saveProfile,
  stripHostKeyFromUrl,
} from "@/lib/room/device";
import { toRoomError } from "@/lib/room/errors";
import { RoomError, type JoinProfile } from "@/lib/room/types";
import { getTheme, suggestThemeId } from "@/themes";
import { ThemeRoot } from "../theme-root";
import { CodeLetters } from "../tv/tv-parts";
import { JoinForm } from "./join-form";
import { WIDE_MAIN } from "./join-screen";
import { Problem, Remote, Splash } from "./remote";
import { useRoomPreview } from "./use-room-preview";

type State =
  | { kind: "checking" }
  | { kind: "claim-form" }
  | { kind: "ready" }
  | { kind: "not-host" }
  | { kind: "error"; error: RoomError };

/**
 * /host/CODE. With `#key=` (the TV's host QR; `?key=` still accepted) it claims host: at once when the
 * phone remembers a name, otherwise after a one-screen join form. Without a
 * key it opens the host remote, or sends an unjoined phone to /join/CODE.
 */
export function HostScreen({ code }: { code: string }) {
  use(browser("Host claims depend on this phone's identity and saved profile."));
  const router = useRouter();
  const [key, setKey] = useState(() => readHostKeyFromUrl(window.location));

  // A pasted link that only changes the fragment doesn't reload the page.
  useEffect(() => {
    const onHash = () => {
      const next = readHostKeyFromUrl(window.location);
      if (next) setKey(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const [state, setState] = useState<State>({ kind: "checking" });
  const [theme] = useState(() => getTheme(suggestThemeId(new Date())));

  useEffect(() => {
    let cancelled = false;
    const client = getRoomClient();
    const claim = async (profile: JoinProfile) => {
      try {
        await client.claimHost(code, key!, profile);
        saveProfile(profile);
        saveHostKey(code, key!);
        if (!cancelled) {
          stripHostKeyFromUrl();
          setKey(null);
        }
      } catch (error) {
        if (!cancelled) setState({ kind: "error", error: toRoomError(error) });
      }
    };
    if (key) {
      const saved = loadProfile();
      if (saved?.displayName.trim()) void claim(saved);
      else queueMicrotask(() => !cancelled && setState({ kind: "claim-form" }));
    } else {
      client
        .getMembership(code)
        .then((me) => {
          if (cancelled) return;
          if (!me) router.replace(`/join/${code}`);
          else setState({ kind: me.role === "guest" ? "not-host" : "ready" });
        })
        .catch((error) => !cancelled && setState({ kind: "error", error: toRoomError(error) }));
    }
    return () => {
      cancelled = true;
    };
  }, [code, key, router]);

  if (state.kind === "ready" && !key) return <Remote code={code} mode="host" />;
  if (state.kind === "error") return <Problem code={code} error={state.error} />;
  if (state.kind === "not-host") {
    return (
      <Problem
        code={code}
        error={toRoomError({ name: "RoomError", code: "not_allowed" })}
        action={
          <div className="flex flex-col gap-3">
            <p className="text-lg">To host from this phone, scan the small host code on the TV.</p>
            <Link
              href={`/room/${code}`}
              className="inline-flex min-h-14 items-center justify-center rounded-xl bg-accent px-6 text-lg font-bold text-on-accent"
            >
              Go to the party as a guest
            </Link>
          </div>
        }
      />
    );
  }
  if (state.kind === "claim-form") {
    return (
      <HostClaim
        code={code}
        hostKey={key!}
        onClaimed={() => {
          stripHostKeyFromUrl();
          setKey(null);
        }}
      />
    );
  }
  return (
    <Splash theme={theme} text={key ? "Handing you the controls..." : "Finding the party..."} />
  );
}

/** A phone with no saved name: one form, in the room's own theme, then the controls. */
function HostClaim({
  code,
  hostKey,
  onClaimed,
}: {
  code: string;
  hostKey: string;
  onClaimed: () => void;
}) {
  const preview = useRoomPreview(code);
  const [fallback] = useState(() => getTheme(suggestThemeId(new Date())));
  if (preview.kind === "loading") return <Splash theme={fallback} text="Finding the party..." />;
  if (preview.kind === "error") return <Problem code={code} error={preview.error} />;
  if (preview.kind === "missing")
    return <Problem code={code} error={new RoomError("room_not_found")} />;
  const theme = getTheme(preview.preview.themeId);
  return (
    <ThemeRoot theme={theme} decor="background">
      <main className={WIDE_MAIN}>
        <header className="flex flex-col gap-2 lg:sticky lg:top-20">
          <h1 className="display display-case text-5xl lg:text-8xl">You&rsquo;re the host</h1>
          <p className="flex items-baseline gap-3 text-lg text-muted">
            Room <CodeLetters code={code} className="text-4xl text-spotlight lg:text-7xl" />
          </p>
          <p className="text-lg text-muted">
            Tell the room who you are, then you get the controls.
          </p>
        </header>
        <JoinForm
          theme={theme}
          code={code}
          submitLabel="Take the host controls"
          onSubmit={async (c, profile) => {
            await getRoomClient().claimHost(c, hostKey, profile);
            saveProfile(profile);
            saveHostKey(c, hostKey);
            onClaimed();
          }}
        />
      </main>
    </ThemeRoot>
  );
}
