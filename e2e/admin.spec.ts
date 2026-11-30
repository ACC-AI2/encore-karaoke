import type { SupabaseClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_PASSWORD,
  ADMIN_USER,
  DEVICE_COOKIE,
  SESSION_COOKIE,
  signInAdmin,
} from "./admin-auth";
import { adminDb, NO_ADMIN, NO_DATABASE } from "./e2e-env";

/**
 * The admin area against the real Supabase project (no mock: the admin area only
 * ever uses the service-role client). Signs in with E2E_ADMIN_USER / E2E_ADMIN_PASSWORD
 * (default admin / admin: see ./admin-auth.ts). Needs the Supabase URL and secret key in
 * .env.local.
 *
 * Data rules: the one catalogue row edited and hidden here is restored exactly in
 * afterAll (through admin_update_video, the only curator write path). The song added
 * by link is deleted again, with its channel row if this test created it. Adding by
 * link spends 1 YouTube unit (one videos.list call) per run.
 */

const db: SupabaseClient | null = adminDb();

/** An embeddable video that no karaoke channel we sync owns. */
const LINK_VIDEO = "dQw4w9WgXcQ";

test.describe.configure({ mode: "serial" });
test.skip(!!(NO_DATABASE ?? NO_ADMIN), NO_DATABASE ?? NO_ADMIN ?? "");

let edited: { videoId: string; before: Record<string, unknown> } | null = null;
let linkChannelCreated: string | null = null;

/** A wait on a round trip to the real database (the suite's 5 s default is too tight under load). */
const DB_WAIT = 15_000;

const signIn = (page: Page) => signInAdmin(page);

test.beforeAll(async () => {
  // A leftover from an interrupted run would make "add by link" see it as existing.
  const { data } = await db!
    .from("catalogue_videos")
    .select("source")
    .eq("video_id", LINK_VIDEO)
    .maybeSingle();
  if (data && data.source === "manual")
    await db!.from("catalogue_videos").delete().eq("video_id", LINK_VIDEO);
});

test.afterAll(async () => {
  if (edited) {
    const b = edited.before;
    const { error } = await db!.rpc("admin_update_video", {
      p_video_id: edited.videoId,
      p_changes: {
        artist: b.artist,
        song: b.song,
        version_tags: b.version_tags,
        language: b.language,
        note: b.note,
        hidden: b.hidden,
        locked: b.locked,
      },
    });
    if (error) throw new Error(`restoring ${edited.videoId} failed: ${error.message}`);
  }
  const { data } = await db!
    .from("catalogue_videos")
    .select("channel_id, source")
    .eq("video_id", LINK_VIDEO)
    .maybeSingle();
  if (data?.source === "manual") {
    await db!.from("catalogue_videos").delete().eq("video_id", LINK_VIDEO);
    if (linkChannelCreated)
      await db!.from("channels").delete().eq("channel_id", linkChannelCreated).eq("starred", false);
  }
});

test("signed out, every admin page sends you to sign in", async ({ page }) => {
  for (const path of [
    "/admin",
    "/admin/add",
    "/admin/channels",
    "/admin/status",
    "/admin/duplicates",
  ]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/admin\/login$/);
  }
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
});

test("through the public tunnel (CF-Connecting-IP) the admin area is not found", async ({
  page,
  context,
}) => {
  // ENCORE_ADMIN_PUBLIC is off by default: the admin answers on the home network only.
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": "203.0.113.7" });
  for (const path of ["/admin/login", "/admin", "/admin/status"]) {
    // The proxy answers these with a real 404 before any page renders.
    const response = await page.goto(path);
    expect(response?.status()).toBe(404);
    await expect(page.getByLabel("Password")).toHaveCount(0);
  }
  expect((await context.cookies()).find((c) => c.name === SESSION_COOKIE)).toBeUndefined();
});

test("a wrong password or username is refused, with the same words, and sets no session", async ({
  page,
  context,
}) => {
  // Sign in and out first: this browser is then a known device with its own attempt
  // counter, so these wrong tries don't fill the shared one other specs sign in through.
  await signInAdmin(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/admin\/login$/);
  const tries = [
    [ADMIN_USER, "definitely not it"],
    ["not-the-admin", ADMIN_PASSWORD],
  ];
  // The dev server has its own password: the default admin / admin never works there.
  if (ADMIN_PASSWORD !== "admin") tries.push(["admin", "admin"]);
  for (const [user, password] of tries) {
    await page.goto("/admin/login");
    await expect(page.getByLabel("Username")).toHaveAttribute("autocomplete", "username");
    await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute(
      "autocomplete",
      "current-password",
    );
    await page.getByLabel("Username").fill(user);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("#login-error")).toHaveText("That username or password is wrong.");
  }
  expect((await context.cookies()).find((c) => c.name === SESSION_COOKIE)).toBeUndefined();
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/admin\/login$/);
});

test("signing in sets a strict, httpOnly cookie scoped to /admin, and sign out clears it", async ({
  page,
  context,
}) => {
  await signIn(page);
  const c = (await context.cookies()).find((x) => x.name === SESSION_COOKIE);
  expect(c).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/admin" });
  // The "known device" mark: also strict and httpOnly, long-lived, kept after sign-out.
  const device = (await context.cookies()).find((x) => x.name === DEVICE_COOKIE);
  expect(device).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/admin" });
  expect(device!.expires * 1000 - Date.now()).toBeGreaterThan(100 * 86400_000);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/admin\/login$/);
  expect((await context.cookies()).find((x) => x.name === SESSION_COOKIE)).toBeUndefined();
  expect((await context.cookies()).find((x) => x.name === DEVICE_COOKIE)).toBeTruthy();
});

test("search the library", async ({ page }) => {
  await signIn(page);
  // Each step is a page render against the real database: slower than 5 s under the full suite.
  await expect(page.getByRole("table", { name: "Songs" }).locator("tbody tr").first()).toBeVisible({
    timeout: DB_WAIT,
  });
  const search = page.getByRole("searchbox", { name: "Search the library" });
  await search.fill("wham last christmas");
  await expect(page).toHaveURL(/q=wham\+last\+christmas/, { timeout: DB_WAIT });
  const rows = page.getByRole("table", { name: "Songs" }).locator("tbody tr");
  await expect(rows.first()).toContainText("Last Christmas", { timeout: DB_WAIT });
  // "Wham!" or "Wham": channels spell it differently, and the top result changes as channels are added.
  await expect(rows.first()).toContainText("Wham");
  await expect(page.locator(".ad-count")).toContainText(/\d+ songs?/);
});

test("edit a song and see it locked, then hide and unhide it", async ({ page }) => {
  await signIn(page);
  await page.goto("/admin?q=wham+last+christmas&state=playable");
  const first = page.getByRole("table", { name: "Songs" }).locator("tbody tr").first();
  await expect(first).toContainText("Last Christmas");
  const videoId = (await first.getAttribute("data-testid"))!.replace("row-", "");
  const { data: before } = await db!
    .from("catalogue_videos")
    .select("artist, song, version_tags, language, note, hidden, locked")
    .eq("video_id", videoId)
    .single();
  edited = { videoId, before: before! };
  expect(before!.locked).toBe(false);

  const row = page.getByTestId(`row-${videoId}`);
  await row.getByRole("button", { name: "Edit" }).click();
  const form = page.getByTestId(`edit-${videoId}`);
  await form.getByLabel("Artist").fill("Wham! (e2e edit)");
  await form.getByLabel(/Note/).fill("e2e test note");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".ad-okbox")).toContainText("Saved and locked");
  await expect(row).toContainText("Wham! (e2e edit)");
  await expect(row.locator(".ad-mark-lock")).toHaveText("Locked");

  const { data: after } = await db!
    .from("catalogue_videos")
    .select("artist, locked, note")
    .eq("video_id", videoId)
    .single();
  expect(after).toEqual({ artist: "Wham! (e2e edit)", locked: true, note: "e2e test note" });

  await row.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(row.locator(".ad-mark-hidden")).toHaveText("Hidden");
  expect(
    (await db!.from("catalogue_videos").select("hidden").eq("video_id", videoId).single()).data,
  ).toEqual({ hidden: true });
  await row.getByRole("button", { name: "Unhide" }).click();
  await expect(row.locator(".ad-mark-hidden")).toHaveCount(0);
  expect(
    (await db!.from("catalogue_videos").select("hidden").eq("video_id", videoId).single()).data,
  ).toEqual({ hidden: false });
});

test("add a song by link through the preview", async ({ page }) => {
  const { data: v } = await db!
    .from("catalogue_videos")
    .select("video_id")
    .eq("video_id", LINK_VIDEO)
    .maybeSingle();
  test.skip(Boolean(v), `${LINK_VIDEO} is already in the library`);
  await signIn(page);
  await page.goto("/admin/add");
  await page
    .getByLabel(/YouTube links or video ids/)
    .fill(`https://www.youtube.com/watch?v=${LINK_VIDEO}`);
  const lookUp = page.getByRole("button", { name: "Look up on YouTube (1 unit)" });
  await expect(lookUp).toBeEnabled();
  await lookUp.click();
  const row = page.getByTestId(`import-${LINK_VIDEO}`);
  await expect(row).toContainText("Yes, new");
  await expect(row.getByLabel("Song")).not.toHaveValue("");

  const channelId = (
    await db!.from("catalogue_videos").select("channel_id").eq("video_id", LINK_VIDEO).maybeSingle()
  ).data?.channel_id;
  expect(channelId).toBeUndefined(); // nothing saved by the preview

  await row.getByLabel("Song").fill("Never Gonna Give You Up");
  await row.getByLabel("Artist").fill("Rick Astley");
  await page.getByRole("button", { name: "Add 1 song" }).click();
  await expect(page.locator(".ad-okbox")).toContainText("Added 1 song: Never Gonna Give You Up");

  const { data: saved } = await db!
    .from("catalogue_videos")
    .select("source, artist, song, embeddable, channel_id")
    .eq("video_id", LINK_VIDEO)
    .single();
  expect(saved).toMatchObject({
    source: "manual",
    artist: "Rick Astley",
    song: "Never Gonna Give You Up",
    embeddable: true,
  });
  const { data: ch } = await db!
    .from("channels")
    .select("starred, created_at")
    .eq("channel_id", saved!.channel_id)
    .single();
  expect(ch!.starred).toBe(false);
  if (Date.now() - new Date(ch!.created_at).getTime() < 5 * 60_000)
    linkChannelCreated = saved!.channel_id;
  const { data: sync } = await db!
    .from("sync_state")
    .select("channel_id")
    .eq("channel_id", saved!.channel_id)
    .maybeSingle();
  expect(sync).toBeNull();

  // Pasting it again: flagged as already in the library, at no cost.
  await page.getByLabel(/YouTube links or video ids/).fill(LINK_VIDEO);
  await expect(page.getByRole("button", { name: "Show them (free)" })).toBeEnabled();
});

test("the channel table shows the real counts", async ({ page }) => {
  const { data: stats } = await db!.rpc("admin_channel_stats");
  const top = (
    stats as { channel_id: string; videos: number; playable: number; usable: number }[]
  ).find((s) => s.videos > 0)!;
  await signIn(page);
  await page.goto("/admin/channels");
  const row = page.getByTestId(`channel-${top.channel_id}`);
  await expect(row).toContainText(top.videos.toLocaleString("en"));
  await expect(row).toContainText(top.playable.toLocaleString("en"));
  await expect(row).toContainText(top.usable.toLocaleString("en"));
});

test("songs pasted by guests have their own filter", async ({ page }) => {
  await signIn(page);
  await page.goto("/admin?state=pasted");
  await expect(page.getByRole("combobox", { name: "State" })).toHaveValue("pasted");
  await expect(page.locator(".ad-count")).toContainText(/\d+ songs?/);
  await expect(page.locator(".ad-error")).toHaveCount(0);
});

test("status shows today's quota, the worker plainly, and the catalogue", async ({ page }) => {
  await signIn(page);
  await page.goto("/admin/status");
  await expect(page.getByRole("meter", { name: /Units/ })).toBeVisible();
  await expect(page.getByTestId("worker-state")).toHaveText(
    /Running under PM2|not running|Not running|status unknown/,
  );
  await expect(page.getByText("videos", { exact: true })).toBeVisible();
});
