import type { Metadata } from "next";
import { Suspense } from "react";
import { PlaybackAdminView } from "@/components/playback-check/admin-view";
import { requireAdminPage } from "@/lib/admin/guard";

export const metadata: Metadata = { title: "Playback" };

async function Playback() {
  await requireAdminPage();
  return <PlaybackAdminView />;
}

export default function PlaybackPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Checking this device…</p>}>
        <Playback />
      </Suspense>
    </main>
  );
}
