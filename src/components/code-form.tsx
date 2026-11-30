"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { Button } from "./ui";

/** Letters only, upper case, at most four. */
export function cleanCode(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .slice(0, 4);
}

/** "Join with a code" on the landing page: four letters, then on to /join/CODE. */
export function CodeForm() {
  const router = useRouter();
  const id = useId();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (code.length !== 4) {
          setError("Room codes are four letters, shown on the TV.");
          return;
        }
        router.push(`/join/${code}`);
      }}
    >
      <label htmlFor={id} className="text-lg font-bold">
        Join a party
      </label>
      <div className="flex gap-3">
        <input
          id={id}
          name="code"
          value={code}
          onChange={(e) => {
            setCode(cleanCode(e.target.value));
            setError(null);
          }}
          inputMode="text"
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          placeholder="ABCD"
          aria-describedby={`${id}-hint`}
          aria-invalid={error ? true : undefined}
          className="display min-h-14 w-0 flex-1 rounded-xl border-2 border-line bg-surface px-4 text-center text-4xl tracking-[0.3em] uppercase placeholder:text-muted/60"
        />
        <Button type="submit" size="lg" variant="secondary">
          Join
        </Button>
      </div>
      <p id={`${id}-hint`} className={error ? "font-bold text-danger" : "text-muted"}>
        {error ?? "The four letters on the TV screen."}
      </p>
    </form>
  );
}
