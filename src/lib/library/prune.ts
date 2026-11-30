/**
 * `pnpm worker --prune-library-cache [--dry-run]`: delete zip extractions nothing uses.
 * Never automatic. Only top-level folders of the cache whose names this code makes
 * (`<16>-<8>` cache keys, the older `<16>` ones, and `.tmp-*` leftovers of an interrupted
 * extraction older than an hour), only real directories (never a symlink), and only when
 * no library_files row (in any status, missing included) points at them. Refuses a cache
 * folder inside the library folder.
 */
import { lstat, opendir, readdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { LibraryStore } from "./store";
import { CACHE_KEY } from "./zip";

const LEGACY_KEY = /^[a-z2-7]{16}$/;
const TMP = /^\.tmp-[0-9a-f]{12}$/;
const TMP_AGE_MS = 60 * 60_000;

export interface PruneResult {
  kept: number;
  removed: string[];
  bytes: number;
  /** Names in the cache this never touches (not ours). */
  ignored: string[];
}

async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for await (const e of await opendir(dir, { recursive: true }))
    if (e.isFile())
      total += (await stat(path.join(e.parentPath, e.name)).catch(() => ({ size: 0 }))).size;
  return total;
}

export async function pruneLibraryCache(opts: {
  store: LibraryStore;
  cacheDir: string;
  libraryDir: string;
  dryRun?: boolean;
  now?: () => Date;
}): Promise<PruneResult> {
  const out: PruneResult = { kept: 0, removed: [], bytes: 0, ignored: [] };
  let cache: string;
  try {
    cache = await realpath(opts.cacheDir);
  } catch {
    return out; // no cache yet
  }
  const library = await realpath(opts.libraryDir).catch(() => path.resolve(opts.libraryDir));
  if (cache === library || cache.startsWith(library + path.sep))
    throw new Error("ENCORE_LIBRARY_CACHE must not be inside the library folder");
  const now = (opts.now ?? (() => new Date()))().getTime();

  const candidates: string[] = [];
  const temps: string[] = [];
  for (const name of (await readdir(cache)).sort()) {
    const st = await lstat(path.join(cache, name));
    if (!st.isDirectory()) {
      out.ignored.push(name);
      continue;
    }
    if (TMP.test(name)) {
      if (now - st.mtimeMs > TMP_AGE_MS) temps.push(name);
      else out.kept++;
    } else if (CACHE_KEY.test(name) || LEGACY_KEY.test(name)) candidates.push(name);
    else out.ignored.push(name);
  }
  const inUse = new Set<string>();
  for (let i = 0; i < candidates.length; i += 200)
    for (const d of await opts.store.cacheDirsInUse(candidates.slice(i, i + 200))) inUse.add(d);
  for (const name of [...candidates.filter((c) => !inUse.has(c)), ...temps]) {
    const dir = path.join(cache, name);
    out.bytes += await folderBytes(dir);
    out.removed.push(name);
    if (!opts.dryRun) await rm(dir, { recursive: true, force: true });
  }
  out.kept += inUse.size;
  return out;
}
