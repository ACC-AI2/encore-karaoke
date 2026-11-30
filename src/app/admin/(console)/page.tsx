import type { Metadata } from "next";
import { Suspense } from "react";
import { LibraryTable } from "@/components/admin/library-table";
import { NotConfigured } from "@/components/admin/not-configured";
import { listChannelOptions, searchLibrary } from "@/lib/admin/catalogue";
import { requireAdminPage } from "@/lib/admin/guard";
import { parseLibraryQuery } from "@/lib/admin/query";
import { getAdminClient } from "@/lib/supabase/admin";

export const metadata: Metadata = { title: "Library" };

async function Library({ searchParams }: { searchParams: PageProps<"/admin">["searchParams"] }) {
  await requireAdminPage();
  const db = getAdminClient();
  if (!db) return <NotConfigured />;
  const query = parseLibraryQuery(await searchParams);
  const [page, channels] = await Promise.all([searchLibrary(db, query), listChannelOptions(db)]);
  return <LibraryTable page={page} channels={channels} />;
}

export default function LibraryPage({ searchParams }: PageProps<"/admin">) {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Loading the library…</p>}>
        <Library searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
