"use client";
import Link from "next/link";
import { useState } from "react";
import type { AdminRoom, RoomsOverview } from "@/lib/admin/rooms-model";
import { ACTIVE_LIMIT, ENDED_LIMIT, ENDED_WINDOW_DAYS } from "@/lib/admin/rooms-model";
import { ago, formatDateTime, n } from "./format";
import {
  howFarIn,
  RefreshBar,
  RoomActions,
  SpecialMarkTag,
  StateMark,
  songTitle,
} from "./rooms-shared";

export function RoomsView({
  overview,
  themes,
  now,
}: {
  overview: RoomsOverview;
  /** Theme id → name, for the theme column. */
  themes: Record<string, string>;
  now: string;
}) {
  const { active, ended, totals } = overview;
  const nowMs = new Date(now).getTime();
  // Auto-refresh holds while any row has a confirm open.
  const [confirming, setConfirming] = useState<Set<string>>(() => new Set());
  const onConfirming = (id: string) => (open: boolean) =>
    setConfirming((s) => {
      const next = new Set(s);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  const theme = (id: string) => themes[id] ?? id;

  return (
    <>
      <div className="ad-head">
        <h1 className="ad-h1">Rooms</h1>
        <span className="ad-sub">Every party that hasn&apos;t ended, newest activity first.</span>
      </div>
      <RefreshBar asOf={now} hold={confirming.size > 0} />

      <div className="ad-panel ad-stats" data-testid="rooms-totals">
        <div className="ad-stat">
          <b>{n(totals.rooms)}</b>
          <span>{totals.rooms === 1 ? "active room" : "active rooms"}</span>
        </div>
        <div className="ad-stat">
          <b>{n(totals.people)}</b>
          <span>people in them</span>
        </div>
        <div className="ad-stat">
          <b>{n(totals.waiting)}</b>
          <span>songs waiting</span>
        </div>
      </div>

      <section className="ad-section">
        <h2>Active</h2>
        {overview.activeTruncated && (
          <p className="ad-warn">
            Showing the {n(ACTIVE_LIMIT)} rooms with the newest activity; there are more. The totals
            count these {n(ACTIVE_LIMIT)}.
          </p>
        )}
        {active.length === 0 ? (
          <p className="ad-panel ad-form ad-muted" style={{ margin: 0 }} data-testid="rooms-empty">
            No party is on. A room is active from when the TV makes it until the host ends it, or it
            has been quiet for 12 hours and the worker ends it.
          </p>
        ) : (
          <div className="ad-panel ad-tablewrap">
            <table className="ad-table" aria-label="Active rooms">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Theme</th>
                  <th>State</th>
                  <th>Playing now</th>
                  <th className="num">People</th>
                  <th className="num">Waiting</th>
                  <th className="num">Sung</th>
                  <th>TV</th>
                  <th>Made</th>
                  <th>Last activity</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {active.map((r) => (
                  <ActiveRow
                    key={r.id}
                    room={r}
                    theme={theme(r.themeId)}
                    nowMs={nowMs}
                    onConfirming={onConfirming(r.id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="ad-section">
        <details data-testid="rooms-ended">
          <summary>
            <h2 style={{ display: "inline" }}>
              Ended in the last {ENDED_WINDOW_DAYS} days ({n(ended.length)}
              {overview.endedTruncated ? "+" : ""})
            </h2>
          </summary>
          {overview.endedTruncated && (
            <p className="ad-muted">Showing the newest {n(ENDED_LIMIT)}.</p>
          )}
          {ended.length === 0 ? (
            <p className="ad-panel ad-form ad-muted" style={{ margin: 0 }}>
              No party ended this week.
            </p>
          ) : (
            <div className="ad-panel ad-tablewrap">
              <table className="ad-table" aria-label="Ended rooms">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Theme</th>
                    <th>Ended</th>
                    <th className="num">Songs sung</th>
                    <th className="num">People</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {ended.map((r) => (
                    <tr key={r.id} className="ad-row" data-testid={`room-${r.code}`}>
                      <td>
                        <Link href={`/admin/rooms/${r.id}`} style={{ letterSpacing: "0.12em" }}>
                          <b>{r.code}</b>
                        </Link>
                      </td>
                      <td>{theme(r.themeId)}</td>
                      <td className="ad-muted">
                        {formatDateTime(r.endedAt)} ({ago(r.endedAt, nowMs)})
                      </td>
                      <td className="num">{r.sung}</td>
                      <td className="num">{r.people}</td>
                      <td>
                        <RoomActions room={r} compact onConfirming={onConfirming(r.id)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </details>
      </section>
    </>
  );
}

function ActiveRow({
  room: r,
  theme,
  nowMs,
  onConfirming,
}: {
  room: AdminRoom;
  theme: string;
  nowMs: number;
  onConfirming: (open: boolean) => void;
}) {
  const p = r.nowPlaying;
  return (
    <tr className="ad-row" data-testid={`room-${r.code}`}>
      <td>
        <Link href={`/admin/rooms/${r.id}`} style={{ letterSpacing: "0.12em" }}>
          <b>{r.code}</b>
        </Link>
      </td>
      <td>{theme}</td>
      <td>
        <StateMark room={r} />
      </td>
      <td>
        {p ? (
          <span style={{ display: "grid", gap: 2 }}>
            <span>
              {songTitle(p)} <SpecialMarkTag special={p.special} />
            </span>
            <span className="ad-muted">
              {p.singer}
              {howFarIn(p, nowMs, r.state === "paused") &&
                ` · ${howFarIn(p, nowMs, r.state === "paused")}`}
            </span>
          </span>
        ) : (
          <span className="ad-faint">–</span>
        )}
      </td>
      <td className="num">{r.people}</td>
      <td className="num">{r.waiting}</td>
      <td className="num">{r.sung}</td>
      <td>{r.tvPaired ? "Paired" : <span className="ad-faint">None yet</span>}</td>
      <td className="ad-muted ad-nowrap">{formatDateTime(r.createdAt)}</td>
      <td className="ad-muted ad-nowrap">{ago(r.lastActivityAt, nowMs)}</td>
      <td>
        <RoomActions room={r} compact onConfirming={onConfirming} />
      </td>
    </tr>
  );
}
