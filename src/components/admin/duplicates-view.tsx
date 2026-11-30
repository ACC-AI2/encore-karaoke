"use client";
/**
 * Songs that appear more than once (same artist and song once case and punctuation
 * are ignored), playable and not hidden. Listen, keep one, hide the rest.
 */
import { useState } from "react";
import { keepOneVersion } from "@/lib/admin/actions/library";
import type { DuplicateGroup, DuplicateVideo } from "@/lib/admin/types";
import { isLibraryId } from "@/lib/room/ids";
import { formatDate, formatDuration, n } from "./format";
import { AdminThumb, FILE_SOURCE_LABEL } from "./media";
import { PreviewPanel } from "./preview-panel";
import { useAdminAction } from "./use-admin-action";

export function DuplicatesView({ groups: initial }: { groups: DuplicateGroup[] }) {
  const [groups, setGroups] = useState(initial);
  const [preview, setPreview] = useState<{ g: DuplicateGroup; v: DuplicateVideo } | null>(null);
  const { run, busy, flash, setFlash } = useAdminAction();

  async function keep(g: DuplicateGroup, v: DuplicateVideo) {
    const hide = g.videos.filter((x) => x.videoId !== v.videoId).map((x) => x.videoId);
    const r = await run("Keep version", keepOneVersion, { keep: v.videoId, hide });
    if (r) {
      setGroups((gs) => gs.filter((x) => x.key !== g.key));
      setPreview(null);
      setFlash({
        kind: "ok",
        text: `Kept the ${v.channelTitle ?? "chosen"} version of ${g.song}; hid ${r.hidden} other${r.hidden === 1 ? "" : "s"}.`,
      });
    }
  }

  return (
    <>
      <div className="ad-head">
        <h1 className="ad-h1">Duplicates</h1>
        <span className="ad-sub">
          {n(groups.length)} songs with more than one playable version, most copies first. Keeping
          one hides the others; unhide them from the library any time.
        </span>
      </div>
      {flash && (
        <p
          className={flash.kind === "ok" ? "ad-okbox" : "ad-error"}
          role={flash.kind === "ok" ? "status" : "alert"}
          style={{ margin: "0 0 8px" }}
        >
          {flash.text}
        </p>
      )}
      <div className="ad-split" data-preview={preview ? "true" : "false"}>
        <div>
          {groups.length === 0 && <p className="ad-panel ad-form ad-muted">No duplicates left.</p>}
          {groups.map((g) => (
            <section
              key={g.key}
              className="ad-panel ad-dup"
              aria-label={`${g.artist ?? ""} ${g.song}`}
            >
              <header>
                <span className="ad-song">{g.song}</span>
                <span className={g.artist ? "ad-artist" : "ad-noartist"}>
                  {g.artist ?? "no artist"}
                </span>
                <span className="ad-muted">{g.copies} versions</span>
              </header>
              <table className="ad-table" style={{ tableLayout: "fixed" }}>
                <colgroup>
                  <col style={{ width: 80 }} />
                  <col style={{ width: 190 }} />
                  <col />
                  <col style={{ width: 70 }} />
                  <col style={{ width: 110 }} />
                  <col style={{ width: 210 }} />
                </colgroup>
                <tbody>
                  {g.videos.map((v) => (
                    <tr
                      key={v.videoId}
                      className="ad-row"
                      data-previewing={preview?.v.videoId === v.videoId}
                    >
                      <td>
                        <AdminThumb videoId={v.videoId} thumbnailUrl={v.thumbnailUrl} />
                      </td>
                      <td className="ad-nowrap">
                        {isLibraryId(v.videoId)
                          ? FILE_SOURCE_LABEL
                          : v.channelTitle || <span className="ad-faint">unknown</span>}
                      </td>
                      <td>
                        <span className="ad-raw">{v.rawTitle}</span>
                        {v.versionTags && (
                          <div className="ad-tags">
                            {v.versionTags.split(", ").map((t) => (
                              <span key={t} className="ad-tag">
                                {t}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="num">{formatDuration(v.durationSeconds)}</td>
                      <td className="ad-nowrap ad-muted">{formatDate(v.publishedAt)}</td>
                      <td>
                        <div className="ad-actions">
                          <button
                            className="ad-btn ad-btn-sm"
                            onClick={() =>
                              setPreview((p) => (p?.v.videoId === v.videoId ? null : { g, v }))
                            }
                          >
                            {preview?.v.videoId === v.videoId ? "Stop" : "Preview"}
                          </button>
                          <button
                            className="ad-btn ad-btn-sm"
                            disabled={!!busy}
                            onClick={() => keep(g, v)}
                          >
                            Keep this one
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
        </div>
        {preview && (
          <PreviewPanel
            video={{
              videoId: preview.v.videoId,
              song: preview.g.song,
              artist: preview.g.artist,
              rawTitle: preview.v.rawTitle,
              channelTitle: preview.v.channelTitle,
              durationSeconds: preview.v.durationSeconds,
            }}
            onClose={() => setPreview(null)}
            actions={
              <button
                className="ad-btn ad-btn-sm ad-btn-primary"
                disabled={!!busy}
                onClick={() => keep(preview.g, preview.v)}
              >
                Keep this one
              </button>
            }
          />
        )}
      </div>
    </>
  );
}
