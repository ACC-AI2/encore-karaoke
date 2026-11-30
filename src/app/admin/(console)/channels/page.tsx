import type { Metadata } from "next";
import { Suspense } from "react";
import { ChannelsView } from "@/components/admin/channels-view";
import { NotConfigured, YouTubeKeyNotice } from "@/components/admin/not-configured";
import { channelStats, SAMPLE_UNITS } from "@/lib/admin/channels";
import { requireAdminPage } from "@/lib/admin/guard";
import { isYouTubeConfigured } from "@/lib/env.server";
import { getAdminClient } from "@/lib/supabase/admin";

export const metadata: Metadata = { title: "Channels" };

async function Channels() {
  await requireAdminPage();
  const db = getAdminClient();
  if (!db) return <NotConfigured />;
  const channels = await channelStats(db);
  return (
    <>
      {!isYouTubeConfigured && <YouTubeKeyNotice what="Adding, sampling and syncing channels" />}
      <ChannelsView channels={channels} sampleUnits={SAMPLE_UNITS} now={new Date().getTime()} />
    </>
  );
}

export default function ChannelsPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Counting channels…</p>}>
        <Channels />
      </Suspense>
    </main>
  );
}
