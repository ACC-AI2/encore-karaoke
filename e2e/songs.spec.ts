import { expect, test } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * Search waits for enough letters, and versions of one song fold into one row.
 * Extra catalogue songs are injected through the mock's catalogue-extras key,
 * shaped like real uploads: one parsed, one not, one from a trusted channel.
 */
test.use({ baseURL: LOCALHOST });

const song = (
  videoId: string,
  s: string,
  artist: string | null,
  channel: string,
  starred: boolean,
) => ({
  videoId,
  song: s,
  artist,
  versionTags: [],
  rawTitle: s,
  channelId: null,
  channelTitle: channel,
  durationSeconds: 295,
  language: "en",
  thumbnailUrl: null,
  source: "sync",
  starredChannel: starred,
});
const EXTRAS = [
  song("helloAAAAAA", "Adele - Hello", null, "Some Karaoke", false),
  song("helloBBBBBB", "Hello", "Adele", "Trusted Karaoke", true),
  song("helloCCCCCC", "HELLO - ADELE", null, "Other Karaoke", false),
];

test("search needs three letters, and versions fold into one row", async ({ context }) => {
  await context.addInitScript(
    (data) => localStorage.setItem("encore:mock:catalogue-extras", data),
    JSON.stringify(EXTRAS),
  );
  const tv = await context.newPage();
  await tv.goto("/tv?player=fake");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];

  const phone = await context.newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(`/join/${code}`);
  await phone.getByLabel("Your name").fill("Nok");
  await phone.getByRole("button", { name: "Join the party" }).click();
  const search = phone.getByRole("searchbox", { name: "Find a song" });

  await search.fill("he");
  await expect(phone.getByTestId("keep-typing")).toBeVisible();
  await expect(phone.getByTestId("song-row")).toHaveCount(0);

  await search.fill("hello adele");
  const row = phone.getByTestId("song-row").first();
  await expect(row).toHaveAttribute("data-versions", "3");
  // The trusted channel's upload leads, song first and artist below.
  await expect(row).toHaveAttribute("data-video-id", "helloBBBBBB");
  await expect(row).toContainText("Trusted Karaoke");
  const more = row.getByRole("button", { name: "2 more versions" });
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await expect(row.getByTestId("song-version")).toHaveCount(2);
  await row.getByRole("button", { name: "Add HELLO - ADELE, Other Karaoke version" }).click();
  await expect(phone.getByTestId("flash")).toContainText("Added HELLO - ADELE");
});

test("with no YouTube key on the server, the phone stops offering YouTube search and says why", async ({
  context,
}) => {
  const tv = await context.newPage();
  await tv.goto("/tv?player=fake");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];

  const phone = await context.newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(`/join/${code}`);
  await phone.getByLabel("Your name").fill("Nok");
  await phone.getByRole("button", { name: "Join the party" }).click();
  // "!nokey" makes the mock answer as a server without YOUTUBE_API_KEY does.
  await phone.getByRole("searchbox", { name: "Find a song" }).fill("zzqq !nokey");
  await phone.getByRole("button", { name: "Search YouTube" }).click();
  await expect(phone.getByText("YouTube search isn't set up on this Encore.")).toBeVisible();
  await expect(phone.getByRole("button", { name: "Search YouTube" })).toHaveCount(0);
  // Not the error for a passing failure.
  await expect(phone.getByText("isn't available right now")).toHaveCount(0);
  await expect(phone.getByText("Paste a YouTube link")).toBeVisible();
  await phone.screenshot({ path: "test-results/youtube-search-not-set-up.png" });
});
