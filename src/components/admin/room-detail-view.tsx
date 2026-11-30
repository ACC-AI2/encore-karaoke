"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { RoomDetail, RoomPerson, RoomSong } from "@/lib/admin/rooms-model";
import { ago, formatDateTime, n } from "./format";
import {
  howFarIn,
  RefreshBar,
  RoomActions,
  SpecialMarkTag,
  StateMark,
  songTitle,
} from "./rooms-shared";

const ROLE_LABEL: Record<RoomPerson["role"], string> = { tv: "TV", host: "Host", guest: "Guest" };

const OUTCOME_LABEL: Record<RoomSong["status"], string> = {
  queued: "Waiting",
  playing: "Playing",
  done: "Sung",
  skipped: "Skipped",
  failed: "Couldn't play",
  removed: "Taken off the list",
};

export function RoomDetailView({
  detail,
  themeName,
  now,
}: {
  detail: RoomDetail;
  themeName: string;
  now: string;
}) {
  const router = useRouter();
  const { room, people, queue, playing, history } = detail;
  const nowMs = new Date(now).getTime();
  const [confirming, setConfirming] = useState(false);
  const present = people.filter((p) => !p.removedAt);
  const removed = people.filter((p) => p.removedAt);

  return (
    <>
      <p className="ad-muted" style={{ margin: "0 0 6px" }}>
        <Link href="/admin/rooms">← All rooms</Link>
      </p>
      <div className="ad-head">
        <h1 className="ad-h1" style={{ letterSpacing: "0.12em" }} data-testid="room-code">
          {room.code}
        </h1>
        <span className="ad-sub">
          {themeName} · <StateMark room={room} />
        </span>
      </div>
      <RefreshBar asOf={now} hold={confirming || room.status === "ended"} />

      <div className="ad-panel" style={{ padding: 14, display: "grid", gap: 10 }}>
        <dl className="ad-dl" style={{ padding: 0 }}>
          <dt>Made</dt>
          <dd>
            {formatDateTime(room.createdAt)}
            {room.openedAt && ` · started ${formatDateTime(room.openedAt)}`}
          </dd>
          {room.endedAt ? (
            <>
              <dt>Ended</dt>
              <dd>
                {formatDateTime(room.endedAt)} ({ago(room.endedAt, nowMs)})
              </dd>
            </>
          ) : (
            <>
              <dt>Last activity</dt>
              <dd>{ago(room.lastActivityAt, nowMs)}</dd>
            </>
          )}
          <dt>TV</dt>
          <dd>
            {room.tvPaired
              ? "Paired (whether it is connected right now isn't recorded)"
              : "No TV paired yet"}
          </dd>
          <dt>Songs</dt>
          <dd>
            {n(room.waiting)} waiting · {n(room.sung)} sung
          </dd>
          {playing && (
            <>
              <dt>Playing now</dt>
              <dd>
                {songTitle(playing)} <SpecialMarkTag special={playing.special} /> · {playing.singer}
                {room.nowPlaying &&
                  howFarIn(room.nowPlaying, nowMs, room.state === "paused") &&
                  ` · ${howFarIn(room.nowPlaying, nowMs, room.state === "paused")}`}
              </dd>
            </>
          )}
        </dl>
        <RoomActions
          room={room}
          onConfirming={setConfirming}
          onDeleted={() => router.push("/admin/rooms")}
        />
      </div>

      <section className="ad-section">
        <h2>
          People ({n(present.length)}
          {removed.length > 0 && `, ${n(removed.length)} removed`})
        </h2>
        {people.length === 0 ? (
          <p className="ad-panel ad-form ad-muted" style={{ margin: 0 }}>
            No one has joined.
          </p>
        ) : (
          <div className="ad-panel ad-tablewrap">
            <table className="ad-table" aria-label="People">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Role</th>
                  <th>Joined</th>
                  <th>Last change</th>
                </tr>
              </thead>
              <tbody>
                {people.map((p) => (
                  <tr key={p.id} className="ad-row">
                    <td>
                      {p.name}
                      {p.removedAt && (
                        <span className="ad-mark ad-mark-hidden" style={{ marginLeft: 6 }}>
                          Removed {ago(p.removedAt, nowMs)}
                        </span>
                      )}
                    </td>
                    <td>{ROLE_LABEL[p.role]}</td>
                    <td className="ad-muted ad-nowrap">{formatDateTime(p.joinedAt)}</td>
                    <td
                      className="ad-muted ad-nowrap"
                      title="Profile, role or removal; not a last-seen time"
                    >
                      {ago(p.updatedAt, nowMs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="ad-section">
        <h2>Waiting ({n(queue.length)})</h2>
        {queue.length === 0 ? (
          <p className="ad-panel ad-form ad-muted" style={{ margin: 0 }}>
            Nothing waiting.
          </p>
        ) : (
          <SongTable label="Waiting songs" songs={queue} nowMs={nowMs} numbered />
        )}
      </section>

      <section className="ad-section">
        <h2>History ({n(history.length)})</h2>
        {history.length === 0 ? (
          <p className="ad-panel ad-form ad-muted" style={{ margin: 0 }}>
            Nothing sung yet.
          </p>
        ) : (
          <SongTable label="History" songs={history} nowMs={nowMs} outcome />
        )}
      </section>
    </>
  );
}

function SongTable({
  label,
  songs,
  nowMs,
  numbered = false,
  outcome = false,
}: {
  label: string;
  songs: RoomSong[];
  nowMs: number;
  numbered?: boolean;
  outcome?: boolean;
}) {
  return (
    <div className="ad-panel ad-tablewrap">
      <table className="ad-table" aria-label={label}>
        <thead>
          <tr>
            {numbered && <th className="num">#</th>}
            <th>Song</th>
            <th>Singer</th>
            <th>Added by</th>
            {outcome ? (
              <>
                <th>Outcome</th>
                <th className="num">Crowd score</th>
                <th>When</th>
              </>
            ) : (
              <th>Added</th>
            )}
          </tr>
        </thead>
        <tbody>
          {songs.map((s, i) => (
            <tr key={s.id} className="ad-row">
              {numbered && <td className="num">{i + 1}</td>}
              <td>
                {songTitle(s)} <SpecialMarkTag special={s.special} />
              </td>
              <td>{s.singer}</td>
              <td>{s.addedBy ?? <span className="ad-faint">someone who left</span>}</td>
              {outcome ? (
                <>
                  <td>{OUTCOME_LABEL[s.status]}</td>
                  <td className="num">
                    {s.crowdScore !== null ? (
                      <>
                        {s.crowdScore.toFixed(1)}{" "}
                        <span className="ad-muted">({s.ratingCount})</span>
                      </>
                    ) : (
                      <span className="ad-faint">–</span>
                    )}
                  </td>
                  <td className="ad-muted ad-nowrap">{ago(s.endedAt ?? s.createdAt, nowMs)}</td>
                </>
              ) : (
                <td className="ad-muted ad-nowrap">{ago(s.createdAt, nowMs)}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
