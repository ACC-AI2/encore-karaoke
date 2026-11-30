/**
 * Small per-device memory kept in localStorage: the last profile used to join
 * (so a returning phone joins in one tap) and host keys of rooms this TV
 * created (the contract hands the key over once, at createRoom).
 */
import type { JoinProfile } from "./types";

const PROFILE_KEY = "encore:profile";
const HOST_KEY_PREFIX = "encore:host-key:";

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadProfile(): JoinProfile | null {
  try {
    const raw = store()?.getItem(PROFILE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<JoinProfile>;
    if (typeof value.displayName !== "string") return null;
    return {
      displayName: value.displayName,
      avatar: typeof value.avatar === "string" ? value.avatar : "",
      colour: typeof value.colour === "string" ? value.colour : "",
    };
  } catch {
    return null;
  }
}

export function saveProfile(profile: JoinProfile) {
  try {
    store()?.setItem(PROFILE_KEY, JSON.stringify(profile));
  } catch {
    /* private mode: fine, just not remembered */
  }
}

/** Fired on this page when a host key is saved or forgotten; other tabs get the `storage` event. */
const HOST_KEY_EVENT = "encore:host-key";

function announceHostKey(code: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(HOST_KEY_EVENT, { detail: code.toUpperCase() }));
}

export function saveHostKey(code: string, key: string) {
  try {
    store()?.setItem(HOST_KEY_PREFIX + code.toUpperCase(), key);
  } catch {
    /* ignore */
  }
  announceHostKey(code);
}

/** Drop a key that no longer works (this device stepped down as host). */
export function forgetHostKey(code: string) {
  try {
    store()?.removeItem(HOST_KEY_PREFIX + code.toUpperCase());
  } catch {
    /* ignore */
  }
  announceHostKey(code);
}

/**
 * Call `onChange` when this browser's host key for `code` changes: saved on
 * this page, or in another tab of this browser (a TV page and the host console
 * opened from it share storage). A key made on another device never arrives.
 */
export function subscribeHostKey(code: string, onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const want = code.toUpperCase();
  const onLocal = (e: Event) => {
    if ((e as CustomEvent<string>).detail === want) onChange();
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === HOST_KEY_PREFIX + want) onChange();
  };
  window.addEventListener(HOST_KEY_EVENT, onLocal);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(HOST_KEY_EVENT, onLocal);
    window.removeEventListener("storage", onStorage);
  };
}

export function loadHostKey(code: string): string | null {
  try {
    return store()?.getItem(HOST_KEY_PREFIX + code.toUpperCase()) ?? null;
  } catch {
    return null;
  }
}

/**
 * Host keys travel in the URL fragment (`/host/CODE#key=…`, `/tv/CODE#key=…`),
 * which browsers never send to a server, so the key stays out of proxy and
 * server logs and Referer headers. `?key=` is still read so older links work,
 * but nothing generates it any more.
 */
export function hostKeyHash(key: string): string {
  return `#key=${encodeURIComponent(key)}`;
}

export function readHostKeyFromUrl(location: Pick<Location, "hash" | "search">): string | null {
  const fromHash = new URLSearchParams(location.hash.replace(/^#/, "")).get("key");
  if (fromHash) return fromHash;
  return new URLSearchParams(location.search).get("key");
}

/** Remove the key from the address bar and history once it has been used. */
export function stripHostKeyFromUrl() {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.delete("key");
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  hash.delete("key");
  url.hash = hash.toString();
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}
