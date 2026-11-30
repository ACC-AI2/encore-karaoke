"use client";

import { useCallback, useSyncExternalStore } from "react";
import { loadHostKey, subscribeHostKey } from "./device";

/**
 * This browser's host key for `code`, kept up to date: a key made with "New
 * host code" here, or in another tab of this browser, shows at once.
 * Null on the server and when this browser has none.
 */
export function useHostKey(code: string): string | null {
  const subscribe = useCallback((onChange: () => void) => subscribeHostKey(code, onChange), [code]);
  return useSyncExternalStore(
    subscribe,
    () => loadHostKey(code),
    () => null,
  );
}
