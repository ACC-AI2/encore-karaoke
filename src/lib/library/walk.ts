/**
 * Walk the library folder one directory at a time, in a fixed order, so a scan can stop
 * anywhere and resume after the last directory it finished (`after`).
 *
 * - Order: depth-first, a directory's own files before its subdirectories, names
 *   compared as strings at every level. Equivalently, directories in the order of their
 *   path segments; `compareDirs` is that order.
 * - Never follows symlinks (files or directories): they are counted and skipped.
 * - Skips dotfiles and dot-directories, `*.partial`, `*.tmp`, `*.crdownload`, and
 *   anything that isn't .mp3, .cdg or .zip (any case).
 * - A file modified in the last `settleMs` (default 60 s) is still being copied or
 *   synced: it is yielded with `settling: true`, so the scan can keep what it knew
 *   about it without reading it.
 * - A directory that can't be read makes the walk incomplete (`errors`): a scan must
 *   then not mark anything missing, since that directory's files weren't looked at.
 * Holds one directory's entries at a time, plus the stack of pending subdirectories.
 */
import type { Dirent } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import path from "node:path";

export interface WalkFile {
  name: string;
  /** Library-relative, "/"-separated. */
  rel: string;
  ext: ".mp3" | ".cdg" | ".zip";
  size: number;
  mtimeMs: number;
  settling: boolean;
}

export interface WalkDir {
  /** Library-relative ("" for the root). */
  rel: string;
  files: WalkFile[];
  /** Symlinks and ignored names seen in this directory. */
  skipped: { symlinks: number; ignored: number };
}

export interface WalkOptions {
  root: string;
  /** Resume: skip every directory up to and including this one. */
  after?: string | null;
  settleMs?: number;
  now?: () => number;
  signal?: AbortSignal;
  /** Called for a directory that can't be read (the walk is then incomplete). */
  onError?: (rel: string, error: Error) => void;
}

const SKIP_SUFFIX = /\.(partial|tmp|crdownload|part|download)$/i;

const segments = (rel: string) => (rel === "" ? [] : rel.split("/"));

/** The walk order of two directories: negative if `a` comes first. */
export function compareDirs(a: string, b: string): number {
  const x = segments(a);
  const y = segments(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

const isWithin = (dir: string, ancestor: string) =>
  ancestor === "" || dir === ancestor || dir.startsWith(`${ancestor}/`);

export async function* walkLibrary(opts: WalkOptions): AsyncGenerator<WalkDir> {
  const settleMs = opts.settleMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const after = opts.after ?? null;

  async function* visit(rel: string): AsyncGenerator<WalkDir> {
    if (opts.signal?.aborted) return;
    // A whole subtree before the cursor (and not holding it) was finished earlier.
    if (after !== null && compareDirs(rel, after) < 0 && !isWithin(after, rel)) return;
    const abs = rel === "" ? opts.root : path.join(opts.root, ...segments(rel));
    const entries: Dirent[] = [];
    try {
      const dir = await opendir(abs);
      for await (const e of dir) entries.push(e);
    } catch (e) {
      opts.onError?.(rel, e as Error);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const files: WalkFile[] = [];
    const subdirs: string[] = [];
    const skipped = { symlinks: 0, ignored: 0 };
    for (const e of entries) {
      if (e.name.startsWith(".") || SKIP_SUFFIX.test(e.name)) {
        skipped.ignored++;
        continue;
      }
      if (e.isSymbolicLink()) {
        skipped.symlinks++;
        continue;
      }
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        subdirs.push(childRel);
        continue;
      }
      if (!e.isFile()) {
        skipped.ignored++;
        continue;
      }
      const ext = path.extname(e.name).toLowerCase();
      if (ext !== ".mp3" && ext !== ".cdg" && ext !== ".zip") {
        skipped.ignored++;
        continue;
      }
      try {
        const st = await lstat(path.join(abs, e.name));
        if (!st.isFile()) continue;
        files.push({
          name: e.name,
          rel: childRel,
          ext,
          size: st.size,
          mtimeMs: st.mtimeMs,
          settling: now() - st.mtimeMs < settleMs,
        });
      } catch {
        // Gone between the listing and the stat: as if never listed.
      }
    }
    if (after === null || compareDirs(rel, after) > 0) yield { rel, files, skipped };
    for (const sub of subdirs) yield* visit(sub);
  }

  yield* visit("");
}
