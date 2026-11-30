import type { SupabaseClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import { signInAdmin } from "./admin-auth";
import { adminDb, NO_ADMIN, NO_DATABASE } from "./e2e-env";

/**
 * Song lists in the admin area, against the real Supabase project (as admin.spec.ts).
 *
 * The lists RPCs come with migration 20261128130000_song_lists_and_host_tools.sql.
 * Until it is applied, only the "not updated yet" test runs and the rest skip; once
 * it is, the reverse. Data rules: every list made here is titled "e2e list …" and is
 * deleted in afterAll (and in beforeAll, should an interrupted run have left one), and
 * the order of the owner's own lists is put back as it was. No catalogue row changes.
 */

const db: SupabaseClient | null = adminDb();

const PREFIX = "e2e list ";
const TITLE = `${PREFIX}${Date.now().toString(36)}`;

test.describe.configure({ mode: "serial" });
test.skip(!!(NO_DATABASE ?? NO_ADMIN), NO_DATABASE ?? NO_ADMIN ?? "");

let ownOrder: string[] = [];
let listId: string | null = null;

interface ListRow {
  id: string;
  title: string;
  position: number;
}
interface Detail {
  list: { title: string; description: string | null; theme_id: string | null; published: boolean };
  items: { video_id: string }[];
}

async function allLists(): Promise<ListRow[]> {
  const { data, error } = await db!.rpc("admin_list_song_lists");
  if (error) throw new Error(error.message);
  return data as ListRow[];
}
async function detail(id: string): Promise<Detail> {
  const { data, error } = await db!.rpc("admin_get_song_list", { p_id: id });
  if (error) throw new Error(error.message);
  return data as Detail;
}
async function deleteTestLists() {
  for (const l of await allLists())
    if (l.title.startsWith(PREFIX)) await db!.rpc("admin_delete_song_list", { p_id: l.id });
}

/** A wait on a round trip to the real database (the suite's 5 s default is too tight under load). */
const DB_WAIT = 15_000;

const signIn = (page: Page) => signInAdmin(page);

test.beforeAll(async () => {
  // Migration 11 is applied everywhere: a missing function is a failure here.
  const { error } = await db!.rpc("admin_list_song_lists");
  if (error) throw new Error(`admin_list_song_lists: ${error.message}`);
  await deleteTestLists();
  ownOrder = (await allLists()).map((l) => l.id);
});

test.afterAll(async () => {
  await deleteTestLists();
  if (ownOrder.length) await db!.rpc("admin_reorder_song_lists", { p_ids: ownOrder });
});

test("signed out, the list pages send you to sign in", async ({ page }) => {
  for (const path of ["/admin/lists", "/admin/lists/6f1c1e9e-2f0b-4c56-9a3e-2b1f0f7c0a11"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/admin\/login$/);
  }
});

test.describe("song lists", () => {
  test("make a list, then edit its details", async ({ page }) => {
    await signIn(page);
    await page.goto("/admin/lists");
    await page.getByRole("button", { name: "New list" }).first().click();
    await page.getByRole("form", { name: "New list" }).getByLabel("Title").fill(TITLE);
    await page.getByRole("button", { name: "Create" }).click();
    await page.waitForURL(/\/admin\/lists\/[0-9a-f-]{36}$/);
    listId = page.url().split("/").pop()!;
    // The editor renders from the real database: slower than 5 s under the full suite.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLE, { timeout: DB_WAIT });

    const form = page.getByRole("form", { name: "List details" });
    await form.getByLabel("Description (guests see it)").fill("Made by the e2e test");
    await form.getByLabel("Theme").selectOption("christmas");
    await form.getByLabel(/Published/).check();
    await form.getByRole("button", { name: "Save details" }).click();
    await expect(form.getByText("Saved.")).toBeVisible({ timeout: DB_WAIT });

    const d = await detail(listId);
    expect(d.list).toMatchObject({
      title: TITLE,
      description: "Made by the e2e test",
      theme_id: "christmas",
      published: true,
    });
  });

  test("add songs from the search, reorder them, remove one", async ({ page }) => {
    test.skip(!listId, "needs the list from the previous test");
    await signIn(page);
    await page.goto(`/admin/lists/${listId}`);
    const search = page.getByRole("searchbox", { name: "Search the library to add songs" });
    await search.fill("christmas");
    const results = page.locator("[data-testid^=result-]");
    // The panel first lists the newest songs; wait for this search's answer.
    await expect(results.first()).toContainText(/christmas/i);
    await expect(page.locator("#add-songs")).toHaveAttribute("aria-busy", "false");
    await expect(results.nth(2)).toBeVisible();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = results.nth(i);
      ids.push((await r.getAttribute("data-testid"))!.replace("result-", ""));
      await r.getByRole("checkbox").check();
    }
    await page.getByRole("button", { name: "Add 3 songs" }).click();
    await expect(page.getByText("Added 3 songs to the end of the list.")).toBeVisible();
    for (const id of ids) {
      await expect(page.getByTestId(`item-${id}`)).toBeVisible();
      await expect(page.getByTestId(`result-${id}`)).toContainText("In list");
      await expect(page.getByTestId(`result-${id}`).getByRole("checkbox")).toBeDisabled();
    }
    expect((await detail(listId!)).items.map((i) => i.video_id)).toEqual(ids);

    // The last one to the top with the button, then the (new) last one up by keyboard.
    await page
      .getByTestId(`item-${ids[2]}`)
      .getByRole("button", { name: /to the top$/ })
      .click();
    await page
      .getByTestId(`item-${ids[1]}`)
      .getByRole("button", { name: /^Reorder/ })
      .focus();
    await page.keyboard.press("ArrowUp");
    const want = [ids[2], ids[1], ids[0]];
    await expect(page.getByText("Order saved.")).toBeVisible();
    await expect
      .poll(async () => (await detail(listId!)).items.map((i) => i.video_id))
      .toEqual(want);

    await page
      .getByTestId(`item-${ids[1]}`)
      .getByRole("button", { name: /^Remove/ })
      .click();
    await expect(page.getByTestId(`item-${ids[1]}`)).toHaveCount(0);
    await expect
      .poll(async () => (await detail(listId!)).items.map((i) => i.video_id))
      .toEqual([ids[2], ids[0]]);

    // A reload shows what the database has.
    await page.reload();
    await expect(page.locator("[data-testid^=item-]")).toHaveCount(2);
  });

  test("add to a list from the library's selection bar", async ({ page }) => {
    test.skip(!listId, "needs the list from the first test");
    const before = (await detail(listId!)).items.map((i) => i.video_id);
    await signIn(page);
    await page.goto("/admin?q=wham+last+christmas&state=playable");
    const first = page.getByRole("table", { name: "Songs" }).locator("tbody tr").first();
    const videoId = (await first.getAttribute("data-testid"))!.replace("row-", "");
    await first.locator(".ad-check").click();
    await page.getByRole("button", { name: "Add to list…" }).click();
    await page.locator(".ad-ls-picker").getByLabel("List").selectOption(listId!);
    await page.locator(".ad-ls-picker").getByRole("button", { name: "Add 1 song" }).click();
    await expect(page.getByText(new RegExp(`to “${TITLE}”`))).toBeVisible();
    const after = (await detail(listId!)).items.map((i) => i.video_id);
    expect(after).toEqual(before.includes(videoId) ? before : [...before, videoId]);
  });

  test("the lists page shows counts, reorders, and deletes after confirming", async ({ page }) => {
    test.skip(!listId, "needs the list from the first test");
    await signIn(page);
    await page.goto("/admin/lists");
    const row = page.getByTestId(`list-${listId}`);
    const d = await detail(listId!);
    await expect(row).toContainText(`${d.items.length} song`);
    await expect(row).toContainText("Published");
    await expect(row).toContainText("Christmas");

    const ids = (await allLists()).map((l) => l.id);
    if (ids.length > 1 && ids.indexOf(listId!) > 0) {
      await row.getByRole("button", { name: `Move ${TITLE} up` }).click();
      await expect(page.getByText("Order saved.")).toBeVisible();
      const now = (await allLists()).map((l) => l.id);
      expect(now.indexOf(listId!)).toBe(ids.indexOf(listId!) - 1);
    }

    await row.getByRole("button", { name: `Delete ${TITLE}` }).click();
    await expect(row.getByRole("group", { name: "Confirm delete" })).toBeVisible();
    await row.getByRole("button", { name: "Keep it" }).click();
    expect((await allLists()).some((l) => l.id === listId)).toBe(true);
    await row.getByRole("button", { name: `Delete ${TITLE}` }).click();
    await row.getByRole("button", { name: "Delete list" }).click();
    await expect(page.getByTestId(`list-${listId}`)).toHaveCount(0);
    expect((await allLists()).some((l) => l.id === listId)).toBe(false);
  });
});
