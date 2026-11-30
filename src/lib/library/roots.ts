/**
 * Where the library lives, from the environment. Pure (no server-only imports), so the
 * worker, the media routes and tests share it.
 *   ENCORE_LIBRARY_DIR     the library folder (default ~/encore-library); read only
 *   ENCORE_LIBRARY_CACHE   extracted zips (default ~/.cache/encore/library)
 *   ENCORE_LIBRARY_ORDER   auto | artist-first | song-first (file names; default auto)
 *   ENCORE_LIBRARY_PUBLISHED_AT  "mtime": date new songs by the file's mtime. Default: no
 *                                date, so they list after dated YouTube songs.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseOrder, type LibraryOrder } from "./parse-file-name";

/** `~` or `~/x` -> the home directory; relative paths are resolved from the cwd. */
export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return path.resolve(p);
}

export function libraryRoots(env: Record<string, string | undefined> = process.env) {
  return {
    libraryDir: expandHome(env.ENCORE_LIBRARY_DIR?.trim() || "~/encore-library"),
    cacheDir: expandHome(env.ENCORE_LIBRARY_CACHE?.trim() || "~/.cache/encore/library"),
  };
}

export interface LibraryConfig {
  libraryDir: string;
  cacheDir: string;
  order: LibraryOrder;
  publishedAt: "mtime" | "none";
  /**
   * Scans run when ENCORE_LIBRARY_DIR is set, or the default folder exists. Once on, a
   * folder that later goes missing (an unmounted disk) is "not available", not "empty".
   */
  enabled: boolean;
}

export function libraryConfig(
  env: Record<string, string | undefined> = process.env,
): LibraryConfig {
  const roots = libraryRoots(env);
  return {
    ...roots,
    order: parseOrder(env.ENCORE_LIBRARY_ORDER),
    publishedAt:
      env.ENCORE_LIBRARY_PUBLISHED_AT?.trim().toLowerCase() === "mtime" ? "mtime" : "none",
    enabled: Boolean(env.ENCORE_LIBRARY_DIR?.trim()) || existsSync(roots.libraryDir),
  };
}
