"use client";

import { useRouter } from "next/navigation";
import { use, useId, useState } from "react";
import { browser } from "react-dom";
import { getRoomClient } from "@/lib/room";
import { loadProfile, saveProfile } from "@/lib/room/device";
import { errorMessage, toRoomError } from "@/lib/room/errors";
import { cleanName, invalidNameText, nameProblem, OWN_NAME_PROBLEMS } from "@/lib/room/names";
import type { JoinProfile } from "@/lib/room/types";
import { avatarFor } from "@/themes/avatars";
import { colourName } from "@/themes/colours";
import type { Theme } from "@/themes";
import { Avatar } from "../avatar";
import { Button, Notice, cx } from "../ui";

function initialProfile(theme: Theme): JoinProfile {
  const saved = loadProfile();
  const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)];
  return {
    displayName: saved?.displayName ?? "",
    avatar: saved?.avatar || pick(theme.avatars),
    colour: saved?.colour || pick(theme.colours),
  };
}

/**
 * Name, avatar and colour for a room whose code is already checked, then in.
 * A returning phone has everything filled in: one tap.
 *
 * `onSubmit` replaces the plain join (the host page claims host with it).
 */
export function JoinForm({
  theme,
  code,
  submitLabel = "Join the party",
  onSubmit,
}: {
  theme: Theme;
  code: string;
  submitLabel?: string;
  onSubmit?: (code: string, profile: JoinProfile) => Promise<void>;
}) {
  use(browser("The saved name and avatar live in this phone's storage."));
  const router = useRouter();
  const ids = useId();
  const [profile, setProfile] = useState(() => initialProfile(theme));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: "name" | "form"; message: string } | null>(null);

  // Offer the saved avatar even if this theme doesn't list it.
  const avatars = theme.avatars.includes(profile.avatar)
    ? theme.avatars
    : [profile.avatar, ...theme.avatars];
  const colours = theme.colours.includes(profile.colour)
    ? theme.colours
    : [profile.colour, ...theme.colours];

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const name = cleanName(profile.displayName);
    // The server's name rules, said plainly before asking it. Guests can't take
    // the names the host's carol and midnight songs use; a host claiming may.
    const reservedOk = Boolean(onSubmit);
    const problem = nameProblem(profile.displayName, { reservedOk });
    if (problem) {
      setError({ field: "name", message: OWN_NAME_PROBLEMS[problem] });
      return;
    }
    setBusy(true);
    setError(null);
    const clean = { ...profile, displayName: name };
    try {
      const client = getRoomClient();
      if (onSubmit) {
        await onSubmit(code, clean);
      } else {
        await client.joinRoom(code, clean);
        saveProfile(clean);
        const me = await client.getMembership(code);
        router.push(me && me.role !== "guest" ? `/host/${code}` : `/room/${code}`);
      }
      saveProfile(clean);
    } catch (err) {
      const roomError = toRoomError(err);
      setError(
        roomError.code === "invalid_name"
          ? {
              field: "name",
              message: invalidNameText(profile.displayName, OWN_NAME_PROBLEMS, { reservedOk }),
            }
          : { field: "form", message: errorMessage(roomError) },
      );
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-7" noValidate>
      <div className="flex flex-col gap-2">
        <label htmlFor={`${ids}-name`} className="text-lg font-bold">
          Your name
        </label>
        <input
          id={`${ids}-name`}
          value={profile.displayName}
          onChange={(e) => setProfile((p) => ({ ...p, displayName: e.target.value.slice(0, 30) }))}
          autoComplete="nickname"
          autoCapitalize="words"
          enterKeyHint="go"
          autoFocus={!profile.displayName}
          maxLength={30}
          placeholder="What the TV should call you"
          aria-invalid={error?.field === "name" || undefined}
          aria-describedby={error?.field === "name" ? `${ids}-name-msg` : undefined}
          className="min-h-14 rounded-xl border-2 border-line bg-surface px-4 text-xl font-bold placeholder:font-normal placeholder:text-muted/70"
        />
        {error?.field === "name" && (
          <p id={`${ids}-name-msg`} className="font-bold text-danger" role="alert">
            {error.message}
          </p>
        )}
      </div>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-3 text-lg font-bold">Pick an avatar</legend>
        <div className="grid grid-cols-6 gap-2">
          {avatars.map((key) => {
            const a = avatarFor(key);
            const checked = profile.avatar === key;
            return (
              <label
                key={key}
                className={cx(
                  "grid aspect-square min-h-11 cursor-pointer place-items-center rounded-xl border-2 text-3xl has-[:focus-visible]:outline has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus",
                  checked ? "border-spotlight bg-raised" : "border-transparent bg-surface",
                )}
              >
                <input
                  type="radio"
                  name="avatar"
                  value={key}
                  checked={checked}
                  onChange={() => setProfile((p) => ({ ...p, avatar: key }))}
                  className="sr-only"
                />
                <span aria-hidden="true">{a.glyph}</span>
                <span className="sr-only">{a.label}</span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-3 text-lg font-bold">Pick your colour</legend>
        <div className="grid grid-cols-8 gap-2">
          {colours.map((hex) => {
            const checked = profile.colour === hex;
            return (
              <label
                key={hex}
                title={colourName(hex)}
                className={cx(
                  "grid aspect-square min-h-11 cursor-pointer place-items-center rounded-full border-[3px] has-[:focus-visible]:outline has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus",
                  checked ? "border-ink" : "border-transparent",
                )}
              >
                <input
                  type="radio"
                  name="colour"
                  value={hex}
                  checked={checked}
                  onChange={() => setProfile((p) => ({ ...p, colour: hex }))}
                  className="sr-only"
                />
                <span
                  className="size-8 rounded-full"
                  style={{ background: hex }}
                  aria-hidden="true"
                />
                <span className="sr-only">{colourName(hex)}</span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <div className="flex items-center gap-3 rounded-2xl bg-surface p-3" aria-hidden="true">
        <Avatar avatar={profile.avatar} colour={profile.colour} size="lg" />
        <p className="min-w-0 truncate text-2xl font-bold">
          {profile.displayName.trim() || "Your name here"}
        </p>
      </div>

      {error?.field === "form" && <Notice tone="error">{error.message}</Notice>}

      <Button
        type="submit"
        size="lg"
        disabled={busy}
        busy={busy}
        className="w-full"
        data-testid="join-submit"
      >
        {busy ? "Joining..." : submitLabel}
      </Button>
    </form>
  );
}
