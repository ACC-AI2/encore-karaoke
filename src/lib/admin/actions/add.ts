"use server";
/** "Add songs" (manual imports). Every export runs through adminAction (session first). */
import { refresh } from "next/cache";
import { z } from "zod";
import { adminAction, AdminActionError, parseInput } from "../action";
import {
  checkImport,
  forgetImport,
  ImportRefused,
  previewImport,
  recallImport,
  rememberImport,
  saveImport,
} from "../import";
import { SupabaseImportStore } from "../import-store";
import { ADMIN_UNITS_BUDGET, adminYouTube } from "../youtube";
import { QuotaStop } from "../../youtube/sync";
import { YouTubeApiError } from "../../youtube/api";
import type { ImportPreview } from "../types";

const Text = z.object({ text: z.string().max(100_000) });

function youtubeMessage(e: unknown): never {
  if (e instanceof ImportRefused) throw new AdminActionError(e.message);
  if (e instanceof QuotaStop) throw new AdminActionError(`Stopped: ${e.message}.`);
  if (e instanceof YouTubeApiError) {
    if (e.kind === "not_found")
      throw new AdminActionError("YouTube couldn't find that playlist (it may be private).");
    throw new AdminActionError(`YouTube refused the lookup: ${e.message}`);
  }
  throw e;
}

/** Free: parses the text and checks the library. Says what the lookup will cost. */
export async function checkSongImport(input: unknown) {
  return adminAction("Check", async (db) => {
    const { text } = parseInput(Text, input);
    return checkImport(new SupabaseImportStore(db), text, ADMIN_UNITS_BUDGET);
  });
}

/** Spends units: looks the videos up on YouTube and keeps the result for saving. */
export async function previewSongImport(input: unknown) {
  return adminAction("Look up", async (db): Promise<ImportPreview> => {
    const { text } = parseInput(Text, input);
    const { api } = adminYouTube(db);
    try {
      const { preview, pending } = await previewImport(
        { store: new SupabaseImportStore(db), api, unitsBudget: ADMIN_UNITS_BUDGET },
        text,
      );
      refresh(); // the units meter in the top bar
      return { ...preview, token: rememberImport(pending) };
    } catch (e) {
      youtubeMessage(e);
    }
  });
}

const SaveInput = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  items: z
    .array(
      z.object({
        videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
        artist: z.string().max(200).nullable(),
        song: z.string().max(300),
      }),
    )
    .min(1)
    .max(1000),
});

export async function saveSongImport(input: unknown) {
  return adminAction("Save", async (db) => {
    const { token, items } = parseInput(SaveInput, input);
    const pending = recallImport(token);
    if (!pending)
      throw new AdminActionError(
        "This preview has expired (they last 30 minutes). Look the songs up again.",
      );
    const r = await saveImport(new SupabaseImportStore(db), pending, items);
    forgetImport(token);
    refresh();
    return r;
  });
}
