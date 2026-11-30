/**
 * Re-parse on a library song reads the file's name the way the scanner does
 * (parseFileName over the library path, ENCORE_LIBRARY_ORDER, known artists),
 * never the YouTube title parser. The database is a small chainable fake.
 */
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("server-only", () => ({}));

const { parseLibraryFile } = await import("./catalogue");

/** library_files rows by video id, and the artists already in the catalogue. */
function fakeDb(files: { path: string; status: string }[], artists: string[] = []) {
  const queries: string[] = [];
  const chain = (table: string) => {
    let rows: unknown[] = [];
    const q = {
      select: () => q,
      eq: () => {
        rows = files;
        return q;
      },
      in: (_col: string, names: string[]) => {
        rows = artists.filter((a) => names.includes(a)).map((artist) => ({ artist }));
        return q;
      },
      limit: () => q,
      abortSignal: () => q,
      then: (resolve: (v: { data: unknown[]; error: null }) => void) => {
        queries.push(table);
        resolve({ data: rows, error: null });
      },
    };
    return q;
  };
  // library_known_artists(p_names): the names that are artists in the catalogue.
  const rpc = (fn: string, args: { p_names: string[] }) => {
    const rows = artists.filter((a) => args.p_names.includes(a)).map((artist) => ({ artist }));
    const q = {
      abortSignal: () => q,
      then: (resolve: (v: { data: unknown[]; error: null }) => void) => {
        queries.push(fn);
        resolve({ data: rows, error: null });
      },
    };
    return q;
  };
  return { db: { from: chain, rpc } as unknown as SupabaseClient, queries };
}

const cur = (rawTitle: string) => ({ videoId: "file:abcdefghijklmnop", rawTitle });

describe("re-parse of a library song", () => {
  it("drops the disc id instead of reading it as the artist", async () => {
    const { db } = fakeDb([{ path: "Discs/SC8245-03 - Adele - Hello.cdg", status: "ok" }]);
    const p = await parseLibraryFile(db, cur("SC8245-03 - Adele - Hello"), {
      ENCORE_LIBRARY_ORDER: "artist-first",
    });
    expect(p).toMatchObject({ artist: "Adele", song: "Hello" });
  });

  it("uses the folder as the artist for a one-part name", async () => {
    const { db } = fakeDb([{ path: "Adele/03 - Hello.cdg", status: "missing" }]);
    const p = await parseLibraryFile(db, cur("03 - Hello"), {
      ENCORE_LIBRARY_ORDER: "artist-first",
    });
    expect(p.artist).toBe("Adele");
  });

  it("auto order asks the catalogue which side is a known artist", async () => {
    const { db, queries } = fakeDb([{ path: "Hello - Adele.cdg", status: "ok" }], ["Adele"]);
    const p = await parseLibraryFile(db, cur("Hello - Adele"), {});
    expect(queries).toContain("library_known_artists");
    expect(p).toMatchObject({ artist: "Adele", song: "Hello" });
  });

  it("prefers the file that is ok, and falls back to the raw title without one", async () => {
    const { db } = fakeDb([
      { path: "Old/Someone - Wrong.cdg", status: "missing" },
      { path: "Queen - Bohemian Rhapsody.cdg", status: "ok" },
    ]);
    const p = await parseLibraryFile(db, cur("x"), { ENCORE_LIBRARY_ORDER: "artist-first" });
    expect(p).toMatchObject({ artist: "Queen", song: "Bohemian Rhapsody" });
    const none = fakeDb([]);
    const q = await parseLibraryFile(none.db, cur("[PHM0603-09] Abba - Waterloo"), {
      ENCORE_LIBRARY_ORDER: "artist-first",
    });
    expect(q).toMatchObject({ artist: "Abba", song: "Waterloo" });
  });
});
