"use server";
/**
 * Library scan actions for /admin/files. Every export runs through adminAction (session
 * first) and validates its input; the data functions are in ../library-scans.ts (server
 * components can call those directly with the admin client).
 */
import { refresh } from "next/cache";
import { z } from "zod";
import { adminAction, AdminActionError, parseInput } from "../action";
import {
  isMissingTable,
  libraryFileCounts,
  recentLibraryScans,
  requestRescan,
  SCAN_LIST_MAX,
} from "../library-scans";

const ListInput = z
  .object({ limit: z.number().int().min(1).max(SCAN_LIST_MAX).default(20) })
  .default({ limit: 20 });

/** Ask the worker to scan the library folder now (it starts within a minute). */
export async function requestLibraryScan() {
  return adminAction("Request a library scan", async (db) => {
    try {
      const r = await requestRescan(db, "admin");
      refresh();
      return r;
    } catch (e) {
      if (isMissingTable({ message: (e as Error)?.message }))
        throw new AdminActionError("The library tables aren't in the database yet (migration 14).");
      throw e;
    }
  });
}

/** The last scans, newest first, with their summaries. Input: `{ limit?: 1-100 }` (default 20). */
export async function getLibraryScans(input?: unknown) {
  return adminAction("List library scans", async (db) => {
    const { limit } = parseInput(ListInput, input ?? {});
    return recentLibraryScans(db, limit);
  });
}

/** Library files by status. */
export async function getLibraryFileCounts() {
  return adminAction("Count library files", (db) => libraryFileCounts(db));
}
