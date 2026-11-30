import type { Metadata } from "next";
import { Suspense } from "react";
import { AddSongs } from "@/components/admin/add-songs";
import { YouTubeKeyNotice } from "@/components/admin/not-configured";
import { isYouTubeConfigured } from "@/lib/env.server";
import { requireAdminPage } from "@/lib/admin/guard";

export const metadata: Metadata = { title: "Add songs" };

async function Gate() {
  await requireAdminPage();
  return (
    <>
      {!isYouTubeConfigured && <YouTubeKeyNotice what="Looking up links and playlists here" />}
      <AddSongs />
    </>
  );
}

export default function AddPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Loading…</p>}>
        <Gate />
      </Suspense>
    </main>
  );
}
