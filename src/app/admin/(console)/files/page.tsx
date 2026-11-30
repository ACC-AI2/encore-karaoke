import type { Metadata } from "next";
import { Suspense } from "react";
import { FilesNotMigrated, FilesView } from "@/components/admin/files-view";
import { NotConfigured } from "@/components/admin/not-configured";
import { TrustedScreensCard, type ScreensRead } from "@/components/admin/screens-card";
import { getLibraryFileCounts, getLibraryScans } from "@/lib/admin/actions/scans";
import { listTrustedScreens } from "@/lib/admin/actions/screens";
import { requireAdminPage } from "@/lib/admin/guard";
import { libraryRoots } from "@/lib/library/roots";

export const metadata: Metadata = { title: "Files" };

async function Files() {
  await requireAdminPage();
  const [scans, counts, list] = await Promise.all([
    getLibraryScans({ limit: 10 }),
    getLibraryFileCounts(),
    listTrustedScreens(),
  ]);
  const screens: ScreensRead = !list.ok
    ? { state: "error", message: list.error }
    : list.data.state === "ok"
      ? { state: "ok", data: list.data.data }
      : { state: "not_migrated" };
  const failed = !scans.ok ? scans : !counts.ok ? counts : null;
  if (failed)
    return failed.code === "not_configured" ? (
      <NotConfigured />
    ) : (
      <p className="ad-error" role="alert">
        {failed.error}
      </p>
    );
  if (!scans.ok || !counts.ok) return null; // narrowed above
  if (scans.data.state !== "ok" || counts.data.state !== "ok")
    return (
      <>
        <div className="ad-head">
          <h1 className="ad-h1">Files</h1>
        </div>
        <FilesNotMigrated />
        <TrustedScreensCard screens={screens} />
      </>
    );
  return (
    <>
      <FilesView
        scans={scans.data.data}
        counts={counts.data.data}
        // The folder this server is configured with (the same setting the media route
        // reads); the worker reads its own copy of ENCORE_LIBRARY_DIR.
        folder={libraryRoots().libraryDir}
        now={new Date().getTime()}
      />
      <TrustedScreensCard screens={screens} />
    </>
  );
}

export default function FilesPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Loading the files…</p>}>
        <Files />
      </Suspense>
    </main>
  );
}
