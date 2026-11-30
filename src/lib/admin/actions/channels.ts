"use server";
/** Channel administration. Every export runs through adminAction (session first). */
import { refresh } from "next/cache";
import { z } from "zod";
import { SONG_LANGUAGES } from "@/lib/room/languages";
import { adminAction, AdminActionError, parseInput } from "../action";
import {
  addChannel,
  sampleChannel,
  SAMPLE_UNITS,
  setStarred,
  startSync,
  stopSync,
} from "../channels";
import { unitsToday } from "../import-store";
import { ADMIN_UNITS_BUDGET, adminYouTube } from "../youtube";
import { ChannelNotFound, QuotaStop } from "../../youtube/sync";
import { YouTubeApiError } from "../../youtube/api";

const channelId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "not a channel id");
const channelInput = z.string().trim().min(2).max(300);

function explain(e: unknown): never {
  if (e instanceof ChannelNotFound)
    throw new AdminActionError("No YouTube channel found for that link or handle.");
  if (e instanceof QuotaStop) throw new AdminActionError(`Stopped: ${e.message}.`);
  if (e instanceof YouTubeApiError) throw new AdminActionError(`YouTube refused: ${e.message}`);
  throw e;
}

async function ensureBudget(db: Parameters<typeof unitsToday>[0], units: number) {
  const used = await unitsToday(db);
  if (used + units > ADMIN_UNITS_BUDGET)
    throw new AdminActionError(
      `That needs ${units} units and ${used} of today's ${ADMIN_UNITS_BUDGET} are used.`,
    );
}

export async function sampleChannelUploads(input: unknown) {
  return adminAction("Sample", async (db) => {
    const { input: text } = parseInput(z.object({ input: channelInput }), input);
    await ensureBudget(db, SAMPLE_UNITS);
    try {
      return await sampleChannel(db, adminYouTube(db).api, text);
    } catch (e) {
      explain(e);
    }
  });
}

const AddInput = z.object({
  input: channelInput,
  language: z.enum(SONG_LANGUAGES).nullable(),
  starred: z.boolean(),
  sync: z.boolean(),
});

export async function addChannelToLibrary(input: unknown) {
  return adminAction("Add channel", async (db) => {
    const a = parseInput(AddInput, input);
    await ensureBudget(db, 1);
    try {
      const r = await addChannel(db, adminYouTube(db).api, a);
      refresh();
      return r;
    } catch (e) {
      explain(e);
    }
  });
}

export async function setChannelStarred(input: unknown) {
  return adminAction("Star", async (db) => {
    const r = parseInput(z.object({ channelId, starred: z.boolean() }), input);
    await setStarred(db, r.channelId, r.starred);
    refresh();
    return { starred: r.starred };
  });
}

export async function stopChannelSync(input: unknown) {
  return adminAction("Stop syncing", async (db) => {
    const r = parseInput(z.object({ channelId }), input);
    await stopSync(db, r.channelId);
    refresh();
    return null;
  });
}

export async function startChannelSync(input: unknown) {
  return adminAction("Sync", async (db) => {
    const r = parseInput(z.object({ channelId }), input);
    await startSync(db, r.channelId);
    refresh();
    return null;
  });
}
