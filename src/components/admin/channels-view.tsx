"use client";
/**
 * Channels: which ones are worth having (playable and usable counts), star/unstar,
 * add one (queues a sync for the worker), sample before adding, stop syncing.
 */
import Link from "next/link";
import { useState } from "react";
import {
  addChannelToLibrary,
  sampleChannelUploads,
  setChannelStarred,
  startChannelSync,
  stopChannelSync,
} from "@/lib/admin/actions/channels";
import { LANGUAGES, type ChannelSample, type ChannelStat } from "@/lib/admin/types";
import { libraryHref } from "@/lib/admin/query";
import { LIBRARY_CHANNEL_ID } from "@/lib/room/ids";
import type { Language } from "@/lib/room/types";
import { ago, formatDateTime, LANGUAGE_LABEL, n, percent } from "./format";
import { useAdminAction } from "./use-admin-action";

function SyncCell({ c, now }: { c: ChannelStat; now: number }) {
  if (!c.syncStatus) return <span className="ad-faint">Not synced</span>;
  const label =
    c.syncStatus === "synced"
      ? "Synced"
      : c.syncStatus === "syncing"
        ? "Syncing"
        : c.syncStatus === "pending"
          ? c.syncResuming
            ? "Part way; resumes on the worker's next pass"
            : "Waiting for the worker"
          : "Failed";
  return (
    <div>
      <span
        className={`ad-mark ${c.syncStatus === "error" ? "ad-mark-bad" : c.syncStatus === "synced" ? "ad-mark-ok" : "ad-mark-lock"}`}
      >
        {label}
      </span>
      {c.videosSeen !== null && c.syncStatus !== "synced" && (
        <span className="ad-muted"> {n(c.videosSeen)} read so far</span>
      )}
      <div className="ad-muted" title={formatDateTime(c.lastSync)}>
        {c.lastSync ? `last ${ago(c.lastSync, now)}` : "never synced"}
      </div>
      {c.lastError && (
        <div style={{ color: "var(--ad-bad)", maxWidth: 280 }} title={c.lastError}>
          {c.lastError.length > 90 ? `${c.lastError.slice(0, 90)}…` : c.lastError}
        </div>
      )}
    </div>
  );
}

function Share({ part, whole, neutral }: { part: number; whole: number; neutral?: boolean }) {
  return (
    <div style={{ display: "grid", gap: 3, minWidth: 110 }}>
      <span>
        <b>{n(part)}</b> <span className="ad-muted">{percent(part, whole)}</span>
      </span>
      <div
        className={`ad-bar${neutral || whole === 0 ? " ad-bar-neutral" : ""}`}
        aria-hidden="true"
      >
        <i style={{ width: whole ? `${(part / whole) * 100}%` : 0 }} />
      </div>
    </div>
  );
}

export function ChannelsView({
  channels,
  sampleUnits,
  now,
}: {
  channels: ChannelStat[];
  sampleUnits: number;
  /** Server time of this render, for "3 min ago". */
  now: number;
}) {
  const [input, setInput] = useState("");
  const [language, setLanguage] = useState<string>("en");
  const [starred, setStarred] = useState(true);
  const [sync, setSync] = useState(true);
  const [sample, setSample] = useState<ChannelSample | null>(null);
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const { run, busy, flash, setFlash } = useAdminAction();

  const totals = channels.reduce(
    (t, c) => ({
      videos: t.videos + c.videos,
      playable: t.playable + c.playable,
      usable: t.usable + c.usable,
    }),
    { videos: 0, playable: 0, usable: 0 },
  );

  return (
    <>
      <div className="ad-head">
        <h1 className="ad-h1">Channels</h1>
        <span className="ad-sub">
          {channels.length} channels, {n(totals.videos)} videos: {n(totals.playable)} playable,{" "}
          {n(totals.usable)} usable (playable, song length, not hidden). A channel is worth keeping
          when most of its videos are usable.
        </span>
      </div>

      <section className="ad-panel ad-section" aria-label="Add a channel">
        <form
          className="ad-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await run("Add channel", addChannelToLibrary, {
              input,
              language: (language || null) as Language | null,
              starred,
              sync,
            });
            if (r) {
              setFlash({
                kind: "ok",
                text: `${r.title ?? r.channelId} added${r.syncStatus ? ": the worker will sync it on its next pass" : " (not synced)"}.`,
              });
              setInput("");
              setSample(null);
            }
          }}
        >
          <b>Add a channel</b>
          <input
            className="ad-input"
            style={{ flex: "1 1 320px" }}
            aria-label="Channel link or handle"
            placeholder="https://www.youtube.com/@zoomkaraokeofficial or @handle"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            required
          />
          <select
            className="ad-select"
            aria-label="Language"
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
          >
            {LANGUAGES.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
            <option value="">Mixed or unknown</option>
          </select>
          <label className="ad-label">
            <input
              type="checkbox"
              className="ad-check"
              checked={starred}
              onChange={(e) => setStarred(e.target.checked)}
            />
            Star (ranked first in search)
          </label>
          <label className="ad-label">
            <input
              type="checkbox"
              className="ad-check"
              checked={sync}
              onChange={(e) => setSync(e.target.checked)}
            />
            Sync all its videos
          </label>
          <button
            type="button"
            className="ad-btn"
            disabled={input.trim().length < 2 || !!busy}
            onClick={async () => {
              setSample(null);
              const r = await run("Sample", sampleChannelUploads, { input });
              if (r) setSample(r);
            }}
          >
            {busy === "Sample" ? "Sampling…" : `Sample first (${sampleUnits} units)`}
          </button>
          <button
            type="submit"
            className="ad-btn ad-btn-primary"
            disabled={input.trim().length < 2 || !!busy}
          >
            {busy === "Add channel" ? "Adding…" : "Add channel (1 unit)"}
          </button>
        </form>
        <p className="ad-note" style={{ margin: 0, padding: "0 12px 10px" }}>
          Sampling reads the channel&apos;s newest 100 uploads and checks which YouTube lets Encore
          embed. Adding never syncs here: the worker does that in the background, about 2 units per
          50 videos.
        </p>
        {sample && (
          <div style={{ padding: "0 12px 12px" }} data-testid="sample-result">
            <div
              className="ad-okbox"
              style={{
                background: "var(--ad-sunk)",
                borderColor: "var(--ad-line)",
                color: "inherit",
              }}
            >
              <b>{sample.title ?? sample.channelId}</b>{" "}
              {sample.handle && <span className="ad-muted">{sample.handle}</span>}
              {sample.alreadyKnown && (
                <span className="ad-muted">
                  {" "}
                  (already known{sample.alreadySynced ? " and synced" : ""})
                </span>
              )}
              <div style={{ display: "flex", gap: 32, margin: "8px 0", flexWrap: "wrap" }}>
                <div className="ad-stat">
                  <b>{sample.sampled}</b>
                  <span>newest uploads read</span>
                </div>
                <div className="ad-stat">
                  <b>{sample.songLength}</b>
                  <span>song length (1 to 15 min)</span>
                </div>
                <div className="ad-stat">
                  <b
                    style={{
                      color:
                        sample.playableSongLength / Math.max(1, sample.songLength) >= 0.7
                          ? "var(--ad-ok)"
                          : "var(--ad-bad)",
                    }}
                  >
                    {sample.playableSongLength} (
                    {percent(sample.playableSongLength, sample.songLength)})
                  </b>
                  <span>of those Encore can play</span>
                </div>
                <div className="ad-stat">
                  <b>{sample.unitsSpent}</b>
                  <span>units spent</span>
                </div>
              </div>
              {sample.examplesPlayable.length > 0 && (
                <div className="ad-muted">
                  Playable, for example: {sample.examplesPlayable.join("; ")}
                </div>
              )}
              {sample.examplesBlocked.length > 0 && (
                <div className="ad-muted">
                  Embedding off, for example: {sample.examplesBlocked.join("; ")}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {flash && (
        <p
          className={flash.kind === "ok" ? "ad-okbox" : "ad-error"}
          role="alert"
          style={{ margin: "0 0 12px" }}
        >
          {flash.text}
        </p>
      )}

      <div className="ad-panel ad-tablewrap">
        <table className="ad-table" aria-label="Channels">
          <thead>
            <tr>
              <th>Channel</th>
              <th>Lang</th>
              <th>Sync</th>
              <th className="num">Videos</th>
              <th>Playable</th>
              <th>Usable</th>
              <th className="num">Hidden</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {channels.map((c) => (
              <tr key={c.channelId} className="ad-row" data-testid={`channel-${c.channelId}`}>
                <td>
                  <div className="ad-song">
                    {c.starred && <span title="Starred: ranked first in search">★ </span>}
                    {c.title ?? <span className="ad-faint">{c.channelId}</span>}
                  </div>
                  {c.channelId === LIBRARY_CHANNEL_ID ? (
                    <span className="ad-muted" data-testid="library-channel">
                      Built in: the household&apos;s karaoke files
                    </span>
                  ) : (
                    <a
                      href={`https://www.youtube.com/${c.handle ?? `channel/${c.channelId}`}`}
                      target="_blank"
                      rel="noreferrer"
                      className="ad-muted"
                    >
                      {c.handle ?? c.channelId}
                    </a>
                  )}
                </td>
                <td>
                  {c.language ? LANGUAGE_LABEL[c.language] : <span className="ad-faint">–</span>}
                </td>
                <td>
                  {c.channelId === LIBRARY_CHANNEL_ID ? (
                    <span className="ad-muted" title="The library scanner finds these, not YouTube">
                      From the files
                    </span>
                  ) : (
                    <SyncCell c={c} now={now} />
                  )}
                </td>
                <td className="num">{n(c.videos)}</td>
                <td>
                  <Share part={c.playable} whole={c.videos} />
                </td>
                <td>
                  <Share part={c.usable} whole={c.videos} neutral />
                </td>
                <td className="num">{n(c.hidden)}</td>
                <td>
                  <div className="ad-actions">
                    <Link
                      className="ad-btn ad-btn-sm ad-btn-ghost"
                      href={libraryHref({
                        query: "",
                        channelId: c.channelId,
                        language: "any",
                        state: "all",
                        page: 1,
                      })}
                    >
                      Songs
                    </Link>
                    <button
                      className="ad-btn ad-btn-sm"
                      disabled={!!busy}
                      onClick={() =>
                        run("Star", setChannelStarred, {
                          channelId: c.channelId,
                          starred: !c.starred,
                        })
                      }
                    >
                      {c.starred ? "Unstar" : "Star"}
                    </button>
                    {c.channelId === LIBRARY_CHANNEL_ID ? null : c.syncStatus === null ? (
                      <button
                        className="ad-btn ad-btn-sm"
                        disabled={!!busy}
                        onClick={() => run("Sync", startChannelSync, { channelId: c.channelId })}
                      >
                        Sync it
                      </button>
                    ) : c.syncStatus === "error" ? (
                      <button
                        className="ad-btn ad-btn-sm"
                        disabled={!!busy}
                        onClick={() => run("Sync", startChannelSync, { channelId: c.channelId })}
                      >
                        Retry sync
                      </button>
                    ) : confirmStop === c.channelId ? (
                      <>
                        <button
                          className="ad-btn ad-btn-sm ad-btn-danger"
                          disabled={!!busy}
                          onClick={async () => {
                            await run("Stop syncing", stopChannelSync, { channelId: c.channelId });
                            setConfirmStop(null);
                          }}
                        >
                          Stop syncing
                        </button>
                        <button
                          className="ad-btn ad-btn-sm ad-btn-ghost"
                          onClick={() => setConfirmStop(null)}
                        >
                          Keep
                        </button>
                      </>
                    ) : (
                      <button
                        className="ad-btn ad-btn-sm ad-btn-ghost"
                        title="Its videos stay in the library; the worker stops looking for new ones"
                        onClick={() => setConfirmStop(c.channelId)}
                      >
                        Stop syncing…
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
