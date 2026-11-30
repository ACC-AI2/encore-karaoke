"use client";

import { useRouter } from "next/navigation";
import { use, useId, useState } from "react";
import { browser } from "react-dom";
import { getRoomClient } from "@/lib/room";
import { errorMessage } from "@/lib/room/errors";
import { RoomError } from "@/lib/room/types";
import { getTheme, suggestThemeId } from "@/themes";
import { cleanCode } from "../code-form";
import { ThemeRoot } from "../theme-root";
import { CodeLetters } from "../tv/tv-parts";
import { Button } from "../ui";
import { JoinForm } from "./join-form";
import { Problem, Splash } from "./remote";
import { useRoomPreview } from "./use-room-preview";

/**
 * /join asks for the code and checks it before anything else; /join/CODE
 * checks the code, then shows name, avatar and colour in the room's own theme.
 */
export function JoinScreen({ code }: { code?: string }) {
  use(browser("The join screen depends on this phone's saved profile and identity."));
  return code ? <NameStep code={code} /> : <CodeStep />;
}

/**
 * Phone: one column. Laptop and iPad landscape: the heading on the left, the
 * form in a readable column on the right, both centred on the screen.
 */
export const WIDE_MAIN =
  "mx-auto flex max-w-md flex-col gap-8 px-5 pt-10 pb-[calc(4rem+var(--safe-bottom))] lg:grid lg:max-w-5xl lg:grid-cols-[minmax(0,1fr)_minmax(0,28rem)] lg:items-start lg:gap-x-20 lg:px-10 lg:pt-[max(4rem,12dvh)]";
export const WIDE_TITLE = "display display-case text-6xl lg:text-8xl";

function CodeStep() {
  const router = useRouter();
  const id = useId();
  const [theme] = useState(() => getTheme(suggestThemeId(new Date())));
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (code.length !== 4) {
      setError("Type the four letters shown on the TV.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const preview = await getRoomClient().peekRoom(code);
      if (!preview) setError(errorMessage(new RoomError("room_not_found")));
      else if (preview.status === "ended") setError(errorMessage(new RoomError("room_ended")));
      else return router.push(`/join/${code}`);
    } catch (err) {
      setError(errorMessage(err));
    }
    setBusy(false);
  }

  return (
    <ThemeRoot theme={theme} decor="background">
      <main className={`${WIDE_MAIN} lg:min-h-dvh lg:content-center lg:items-center lg:pt-0`}>
        <header className="flex flex-col gap-2">
          <h1 className={WIDE_TITLE}>Join the party</h1>
          <p className="text-lg text-muted">Takes ten seconds. No app, no account.</p>
        </header>
        <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
          <label htmlFor={id} className="text-lg font-bold">
            Room code
          </label>
          <input
            id={id}
            value={code}
            onChange={(e) => {
              setCode(cleanCode(e.target.value));
              setError(null);
            }}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            enterKeyHint="go"
            placeholder="ABCD"
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-msg`}
            className="display min-h-16 rounded-xl border-2 border-line bg-surface px-4 text-center text-5xl tracking-[0.3em] uppercase placeholder:text-muted/50"
          />
          <p
            id={`${id}-msg`}
            role={error ? "alert" : undefined}
            className={error ? "font-bold text-danger" : "text-muted"}
          >
            {error ?? "The four letters on the TV."}
          </p>
          <Button type="submit" size="lg" disabled={busy} busy={busy} className="w-full">
            {busy ? "Checking..." : "Next"}
          </Button>
        </form>
      </main>
    </ThemeRoot>
  );
}

function NameStep({ code }: { code: string }) {
  const state = useRoomPreview(code);
  const [fallback] = useState(() => getTheme(suggestThemeId(new Date())));
  if (state.kind === "loading") return <Splash theme={fallback} text="Finding the party..." />;
  if (state.kind === "error") return <Problem code={code} error={state.error} />;
  if (state.kind === "missing")
    return <Problem code={code} error={new RoomError("room_not_found")} />;
  if (state.preview.status === "ended")
    return <Problem code={code} error={new RoomError("room_ended")} />;

  const theme = getTheme(state.preview.themeId);
  return (
    <ThemeRoot theme={theme} decor="background">
      <main className={WIDE_MAIN} data-theme-id={theme.id}>
        <header className="flex flex-col gap-2 lg:sticky lg:top-20">
          <h1 className={WIDE_TITLE}>Join the party</h1>
          <p className="flex items-baseline gap-3 text-lg text-muted">
            Room <CodeLetters code={code} className="text-4xl text-spotlight lg:text-7xl" />
          </p>
          {state.preview.locked && (
            <p className="text-muted">
              The host has locked the queue for now; you can still join and watch it.
            </p>
          )}
        </header>
        <JoinForm theme={theme} code={code} />
      </main>
    </ThemeRoot>
  );
}
