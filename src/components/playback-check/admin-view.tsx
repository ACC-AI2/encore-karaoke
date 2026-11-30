"use client";

import { use } from "react";
import { browser } from "react-dom";
import { DeviceChecks } from "./device-checks";
import { PlaybackCheck } from "./playback-check";
import "./playback-check.css";

/** /admin/playback: this device's checks and the full playback check. */
export function PlaybackAdminView() {
  use(browser("The checks read this browser's address, features and saved result."));
  return (
    <div className="pc-admin">
      <div className="ad-head">
        <h1 className="ad-h1">Playback on this device</h1>
        <span className="ad-sub">
          Run this in the browser that will show the TV page. Every result is for this browser only.
        </span>
      </div>
      <div className="pc-admin-grid">
        <section className="ad-section" aria-labelledby="pc-device">
          <h2 id="pc-device">What decides whether songs play here</h2>
          <div className="ad-panel pc-admin-panel">
            <DeviceChecks />
          </div>
        </section>
        <section className="ad-section" aria-labelledby="pc-check">
          <h2 id="pc-check">Playback check</h2>
          <div className="ad-panel pc-admin-panel">
            <PlaybackCheck headingLevel={3} />
          </div>
        </section>
      </div>
    </div>
  );
}
