"use client";
import { useCallback, useEffect, useRef, useState } from "react";

export type SaveStatus = "idle" | "pending" | "saving" | "saved" | "error";

/**
 * Saves the latest value a moment after changes stop, one save at a time: a burst of
 * moves (tapping "up" five times, a drag) becomes one write of the final order. A
 * change made while a save is in flight is sent when that save finishes. While
 * anything is unsaved, leaving the page asks first.
 */
export function useDebouncedSave<T>(save: (value: T) => Promise<boolean>, delay = 600) {
  const [status, setStatus] = useState<SaveStatus>("idle");
  const latest = useRef<{ value: T } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef(false);
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  const flush = useCallback(async () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (inFlight.current) return; // the running save picks up the latest value
    inFlight.current = true;
    let ok = true;
    while (latest.current) {
      const { value } = latest.current;
      latest.current = null;
      setStatus("saving");
      ok = await saveRef.current(value).catch(() => false);
    }
    inFlight.current = false;
    setStatus(ok ? "saved" : "error");
  }, []);

  const schedule = useCallback(
    (value: T) => {
      latest.current = { value };
      setStatus("pending");
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), delay);
    },
    [delay, flush],
  );

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const unsaved = status === "pending" || status === "saving";
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  return { schedule, flush, status };
}

export function saveStatusText(s: SaveStatus): string {
  switch (s) {
    case "pending":
    case "saving":
      return "Saving the order…";
    case "saved":
      return "Order saved.";
    case "error":
      return "The order wasn't saved.";
    default:
      return "";
  }
}
