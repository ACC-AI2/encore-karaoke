"use server";
/** Library curation. Every export runs through adminAction (session first). */
import { z } from "zod";
import { CATALOGUE_ID, YOUTUBE_ID } from "@/lib/room/ids";
import { SONG_LANGUAGES } from "@/lib/room/languages";
import { adminAction, parseInput } from "../action";
import {
  editVideo,
  promotePasted,
  reparseVideo,
  setHidden,
  setLanguage,
  updateVideo,
} from "../catalogue";

/** Any catalogue row: a YouTube video or one of the household's files. */
const videoId = z.string().regex(CATALOGUE_ID, "not a video id");
const ids = z.array(videoId).min(1).max(1000);
/** Pasted links are YouTube videos only. */
const youTubeIds = z.array(z.string().regex(YOUTUBE_ID, "not a YouTube video id")).min(1).max(1000);
const language = z.enum(SONG_LANGUAGES).nullable();
const text = (max: number) =>
  z
    .string()
    .max(max)
    .transform((s) => s.replace(/\s+/g, " ").trim());

const EditInput = z.object({
  videoId,
  artist: text(200).transform((s) => s || null),
  song: text(300).pipe(z.string().min(1, "song can't be empty")),
  versionTags: z
    .array(text(40))
    .max(12)
    .transform((t) => [...new Set(t.filter(Boolean))]),
  language,
  note: z
    .string()
    .max(1000)
    .transform((s) => s.trim() || null),
});

export async function saveVideoEdit(input: unknown) {
  return adminAction("Save", async (db) => {
    const e = parseInput(EditInput, input);
    return editVideo(db, e.videoId, e);
  });
}

export async function reparseFromTitle(input: unknown) {
  return adminAction("Re-parse", async (db) => {
    const { videoId: id } = parseInput(z.object({ videoId }), input);
    return reparseVideo(db, id);
  });
}

export async function setVideosHidden(input: unknown) {
  return adminAction("Hide", async (db) => {
    const r = parseInput(z.object({ videoIds: ids, hidden: z.boolean() }), input);
    return { changed: await setHidden(db, r.videoIds, r.hidden), videoIds: r.videoIds };
  });
}

export async function setVideosLanguage(input: unknown) {
  return adminAction("Set language", async (db) => {
    const r = parseInput(z.object({ videoIds: ids, language }), input);
    return { changed: await setLanguage(db, r.videoIds, r.language), videoIds: r.videoIds };
  });
}

/** Duplicates: keep one version visible (unhiding it if needed) and hide the others. */
export async function keepOneVersion(input: unknown) {
  return adminAction("Keep version", async (db) => {
    const r = parseInput(
      z
        .object({ keep: videoId, hide: z.array(videoId).max(50) })
        .refine((x) => !x.hide.includes(x.keep), "the kept video can't also be hidden"),
      input,
    );
    await updateVideo(db, r.keep, { hidden: false });
    const hidden = r.hide.length ? await setHidden(db, r.hide, true) : 0;
    return { kept: r.keep, hidden };
  });
}

/** Promote songs guests pasted by link into the library (search then lists them). */
export async function addPastedToLibrary(input: unknown) {
  return adminAction("Add to library", async (db) => {
    const r = parseInput(z.object({ videoIds: youTubeIds }), input);
    return { videoIds: await promotePasted(db, r.videoIds) };
  });
}
