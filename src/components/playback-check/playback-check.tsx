"use client";

import { useId, useState } from "react";
import { FakePlayer, YouTubePlayer, isEmbedRefusal, PLAYER_ERRORS } from "../tv/players";
import { AdsAdvice, NewTabLink, YT_ACCOUNT_URL, YT_MEMBERSHIPS_URL } from "./advice";
import { displayOrigin, originCheck } from "./environment";
import { PlaybackStatusChip } from "./status-chip";
import { formatCheckDate, makeRecord, saveRecord, type Outcome } from "./storage";
import { TEST_VIDEOS, nextTestVideo } from "./test-videos";
import "./playback-check.css";

/**
 * The test player gets the TV's own player component (same host, same
 * playerVars), with a watchdog that never reloads: an ad can hold the video at
 * 0:00 for a while, and a reload would hide that from the person watching.
 */
const CHECK_WATCHDOG = { readyMs: 20_000, stallMs: 600_000, startMs: 600_000 };

type Phase =
  | { kind: "idle" }
  | { kind: "playing"; videoId: string; run: number }
  | { kind: "ended"; videoId: string }
  | { kind: "error"; videoId: string; code: number; reason: string };

function errorText(code: number, numericHost: string | null): string {
  if (isEmbedRefusal(code)) {
    return numericHost
      ? `YouTube won't play this video here, because this page is open at a number address (${numericHost}). Open Encore by its name and run the check there.`
      : "YouTube won't play this video on other sites today. Try another one.";
  }
  if (code === PLAYER_ERRORS.API_FAILED)
    return "YouTube's player didn't load. Check this device's internet connection, then try again.";
  if (code === PLAYER_ERRORS.NOT_READY)
    return "The video didn't load in time. Check the internet connection, then try again.";
  return "YouTube couldn't play this video. Try another one.";
}

function FakePlayerForCheck(props: Parameters<typeof YouTubePlayer>[0]) {
  return <FakePlayer {...props} seconds={30} failIds={[]} />;
}

/**
 * The playback check for this browser: sign in to YouTube (in a new tab),
 * play a test video in the TV's player, then say whether an ad played. The
 * answer is saved for this browser with the date. Nothing here is detected:
 * the page can't see the player's sign-in or its ads, so it asks.
 */
export function PlaybackCheck({ headingLevel = 3 }: { headingLevel?: 2 | 3 }) {
  const id = useId();
  const H = `h${headingLevel}` as "h2" | "h3";
  const origin = window.location.origin;
  const host = displayOrigin(origin);
  const where = originCheck(window.location);
  const numericHost = where.kind === "numeric" ? where.host : null;
  // The TV's test seam: ?player=fake stands in for YouTube (tests, no network).
  const fake = new URLSearchParams(window.location.search).get("player") === "fake";
  const Player = fake ? FakePlayerForCheck : YouTubePlayer;

  const [videoId, setVideoId] = useState(TEST_VIDEOS[0].videoId);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [played, setPlayed] = useState<string[]>([]);
  const [answer, setAnswer] = useState<{ outcome: Outcome; at: Date; saved: boolean } | null>(null);
  const labelOf = (vid: string) => TEST_VIDEOS.find((v) => v.videoId === vid)?.label ?? vid;

  function play(next: string) {
    setVideoId(next);
    setAnswer(null);
    setPlayed((p) => (p.includes(next) ? p : [...p, next]));
    setPhase((p) => ({
      kind: "playing",
      videoId: next,
      run: (p.kind === "playing" ? p.run : 0) + 1,
    }));
  }

  function record(outcome: Outcome) {
    const now = new Date();
    const saved = saveRecord(makeRecord(outcome, { now, origin, videoId }));
    setAnswer({ outcome, at: now, saved });
    setPhase({ kind: "idle" }); // stop the video: the check is done
  }

  const started = played.length > 0;

  return (
    <div className="pc" data-testid="playback-check">
      <div className="pc-intro">
        <p>
          YouTube skips its ads when the browser playing the video is signed in to an account with
          YouTube Premium. Encore can&rsquo;t see that sign-in, so this check plays a video and asks
          you what happened. It checks this browser only.
        </p>
        <p className="pc-now">
          Last result here: <PlaybackStatusChip />
        </p>
      </div>

      <ol className="pc-steps">
        <li className="pc-step" aria-labelledby={`${id}-s1`}>
          <H id={`${id}-s1`} className="pc-step-title">
            Sign in to YouTube in this browser
          </H>
          <p>
            Open YouTube and make sure the account with Premium is signed in. Google doesn&rsquo;t
            allow its sign-in page inside other websites, so it opens in a new tab. Come back to
            this tab when you&rsquo;re done.
          </p>
          <p className="pc-actions">
            <a
              href={YT_ACCOUNT_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="pc-btn pc-btn-primary"
              data-testid="playback-open-youtube"
            >
              Open YouTube to sign in
              <span className="pc-sr"> (opens a new tab)</span>
            </a>
            <NewTabLink href={YT_MEMBERSHIPS_URL}>Check this account has Premium</NewTabLink>
          </p>
        </li>

        <li className="pc-step" aria-labelledby={`${id}-s2`}>
          <H id={`${id}-s2`} className="pc-step-title">
            Play a test video
          </H>
          <p>
            It plays in the same YouTube player the TV uses. Watch it for about 30 seconds. An ad
            shows before or during the video, usually with a countdown or a Skip button. YouTube
            doesn&rsquo;t show an ad on every play, so try two or three videos.
          </p>
          <div className="pc-actions">
            <label className="pc-field">
              <span>Test video</span>
              <select
                value={videoId}
                onChange={(e) => setVideoId(e.target.value)}
                className="pc-select"
                data-testid="playback-video"
              >
                {TEST_VIDEOS.map((v) => (
                  <option key={v.videoId} value={v.videoId}>
                    {v.label}
                    {played.includes(v.videoId) ? " (played)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="pc-btn pc-btn-primary"
              onClick={() => play(videoId)}
              data-testid="playback-play"
            >
              {phase.kind === "playing" && phase.videoId === videoId
                ? "Play again"
                : "Play test video"}
            </button>
            {started && (
              <button
                type="button"
                className="pc-btn"
                onClick={() => play(nextTestVideo(videoId).videoId)}
                data-testid="playback-next"
              >
                Try another video
              </button>
            )}
          </div>

          {phase.kind === "playing" && (
            <div className="pc-player" data-testid="playback-player">
              <Player
                key={`${phase.videoId}:${phase.run}`}
                videoId={phase.videoId}
                title={`Test video: ${labelOf(phase.videoId)}`}
                playback="playing"
                restartNonce={0}
                watchdog={CHECK_WATCHDOG}
                onEnded={() => setPhase({ kind: "ended", videoId: phase.videoId })}
                onError={(code, reason) =>
                  setPhase({ kind: "error", videoId: phase.videoId, code, reason })
                }
              />
            </div>
          )}
          <p className="pc-live" role="status">
            {phase.kind === "playing" &&
              "Playing. If it doesn't start by itself, click the video once."}
            {phase.kind === "ended" && "The video finished."}
            {phase.kind === "error" && errorText(phase.code, numericHost)}
          </p>
        </li>

        <li className="pc-step" aria-labelledby={`${id}-s3`}>
          <H id={`${id}-s3`} className="pc-step-title">
            Did an ad play?
          </H>
          {!started && !answer && <p className="pc-muted">Play a test video first.</p>}
          {started && !answer && (
            <>
              <p>Answer for everything you played: one ad on any video counts as yes.</p>
              <div className="pc-actions" role="group" aria-label="Did an ad play?">
                <button
                  type="button"
                  className="pc-btn"
                  onClick={() => record("ads")}
                  data-testid="playback-answer-yes"
                >
                  Yes, an ad played
                </button>
                <button
                  type="button"
                  className="pc-btn"
                  onClick={() => record("no-ads")}
                  data-testid="playback-answer-no"
                >
                  No ads
                </button>
              </div>
            </>
          )}
          {answer && (
            <div className="pc-result" data-testid="playback-result" data-outcome={answer.outcome}>
              <p className="pc-result-head">
                {answer.outcome === "no-ads"
                  ? `Saved: no ads in this browser on ${formatCheckDate(answer.at, answer.at)}.`
                  : `Saved: ads played in this browser on ${formatCheckDate(answer.at, answer.at)}.`}
              </p>
              {!answer.saved && (
                <p>
                  This browser wouldn&rsquo;t store the result, so it&rsquo;s only shown until this
                  page closes.
                </p>
              )}
              {answer.outcome === "no-ads" && (
                <p>
                  A good sign, not a promise: YouTube doesn&rsquo;t show an ad on every play. If ads
                  turn up during the party, run the check again.
                </p>
              )}
              <p>
                <button
                  type="button"
                  className="pc-btn"
                  onClick={() => {
                    setAnswer(null);
                    setPlayed([]);
                  }}
                >
                  Check again
                </button>
              </p>
              {answer.outcome === "ads" && (
                <AdsAdvice host={window.location.hostname} userAgent={navigator.userAgent} />
              )}
            </div>
          )}
        </li>
      </ol>

      <p className="pc-limits">
        The result is saved in this browser for {host}. Casting a tab from a laptop uses the laptop
        browser&rsquo;s YouTube sign-in, so run the check on the laptop. A smart TV&rsquo;s own
        browser needs its own YouTube sign-in and its own check.
      </p>
    </div>
  );
}
