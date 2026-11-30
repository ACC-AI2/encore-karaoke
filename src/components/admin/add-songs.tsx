"use client";
/**
 * Add songs by hand: paste links, ids or a playlist link; check (free); look them up
 * on YouTube (costs units, shown first); fix the parsed artist and song; save.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import { checkSongImport, previewSongImport, saveSongImport } from "@/lib/admin/actions/add";
import type { ImportCheck, ImportPreview, ImportRowStatus } from "@/lib/admin/types";
import { formatDuration, n } from "./format";
import { useAdminAction } from "./use-admin-action";

const STATUS_TEXT: Record<Exclude<ImportRowStatus, "new">, string> = {
  exists: "Already in the library",
  exists_hidden: "Already in the library, hidden",
  not_embeddable: "Can't be played in Encore: the owner has switched off embedding",
  unavailable: "Not available: deleted, private or still processing",
  live: "A live stream or premiere, not a song yet",
};

interface Draft {
  include: boolean;
  artist: string;
  song: string;
}

export function AddSongs() {
  const [text, setText] = useState("");
  const [check, setCheck] = useState<ImportCheck | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [saved, setSaved] = useState<{
    added: string[];
    skipped: string[];
    titles: string[];
  } | null>(null);
  const { run, busy, flash, setFlash } = useAdminAction();

  // A free check of what was pasted, a moment after typing stops.
  useEffect(() => {
    if (!text.trim()) return;
    const t = setTimeout(async () => {
      const r = await run("Check", checkSongImport, { text });
      setCheck(r);
    }, 350);
    return () => clearTimeout(t);
  }, [text, run]);

  const maxUnits = check ? check.videoUnits + check.playlistUnitsMax : 0;
  const nothing = !check || (check.videoIds.length === 0 && check.playlistIds.length === 0);
  const overBudget = check ? check.unitsToday + maxUnits > check.unitsBudget : false;
  const allKnown = check ? check.playlistIds.length === 0 && check.videoUnits === 0 : false;

  async function lookUp() {
    setSaved(null);
    setFlash(null);
    const r = await run("Look up", previewSongImport, { text });
    if (!r) return;
    setPreview(r);
    setDrafts(
      Object.fromEntries(
        r.rows
          .filter((x) => x.status === "new")
          .map((x) => [x.videoId, { include: true, artist: x.artist ?? "", song: x.song ?? "" }]),
      ),
    );
  }

  async function save() {
    if (!preview) return;
    const items = Object.entries(drafts)
      .filter(([, d]) => d.include)
      .map(([videoId, d]) => ({ videoId, artist: d.artist.trim() || null, song: d.song }));
    const r = await run("Save", saveSongImport, { token: preview.token, items });
    if (!r) return;
    setSaved({
      ...r,
      titles: r.added.map((id) => drafts[id]?.song ?? id),
    });
    setPreview(null);
    setDrafts({});
    setText("");
    setCheck(null);
  }

  const chosen = Object.values(drafts).filter((d) => d.include).length;

  return (
    <>
      <div className="ad-head">
        <h1 className="ad-h1">Add songs</h1>
        <span className="ad-sub">
          From any YouTube channel, one video at a time or a whole playlist.
        </span>
      </div>

      <div className="ad-grid2" style={{ alignItems: "start" }}>
        <section className="ad-panel" style={{ padding: 12, display: "grid", gap: 8 }}>
          <label htmlFor="links" className="ad-label">
            YouTube links or video ids, one per line, or a playlist link
          </label>
          <textarea
            id="links"
            className="ad-textarea"
            rows={8}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (!e.target.value.trim()) setCheck(null);
            }}
            placeholder={
              "https://www.youtube.com/watch?v=…\nhttps://youtu.be/…\nhttps://www.youtube.com/playlist?list=PL…"
            }
          />
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button
              className="ad-btn ad-btn-primary"
              disabled={nothing || overBudget || !!busy}
              onClick={lookUp}
            >
              {busy === "Look up"
                ? "Looking up…"
                : nothing
                  ? "Look up on YouTube"
                  : allKnown
                    ? "Show them (free)"
                    : `Look up on YouTube (${check && check.playlistIds.length ? "up to " : ""}${maxUnits} unit${maxUnits === 1 ? "" : "s"})`}
            </button>
            {busy === "Check" && <span className="ad-muted">Checking…</span>}
          </div>
        </section>

        <section className="ad-panel" aria-live="polite" style={{ padding: 12 }}>
          {!check ? (
            <p className="ad-note" style={{ margin: 0 }}>
              Paste links to see what they are and what looking them up will cost. Checking is free.
              Looking up uses YouTube units: 1 for every 50 videos; a playlist costs 1 for every 50
              items listed plus their lookups, at most 20 units (500 items).
            </p>
          ) : (
            <dl className="ad-dl" style={{ padding: 0 }}>
              <dt>Videos</dt>
              <dd>
                {n(check.videoIds.length)}
                {check.alreadyInLibrary > 0 &&
                  `, ${n(check.alreadyInLibrary)} already in the library (no cost)`}
              </dd>
              <dt>Playlists</dt>
              <dd>
                {check.playlistIds.length
                  ? `${check.playlistIds.length}, read up to ${n(check.maxPlaylistItems)} items each`
                  : "none"}
              </dd>
              {check.invalid.length > 0 && (
                <>
                  <dt>Not understood</dt>
                  <dd className="ad-bad" style={{ color: "var(--ad-bad)" }}>
                    {check.invalid.slice(0, 5).join(", ")}
                    {check.invalid.length > 5 && ` and ${check.invalid.length - 5} more`}
                  </dd>
                </>
              )}
              <dt>Cost</dt>
              <dd>
                {check.videoUnits} unit{check.videoUnits === 1 ? "" : "s"} for the videos
                {check.playlistIds.length > 0 &&
                  `, up to ${check.playlistUnitsMax} for the playlists`}
              </dd>
              <dt>Today</dt>
              <dd>
                {n(check.unitsToday)} of {n(check.unitsBudget)} units used
                {overBudget && (
                  <span style={{ color: "var(--ad-bad)" }}>
                    : this would pass the daily budget, so it&apos;s refused
                  </span>
                )}
              </dd>
            </dl>
          )}
        </section>
      </div>

      {flash && (
        <p
          className={flash.kind === "ok" ? "ad-okbox" : "ad-error"}
          role="alert"
          style={{ marginTop: 12 }}
        >
          {flash.text}
        </p>
      )}

      {saved && (
        <div className="ad-okbox" role="status" style={{ marginTop: 12 }}>
          Added {saved.added.length} song{saved.added.length === 1 ? "" : "s"}
          {saved.titles.length > 0 &&
            `: ${saved.titles.slice(0, 8).join(", ")}${saved.titles.length > 8 ? "…" : ""}`}
          .{saved.skipped.length > 0 && ` ${saved.skipped.length} skipped (already there).`}{" "}
          <Link href="/admin">Back to the library</Link>
        </div>
      )}

      {preview && (
        <section className="ad-section" style={{ marginTop: 16 }}>
          <div className="ad-toolbar">
            <h2 className="ad-h1" style={{ fontSize: 15 }}>
              Preview
            </h2>
            <span className="ad-muted">
              {preview.rows.length} found, {preview.unitsSpent} unit
              {preview.unitsSpent === 1 ? "" : "s"} spent.
              {preview.playlistTruncated &&
                " The playlist is longer than 500 items; only the first 500 were read."}{" "}
              Check the artist and song; your changes are kept when you save.
            </span>
            <button
              className="ad-btn ad-btn-primary"
              style={{ marginLeft: "auto" }}
              disabled={chosen === 0 || !!busy}
              onClick={save}
            >
              {busy === "Save" ? "Saving…" : `Add ${chosen} song${chosen === 1 ? "" : "s"}`}
            </button>
          </div>
          <div className="ad-panel ad-tablewrap">
            <table className="ad-table" aria-label="Songs to add">
              <thead>
                <tr>
                  <th style={{ width: 28 }} aria-label="Add" />
                  <th style={{ width: 72 }} aria-label="Thumbnail" />
                  <th>Song</th>
                  <th>Artist</th>
                  <th>YouTube title</th>
                  <th>Channel</th>
                  <th className="num">Length</th>
                  <th>Can Encore play it?</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r) => {
                  const d = drafts[r.videoId];
                  return (
                    <tr key={r.videoId} className="ad-row" data-testid={`import-${r.videoId}`}>
                      <td>
                        {d && (
                          <input
                            type="checkbox"
                            className="ad-check"
                            aria-label={`Add ${d.song}`}
                            checked={d.include}
                            onChange={(e) =>
                              setDrafts({
                                ...drafts,
                                [r.videoId]: { ...d, include: e.target.checked },
                              })
                            }
                          />
                        )}
                      </td>
                      <td>
                        {r.thumbnailUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element -- YouTube thumbnails
                          <img className="ad-thumb" src={r.thumbnailUrl} alt="" loading="lazy" />
                        ) : (
                          <span className="ad-thumb" />
                        )}
                      </td>
                      <td>
                        {d ? (
                          <input
                            className="ad-input"
                            aria-label="Song"
                            value={d.song}
                            onChange={(e) =>
                              setDrafts({ ...drafts, [r.videoId]: { ...d, song: e.target.value } })
                            }
                            style={{ width: "100%" }}
                          />
                        ) : (
                          <span className="ad-song">
                            {r.song ?? <span className="ad-faint">{r.videoId}</span>}
                          </span>
                        )}
                      </td>
                      <td>
                        {d ? (
                          <input
                            className="ad-input"
                            aria-label="Artist"
                            value={d.artist}
                            placeholder="none"
                            onChange={(e) =>
                              setDrafts({
                                ...drafts,
                                [r.videoId]: { ...d, artist: e.target.value },
                              })
                            }
                            style={{ width: "100%" }}
                          />
                        ) : (
                          <span className="ad-artist">{r.artist}</span>
                        )}
                      </td>
                      <td>
                        <span className="ad-raw">{r.rawTitle ?? "–"}</span>
                      </td>
                      <td className="ad-nowrap">{r.channelTitle ?? "–"}</td>
                      <td className="num">{formatDuration(r.durationSeconds)}</td>
                      <td>
                        {r.status === "new" ? (
                          <span className="ad-mark ad-mark-ok">Yes, new</span>
                        ) : (
                          <span
                            className={`ad-mark ${r.status.startsWith("exists") ? "ad-mark-neutral" : "ad-mark-bad"}`}
                            style={{ whiteSpace: "normal" }}
                          >
                            {STATUS_TEXT[r.status]}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
