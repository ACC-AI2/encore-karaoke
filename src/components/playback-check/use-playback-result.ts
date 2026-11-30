"use client";

import { useMemo, useSyncExternalStore } from "react";
import { CHANGE_EVENT, STORAGE_KEY, parseRecord, readRawRecord } from "./storage";

function subscribe(onChange: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === STORAGE_KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

/**
 * This browser's saved check, kept in sync across components and tabs.
 * Render it only in the browser (inside `use(browser(...))`): on the server it
 * is always null, which would read as "not checked".
 */
export function usePlaybackRecord() {
  const raw = useSyncExternalStore(
    subscribe,
    () => readRawRecord(),
    () => null,
  );
  return useMemo(() => parseRecord(raw), [raw]);
}
