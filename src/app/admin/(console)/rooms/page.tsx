import type { Metadata } from "next";
import { Suspense } from "react";
import { NotConfigured } from "@/components/admin/not-configured";
import { RoomsView } from "@/components/admin/rooms-view";
import { requireAdminPage } from "@/lib/admin/guard";
import { roomsOverview } from "@/lib/admin/rooms";
import { getAdminClient } from "@/lib/supabase/admin";
import { THEMES } from "@/themes";

export const metadata: Metadata = { title: "Rooms" };

const THEME_NAMES: Record<string, string> = Object.fromEntries(THEMES.map((t) => [t.id, t.name]));

async function Rooms() {
  await requireAdminPage();
  const db = getAdminClient();
  if (!db) return <NotConfigured />;
  const now = new Date();
  const overview = await roomsOverview(db, now);
  return <RoomsView overview={overview} themes={THEME_NAMES} now={now.toISOString()} />;
}

export default function RoomsPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Looking for parties…</p>}>
        <Rooms />
      </Suspense>
    </main>
  );
}
