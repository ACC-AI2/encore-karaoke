import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { z } from "zod";
import { NotConfigured } from "@/components/admin/not-configured";
import { RoomDetailView } from "@/components/admin/room-detail-view";
import { requireAdminPage } from "@/lib/admin/guard";
import { roomDetail } from "@/lib/admin/rooms";
import { getAdminClient } from "@/lib/supabase/admin";
import { THEMES } from "@/themes";

export const metadata: Metadata = { title: "Room" };

function Missing() {
  return (
    <div className="ad-panel ad-ls-empty" role="status" data-testid="room-missing">
      <h2>That room doesn&apos;t exist</h2>
      <p className="ad-note">It may have been deleted.</p>
      <p>
        <Link href="/admin/rooms">Back to rooms</Link>
      </p>
    </div>
  );
}

async function Room({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;
  const parsed = z.uuid().safeParse(id);
  if (!parsed.success) return <Missing />;
  const db = getAdminClient();
  if (!db) return <NotConfigured />;
  const now = new Date();
  const detail = await roomDetail(db, parsed.data, now);
  if (!detail) return <Missing />;
  const themeName = THEMES.find((t) => t.id === detail.room.themeId)?.name ?? detail.room.themeId;
  return <RoomDetailView detail={detail} themeName={themeName} now={now.toISOString()} />;
}

export default function RoomPage({ params }: PageProps<"/admin/rooms/[id]">) {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Opening the room…</p>}>
        <Room params={params} />
      </Suspense>
    </main>
  );
}
