"use client";

import { useCallback, useEffect, useState } from "react";
import { errorMessage } from "@/lib/room/errors";

export type Flash = { id: number; text: string; tone: "success" | "error" };
export type ShowFlash = (text: string, tone?: Flash["tone"]) => void;

/** One short message at a time above the tab bar: "Added ...", or what went wrong. */
export function useFlash(): [Flash | null, ShowFlash] {
  const [flash, setFlash] = useState<Flash | null>(null);
  const show = useCallback<ShowFlash>((text, tone = "success") => {
    setFlash({ id: Date.now(), text, tone });
  }, []);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), flash.tone === "error" ? 6000 : 3500);
    return () => clearTimeout(t);
  }, [flash]);
  return [flash, show];
}

/** Runs an action and reports its error in plain words. Resolves true on success. */
export function useRun(show: ShowFlash) {
  return useCallback(
    async (action: () => Promise<unknown>, success?: string) => {
      try {
        await action();
        if (success) show(success);
        return true;
      } catch (error) {
        show(errorMessage(error), "error");
        return false;
      }
    },
    [show],
  );
}
