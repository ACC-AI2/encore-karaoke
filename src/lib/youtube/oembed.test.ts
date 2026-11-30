// @vitest-environment node
import { describe, expect, it } from "vitest";
import { extractVideoId, fetchOEmbed, OEmbedError } from "./oembed";

const ID = "dQw4w9WgXcQ";

describe("extractVideoId", () => {
  it.each([
    [ID, ID],
    [`  ${ID}  `, ID],
    [`https://www.youtube.com/watch?v=${ID}`, ID],
    [`https://youtube.com/watch?v=${ID}&t=42s&list=PL123&index=3`, ID],
    [`https://www.youtube.com/watch?feature=share&v=${ID}`, ID],
    [`https://m.youtube.com/watch?v=${ID}`, ID],
    [`http://www.youtube.com/watch?v=${ID}`, ID],
    [`www.youtube.com/watch?v=${ID}`, ID],
    [`youtube.com/watch?v=${ID}`, ID],
    [`https://youtu.be/${ID}`, ID],
    [`https://youtu.be/${ID}?si=AbCdEfGh123&t=10`, ID],
    [`youtu.be/${ID}`, ID],
    [`https://www.youtube.com/shorts/${ID}`, ID],
    [`https://youtube.com/shorts/${ID}?feature=share`, ID],
    [`https://www.youtube.com/embed/${ID}?autoplay=1`, ID],
    [`https://www.youtube-nocookie.com/embed/${ID}`, ID],
    [`https://www.youtube.com/live/${ID}?si=x`, ID],
    [`https://www.youtube.com/v/${ID}`, ID],
    [`https://music.youtube.com/watch?v=${ID}&list=RDAMVM${ID}`, ID],
    [`https://www.youtube.com/attribution_link?a=x&u=%2Fwatch%3Fv%3D${ID}%26feature%3Dshare`, ID],
    [`https://www.youtube.com/watch?v=-_jNgfwKBDA`, "-_jNgfwKBDA"],
    [`https://WWW.YOUTUBE.COM/watch?v=${ID}`, ID],
    [`https://www.youtube.com/?v=${ID}`, ID],
  ])("%s", (input, expected) => {
    expect(extractVideoId(input)).toBe(expected);
  });

  it.each([
    "",
    "hello adele",
    "dQw4w9WgXc", // 10 chars
    "dQw4w9WgXcQQ", // 12 chars, bare
    `https://www.youtube.com/watch?v=${ID}Q`, // 12 chars
    `https://evil.example.com/watch?v=${ID}`,
    `https://youtube.com.evil.example/watch?v=${ID}`,
    "https://www.youtube.com/@singkingkaraoke",
    "https://www.youtube.com/playlist?list=PL123",
    "javascript:alert(1)",
    `ftp://youtube.com/watch?v=${ID}`,
  ])("rejects %j", (input) => {
    expect(extractVideoId(input)).toBeNull();
  });
});

describe("fetchOEmbed", () => {
  const respond = (status: number, body: unknown) => async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  it("returns title, author and thumbnail (recorded 200 shape)", async () => {
    const urls: string[] = [];
    const v = await fetchOEmbed(ID, {
      fetch: async (u) => {
        urls.push(u);
        return new Response(
          JSON.stringify({
            title: "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)",
            author_name: "Rick Astley",
            author_url: "https://www.youtube.com/@RickAstleyYT",
            type: "video",
            thumbnail_url: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
          }),
          { status: 200 },
        );
      },
    });
    expect(v).toEqual({
      videoId: ID,
      title: "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)",
      authorName: "Rick Astley",
      authorUrl: "https://www.youtube.com/@RickAstleyYT",
      thumbnailUrl: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
    });
    expect(new URL(urls[0]).searchParams.get("url")).toBe(`https://www.youtube.com/watch?v=${ID}`);
  });

  it("401 Unauthorized means embedding is disabled", async () => {
    await expect(fetchOEmbed(ID, { fetch: respond(401, "Unauthorized") })).rejects.toMatchObject({
      kind: "not_embeddable",
    });
  });

  it("404 Not Found means missing or private", async () => {
    await expect(fetchOEmbed(ID, { fetch: respond(404, "Not Found") })).rejects.toMatchObject({
      kind: "not_found",
    });
  });

  it("retries a 5xx once, then reports transient", async () => {
    let n = 0;
    const err = await fetchOEmbed(ID, {
      fetch: async () => (n++, new Response("x", { status: 503 })),
      sleep: async () => {},
    }).catch((e) => e);
    expect(err).toBeInstanceOf(OEmbedError);
    expect(err.kind).toBe("transient");
    expect(n).toBe(2);
  });

  it("refuses a non-id without calling out", async () => {
    let called = false;
    await expect(
      fetchOEmbed("not an id", { fetch: async () => ((called = true), new Response()) }),
    ).rejects.toMatchObject({ kind: "not_found" });
    expect(called).toBe(false);
  });
});
