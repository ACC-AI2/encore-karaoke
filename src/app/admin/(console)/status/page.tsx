import type { Metadata } from "next";
import { Suspense } from "react";
import { NotConfigured, YouTubeKeyNotice } from "@/components/admin/not-configured";
import { StatusView } from "@/components/admin/status-view";
import { requireAdminPage } from "@/lib/admin/guard";
import { isYouTubeConfigured } from "@/lib/env.server";
import { libraryFileCounts, recentLibraryScans } from "@/lib/admin/library-scans";
import { statusReport } from "@/lib/admin/status";
import { featuredMissing, SupabaseThemeListStore } from "@/lib/admin/theme-lists";
import { getAdminClient } from "@/lib/supabase/admin";

export const metadata: Metadata = { title: "Status" };

async function Status() {
  await requireAdminPage();
  const db = getAdminClient();
  if (!db) return <NotConfigured />;
  const [report, files, scans, featured] = await Promise.all([
    statusReport(db),
    // Library files: left out when the migration isn't applied or the read fails.
    libraryFileCounts(db).catch(() => null),
    recentLibraryScans(db, 5).catch(() => null),
    // Theme picks the catalogue can't play: left out (no warning) if the read fails.
    featuredMissing(new SupabaseThemeListStore(db)).catch(() => null),
  ]);
  const library =
    files?.state === "ok" && scans?.state === "ok"
      ? { files: files.data, scans: scans.data }
      : null;
  return (
    <>
      {!isYouTubeConfigured && (
        <YouTubeKeyNotice what="Everything YouTube on this page (channel sync, re-checks, search, units)" />
      )}
      <StatusView
        report={report}
        library={library}
        featuredMissing={featured}
        now={new Date().toISOString()}
      />
    </>
  );
}

export default function StatusPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Checking…</p>}>
        <Status />
      </Suspense>
    </main>
  );
}
