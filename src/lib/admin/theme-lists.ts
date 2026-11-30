/**
 * Theme song lists against the real catalogue.
 *
 * Each theme names its featured songs by catalogue id (src/themes/configs.ts). Some
 * of those ids exist only in the mock catalogue, so on the real database a theme's
 * picks would come back short. Two things fix that without touching the themes:
 *
 *   1. The room client prefers the curator's published list tagged with the theme
 *      (src/lib/room/supabase-client.ts getSongs); the ids are the fallback.
 *   2. This seed makes those lists: for every featured song (its name and artist
 *      from the mock catalogue's entry for that id) it picks the best real match.
 *
 * A match must be playable and not hidden, have a sensible duration (1 to 10
 * minutes), and carry the song's name; then the featured id itself wins, then the
 * right artist, a starred channel, "karaoke" in the title and a 2-7 minute length.
 *
 * Idempotent: a theme's list is found by its theme tag; a second run with the same
 * catalogue changes nothing. The seed's description is a line for guests ("Songs for
 * the Christmas theme.") and a marker with a hash of what it last wrote (title,
 * published, the songs in order); phones and the host never show the marker
 * (src/lib/room/list-description.ts). A list whose hash doesn't
 * match what it holds now (a curator renamed it, unpublished it, added, removed
 * or reordered a song, or rewrote the description) is a curator's list and is
 * never changed, only reported. A list in the seed's older wording (LEGACY_SEED_NOTE)
 * with a matching hash is still the seed's: the next run rewrites its description.
 * `--apply` writes; without it nothing is written.
 *
 * Who may run it: the worker command, with the service role (the admin_* list RPCs
 * are service_role only).
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { LEGACY_SEED_NOTE, SEED_MARKER } from "../room/list-description";
import { MOCK_CATALOGUE } from "../room/mock-catalogue";
import { THEMES, type Theme } from "../../themes";

/** The guests' line at the start of a seeded list's description; the marker follows. */
export const seedNote = (themeName: string) => `Songs for the ${themeName} theme.`;

/** The hash of a list as the seed wrote it: any curator edit changes it. */
export function seedHash(l: { title: string; published: boolean; videoIds: string[] }): string {
  return createHash("sha256")
    .update(JSON.stringify([l.title, l.published, l.videoIds]))
    .digest("hex")
    .slice(0, 16);
}

export function seedDescription(
  l: { title: string; published: boolean; videoIds: string[] },
  themeName: string,
) {
  return `${seedNote(themeName)} (seed ${seedHash(l)})`;
}

/** The seed's sentence for any theme name: ownership never depends on the name. */
const SEED_NOTE_SHAPE = /^Songs for the [^\n]{1,80} theme\.$/;

/**
 * Is this list exactly as the seed last wrote it (now, or in its older wording)?
 * Keyed on the list's theme tag (the store finds it by theme id) and the hash of
 * what it holds, not on the theme's display name: renaming a theme (its `name`
 * in src/themes/configs.ts) doesn't turn the seed's lists into curated ones; the
 * next run rewrites the sentence with the new name.
 */
export function seedOwns(l: ThemeList): boolean {
  const marker = ` (seed ${seedHash(l)})`;
  if (!l.description?.endsWith(marker)) return false;
  const note = l.description.slice(0, -marker.length);
  return note === LEGACY_SEED_NOTE || SEED_NOTE_SHAPE.test(note);
}

export interface Wanted {
  featuredId: string;
  song: string;
  artist: string | null;
}

export interface Candidate {
  videoId: string;
  song: string;
  artist: string | null;
  rawTitle: string;
  durationSeconds: number | null;
  embeddable: boolean;
  hidden: boolean;
  starredChannel: boolean;
}

export interface ThemeList {
  id: string;
  title: string;
  description: string | null;
  published: boolean;
  videoIds: string[];
}

export interface ThemeListStore {
  /** Catalogue rows whose song name contains `song` (case-insensitive). */
  candidates(song: string): Promise<Candidate[]>;
  /** Which of these ids are in the catalogue, playable and not hidden. */
  playableIds(ids: string[]): Promise<Set<string>>;
  /** The list tagged with this theme (the seed's own first), or null. */
  themeList(themeId: string): Promise<ThemeList | null>;
  /** Create (id null) or update a list; answers its id. */
  saveList(l: {
    id: string | null;
    title: string;
    description: string;
    themeId: string;
    published: boolean;
  }): Promise<string>;
  /** Make the list hold exactly these songs, in this order. */
  setSongs(id: string, have: string[], want: string[]): Promise<void>;
}

const fold = (s: string | null | undefined) =>
  (s ?? "")
    .replace(/&/g, " and ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** The featured songs of a theme, named from the mock catalogue's entries. */
export function wantedFor(theme: Theme): Wanted[] {
  const byId = new Map(MOCK_CATALOGUE.map((s) => [s.videoId, s]));
  return theme.featured.flatMap((id) => {
    const s = byId.get(id);
    return s ? [{ featuredId: id, song: s.song, artist: s.artist }] : [];
  });
}

/** Higher is better; null when the row can't stand in for the song at all. */
export function score(want: Wanted, c: Candidate): number | null {
  if (!c.embeddable || c.hidden) return null;
  const d = c.durationSeconds;
  if (d !== null && (d < 60 || d > 600)) return null;
  const song = fold(want.song);
  const name = fold(c.song);
  const exactSong = name === song;
  if (!exactSong && !` ${name} `.includes(` ${song} `)) return null;
  // The main artist: "Mark Ronson ft. Bruno Mars" is matched by "Mark Ronson".
  const artist = fold(want.artist).split(/ (?:ft|feat|featuring|with|x) /)[0];
  const title = ` ${fold(c.rawTitle)} `;
  const artistHit =
    artist !== "" &&
    (fold(c.artist).split(/ (?:ft|feat|featuring|with|x) /)[0] === artist ||
      title.includes(` ${artist} `));
  // The right song by someone else (a different "Silent Night" is fine, a different
  // "Hello" is not): a near-match on the name needs the artist too.
  if (!exactSong && !artistHit) return null;
  let s = 0;
  if (c.videoId === want.featuredId) s += 100;
  if (artistHit) s += 20;
  if (exactSong) s += 10;
  if (c.starredChannel) s += 8;
  if (/karaoke/i.test(c.rawTitle)) s += 4;
  if (d !== null && d >= 120 && d <= 420) s += 2;
  if (/\b(live|cover|remix|instrumental)\b/i.test(c.rawTitle)) s -= 6;
  return s;
}

export function pickBest(want: Wanted, candidates: Candidate[]): Candidate | null {
  let best: { c: Candidate; s: number } | null = null;
  for (const c of candidates) {
    const s = score(want, c);
    if (s === null) continue;
    if (!best || s > best.s || (s === best.s && c.videoId < best.c.videoId)) best = { c, s };
  }
  return best?.c ?? null;
}

export interface ThemePlan {
  themeId: string;
  title: string;
  picks: { want: Wanted; pick: Candidate | null }[];
  /** What happens: a new list, new songs for the seed's list, nothing, or left alone. */
  action: "create" | "update" | "unchanged" | "curated" | "nothing_found";
  listId: string | null;
}

export async function planThemeLists(
  store: ThemeListStore,
  themes: readonly Theme[] = THEMES,
): Promise<ThemePlan[]> {
  const plans: ThemePlan[] = [];
  for (const theme of themes) {
    const picks: ThemePlan["picks"] = [];
    const used = new Set<string>();
    for (const want of wantedFor(theme)) {
      const pick = pickBest(
        want,
        (await store.candidates(want.song)).filter((c) => !used.has(c.videoId)),
      );
      if (pick) used.add(pick.videoId);
      picks.push({ want, pick });
    }
    const ids = picks.flatMap((p) => (p.pick ? [p.pick.videoId] : []));
    const list = await store.themeList(theme.id);
    const action: ThemePlan["action"] =
      list && !seedOwns(list)
        ? "curated"
        : ids.length === 0
          ? "nothing_found"
          : !list
            ? "create"
            : list.videoIds.join() === ids.join() &&
                list.description === seedDescription(list, theme.name)
              ? "unchanged"
              : "update"; // new songs, or the older wording to replace
    plans.push({ themeId: theme.id, title: theme.name, picks, action, listId: list?.id ?? null });
  }
  return plans;
}

export async function applyThemeLists(store: ThemeListStore, plans: ThemePlan[]): Promise<void> {
  for (const p of plans) {
    if (p.action !== "create" && p.action !== "update") continue;
    const ids = p.picks.flatMap((x) => (x.pick ? [x.pick.videoId] : []));
    const existing = p.listId ? await store.themeList(p.themeId) : null;
    // Read again just before writing: a curator who edited it since the plan wins.
    if (existing && !seedOwns(existing)) continue;
    const title = existing?.title ?? p.title;
    const published = existing?.published ?? true;
    const id = await store.saveList({
      id: existing?.id ?? null,
      title,
      description: seedDescription({ title, published, videoIds: ids }, p.title),
      themeId: p.themeId,
      published,
    });
    await store.setSongs(id, existing?.videoIds ?? [], ids);
  }
}

/** Lines for the log: one per theme, one per pick. */
export function describePlans(plans: ThemePlan[]): string[] {
  const out: string[] = [];
  for (const p of plans) {
    const found = p.picks.filter((x) => x.pick).length;
    out.push(`${p.title} (${p.themeId}): ${p.action}, ${found}/${p.picks.length} songs found`);
    for (const { want, pick } of p.picks)
      out.push(
        `  ${want.artist ?? "?"} - ${want.song}: ${
          pick
            ? `${pick.videoId}${pick.videoId === want.featuredId ? " (the featured id)" : ""} "${pick.rawTitle}"${pick.durationSeconds ? ` ${pick.durationSeconds}s` : ""}${pick.starredChannel ? " starred" : ""}`
            : "no playable match"
        }`,
      );
  }
  return out;
}

/**
 * For the Status page: featured ids the real catalogue can't play, per theme. A theme
 * with a published list of playable songs is covered (rooms show the list, not the
 * ids), so it has none missing.
 */
export async function featuredMissing(
  store: Pick<ThemeListStore, "playableIds"> & { coveredThemes?(): Promise<Set<string>> },
  themes: readonly Theme[] = THEMES,
): Promise<{ themeId: string; themeName: string; videoIds: string[] }[]> {
  const all = [...new Set(themes.flatMap((t) => t.featured))];
  const [ok, covered] = await Promise.all([
    store.playableIds(all),
    store.coveredThemes?.() ?? Promise.resolve(new Set<string>()),
  ]);
  return themes.map((t) => ({
    themeId: t.id,
    themeName: t.name,
    videoIds: covered.has(t.id) ? [] : t.featured.filter((id) => !ok.has(id)),
  }));
}

// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
const TIMEOUT_MS = 20_000;
const signal = () => AbortSignal.timeout(TIMEOUT_MS);

function check<T>(op: string, r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(`${op}: ${r.error.message}`);
  return r.data;
}

/** The ThemeListStore over Supabase with the service role. */
export class SupabaseThemeListStore implements ThemeListStore {
  private readonly db: SupabaseClient;
  constructor(db: SupabaseClient) {
    this.db = db;
  }

  async candidates(song: string): Promise<Candidate[]> {
    const like = `%${song.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = check(
      "candidates",
      await this.db
        .from("catalogue_videos")
        .select(
          "video_id, song, artist, raw_title, duration_seconds, embeddable, hidden, channel_starred",
        )
        .ilike("song", like)
        .eq("embeddable", true)
        .eq("hidden", false)
        .limit(200)
        .abortSignal(signal()),
    ) as Row[];
    return rows.map((r) => ({
      videoId: String(r.video_id),
      song: String(r.song ?? ""),
      artist: typeof r.artist === "string" ? r.artist : null,
      rawTitle: String(r.raw_title ?? ""),
      durationSeconds: typeof r.duration_seconds === "number" ? r.duration_seconds : null,
      embeddable: r.embeddable === true,
      hidden: r.hidden === true,
      starredChannel: r.channel_starred === true,
    }));
  }

  async playableIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = check(
      "playableIds",
      await this.db
        .from("catalogue_videos")
        .select("video_id")
        .in("video_id", ids)
        .eq("embeddable", true)
        .eq("hidden", false)
        .abortSignal(signal()),
    ) as Row[];
    return new Set(rows.map((r) => String(r.video_id)));
  }

  /** Themes with a published list holding playable songs. */
  async coveredThemes(): Promise<Set<string>> {
    const lists = check(
      "admin_list_song_lists",
      await this.db.rpc("admin_list_song_lists").abortSignal(signal()),
    ) as Row[] | null;
    return new Set(
      (lists ?? [])
        .filter(
          (l) =>
            l.published === true &&
            typeof l.theme_id === "string" &&
            Number(l.playable_count ?? 0) > 0,
        )
        .map((l) => String(l.theme_id)),
    );
  }

  async themeList(themeId: string): Promise<ThemeList | null> {
    const lists = (
      check(
        "admin_list_song_lists",
        await this.db.rpc("admin_list_song_lists").abortSignal(signal()),
      ) as Row[] | null
    )?.filter((l) => l.theme_id === themeId);
    if (!lists?.length) return null;
    const l =
      lists.find((x) => typeof x.description === "string" && SEED_MARKER.test(x.description)) ??
      lists[0];
    const detail = check(
      "admin_get_song_list",
      await this.db.rpc("admin_get_song_list", { p_id: l.id }).abortSignal(signal()),
    ) as { items?: Row[] | null } | null;
    const items = [...(detail?.items ?? [])].sort(
      (a, b) => Number(a.position ?? 0) - Number(b.position ?? 0),
    );
    return {
      id: String(l.id),
      title: String(l.title ?? ""),
      description: typeof l.description === "string" ? l.description : null,
      published: l.published === true,
      videoIds: items.map((i) => String(i.video_id)),
    };
  }

  async saveList(l: {
    id: string | null;
    title: string;
    description: string;
    themeId: string;
    published: boolean;
  }): Promise<string> {
    const id = check(
      "admin_upsert_song_list",
      await this.db
        .rpc("admin_upsert_song_list", {
          p_id: l.id,
          p_title: l.title,
          p_description: l.description,
          p_theme_id: l.themeId,
          p_published: l.published,
        })
        .abortSignal(signal()),
    );
    if (typeof id !== "string") throw new Error("admin_upsert_song_list: no id returned");
    return id;
  }

  async setSongs(id: string, have: string[], want: string[]): Promise<void> {
    const gone = have.filter((v) => !want.includes(v));
    const added = want.filter((v) => !have.includes(v));
    if (gone.length)
      check(
        "admin_remove_from_song_list",
        await this.db
          .rpc("admin_remove_from_song_list", { p_id: id, p_video_ids: gone })
          .abortSignal(signal()),
      );
    if (added.length)
      check(
        "admin_add_to_song_list",
        await this.db
          .rpc("admin_add_to_song_list", { p_id: id, p_video_ids: added })
          .abortSignal(signal()),
      );
    check(
      "admin_reorder_song_list",
      await this.db
        .rpc("admin_reorder_song_list", { p_id: id, p_video_ids: want })
        .abortSignal(signal()),
    );
  }
}
