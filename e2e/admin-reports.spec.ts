import type { SupabaseClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import { signInAdmin } from "./admin-auth";
import { adminDb, NO_ADMIN, NO_DATABASE } from "./e2e-env";

/**
 * Song reports in the admin area, against the real Supabase project (as admin.spec.ts).
 *
 * The report RPCs come with migration 20261128150000_song_reports.sql. Until it is
 * applied, only the "not updated yet" test runs and the rest skip; once it is, the
 * reverse. Data rules: the reports made here belong to three fixed fake device ids
 * (song_reports.user_id has no foreign key) on two real, visible catalogue videos.
 * They are deleted in beforeAll (an interrupted run's leftovers) and afterAll, and a
 * video this run banned is unhidden again through admin_update_video (a direct UPDATE
 * of catalogue_videos.hidden is silently reverted by the curation guard).
 */

const db: SupabaseClient | null = adminDb();

/** Fake devices: only this spec ever uses these ids. */
const DEVICES = [
  "e2e0e2e0-0000-4000-8000-000000000001",
  "e2e0e2e0-0000-4000-8000-000000000002",
  "e2e0e2e0-0000-4000-8000-000000000003",
];
const EVIL_NOTE = "<script>window.__pwned = 1</script> see https://evil.example/win";

test.describe.configure({ mode: "serial" });
test.skip(!!(NO_DATABASE ?? NO_ADMIN), NO_DATABASE ?? NO_ADMIN ?? "");

interface Video {
  video_id: string;
  song: string;
  channel_id: string | null;
}
/** [0] gets banned, [1] dismissed. */
let videos: Video[] = [];
/** Videos this run hid, to unhide afterwards. */
const banned = new Set<string>();

async function deleteTestReports() {
  const { error } = await db!.from("song_reports").delete().in("user_id", DEVICES);
  if (error) throw new Error(`delete song_reports: ${error.message}`);
}

async function states(videoId: string): Promise<string[]> {
  const { data, error } = await db!
    .from("song_reports")
    .select("state")
    .eq("video_id", videoId)
    .in("user_id", DEVICES);
  if (error) throw new Error(error.message);
  return (data as { state: string }[]).map((r) => r.state).sort();
}

async function isHidden(videoId: string): Promise<boolean> {
  const { data, error } = await db!
    .from("catalogue_videos")
    .select("hidden")
    .eq("video_id", videoId)
    .single();
  if (error) throw new Error(error.message);
  return (data as { hidden: boolean }).hidden;
}

const signIn = (page: Page) => signInAdmin(page);

test.beforeAll(async () => {
  // Migration 13 is applied everywhere: a missing function is a failure here.
  const { error } = await db!.rpc("admin_song_report_counts");
  if (error) throw new Error(`admin_song_report_counts: ${error.message}`);
  await deleteTestReports();

  const { data, error: e2 } = await db!
    .from("catalogue_videos")
    .select("video_id, song, channel_id")
    .eq("hidden", false)
    .eq("embeddable", true)
    .neq("song", "")
    .order("video_id")
    .limit(2);
  if (e2) throw new Error(`catalogue_videos: ${e2.message}`);
  videos = data as Video[];
  if (videos.length < 2) throw new Error("needs two visible, playable videos in the catalogue");

  const [ban, dismiss] = videos;
  const { error: e3 } = await db!.from("song_reports").insert([
    { video_id: ban.video_id, user_id: DEVICES[0], reason: "advert", note: EVIL_NOTE },
    { video_id: ban.video_id, user_id: DEVICES[1], reason: "advert", note: null },
    { video_id: ban.video_id, user_id: DEVICES[2], reason: "wrong_song", note: "e2e: not it" },
    { video_id: dismiss.video_id, user_id: DEVICES[0], reason: "not_karaoke", note: null },
  ]);
  if (e3) throw new Error(`insert song_reports: ${e3.message}`);
});

test.afterAll(async () => {
  await deleteTestReports();
  for (const id of banned) {
    const { error } = await db!.rpc("admin_update_video", {
      p_video_id: id,
      p_changes: { hidden: false },
    });
    if (error) throw new Error(`unhide ${id}: ${error.message}`);
  }
});

test("signed out, the reports page sends you to sign in", async ({ page }) => {
  await page.goto("/admin/reports");
  await expect(page).toHaveURL(/\/admin\/login$/);
});

test.describe("song reports", () => {
  test("Open lists the reports, with reasons, and notes as plain text", async ({ page }) => {
    await signIn(page);
    await expect(page.locator(".ad-nav-badge")).toBeVisible();
    await page.goto("/admin/reports");
    const row = page.getByTestId(`report-${videos[0].video_id}`);
    await expect(row).toContainText("3 reports");
    const reasons = row.getByRole("list", { name: "Reasons" });
    await expect(reasons).toContainText("Advert 2");
    await expect(reasons).toContainText("Wrong song 1");
    const notes = row.getByRole("list", { name: "Latest notes" });
    await expect(notes).toContainText(EVIL_NOTE);
    await expect(notes).toContainText("e2e: not it");
    await expect(notes.getByRole("link")).toHaveCount(0);
    await expect(row.locator("script")).toHaveCount(0);
    expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
    const yt = row.getByRole("link", { name: /Watch on YouTube/ });
    await expect(yt).toHaveAttribute(
      "href",
      `https://www.youtube.com/watch?v=${videos[0].video_id}`,
    );
    await expect(yt).toHaveAttribute("rel", "noopener noreferrer");
    await expect(page.getByTestId(`report-${videos[1].video_id}`)).toContainText("1 report");
  });

  test("dismiss, then reopen from Dismissed", async ({ page }) => {
    const id = videos[1].video_id;
    await signIn(page);
    await page.goto("/admin/reports");
    await page
      .getByTestId(`report-${id}`)
      .getByRole("button", { name: /^Dismiss the reports/ })
      .click();
    await expect(page.getByRole("status")).toContainText("It stays in the library.");
    await expect(page.getByTestId(`report-${id}`)).toHaveCount(0);
    await expect.poll(() => states(id)).toEqual(["dismissed"]);
    expect(await isHidden(id)).toBe(false);

    await page
      .getByRole("navigation", { name: "Report state" })
      .getByRole("link", { name: /^Dismissed/ })
      .click();
    await expect(page).toHaveURL(/state=dismissed/);
    const row = page.getByTestId(`report-${id}`);
    await row.getByRole("button", { name: /^Reopen the reports/ }).click();
    await expect(page.getByRole("status")).toContainText("back in Open");
    await expect.poll(() => states(id)).toEqual(["open"]);
  });

  test("ban asks first, hides the video, links to the channel; reopen leaves it hidden", async ({
    page,
  }) => {
    const v = videos[0];
    await signIn(page);
    await page.goto("/admin/reports");
    const row = page.getByTestId(`report-${v.video_id}`);
    await row.getByRole("button", { name: /from the library$/ }).click();
    const confirm = row.getByRole("group", { name: "Confirm ban" });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    expect(await states(v.video_id)).toEqual(["open", "open", "open"]);

    await row.getByRole("button", { name: /from the library$/ }).click();
    banned.add(v.video_id);
    await confirm.getByRole("button", { name: "Ban it" }).click();
    const status = page.getByRole("status");
    await expect(status).toContainText(
      "Hidden from search and lists. Songs already in a queue will still play.",
    );
    if (v.channel_id)
      await expect(status.getByRole("link", { name: /videos in the Library/ })).toHaveAttribute(
        "href",
        `/admin?channel=${v.channel_id}`,
      );
    await expect(page.getByTestId(`report-${v.video_id}`)).toHaveCount(0);
    await expect.poll(() => isHidden(v.video_id)).toBe(true);
    expect(await states(v.video_id)).toEqual(["actioned", "actioned", "actioned"]);

    await page.goto("/admin/reports?state=banned");
    const bannedRow = page.getByTestId(`report-${v.video_id}`);
    await expect(bannedRow).toContainText("Hidden");
    await bannedRow.getByRole("button", { name: /^Reopen the reports/ }).click();
    await expect(page.getByRole("status")).toContainText("Reopening doesn't unhide it");
    await expect.poll(() => states(v.video_id)).toEqual(["open", "open", "open"]);
    expect(await isHidden(v.video_id)).toBe(true);
  });

  test("bulk: select both, dismiss them together", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/reports");
    for (const v of videos)
      await page.getByTestId(`report-${v.video_id}`).getByRole("checkbox").check();
    const bar = page.getByRole("region", { name: "Selected videos" });
    await expect(bar).toContainText("2 selected");
    await bar.getByRole("button", { name: "Dismiss" }).click();
    await expect(page.getByRole("status")).toContainText("Dismissed the reports on 2 videos");
    for (const v of videos) await expect.poll(() => states(v.video_id)).not.toContain("open");
  });
});
