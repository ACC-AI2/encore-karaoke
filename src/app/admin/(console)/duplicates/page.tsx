import type { Metadata } from "next";
import { Suspense } from "react";
import { DuplicatesView } from "@/components/admin/duplicates-view";
import { NotConfigured } from "@/components/admin/not-configured";
import { listDuplicates } from "@/lib/admin/catalogue";
import { requireAdminPage } from "@/lib/admin/guard";
import { getAdminClient } from "@/lib/supabase/admin";

export const metadata: Metadata = { title: "Duplicates" };

async function Duplicates() {
  await requireAdminPage();
  const db = getAdminClient();
  if (!db) return <NotConfigured />;
  return <DuplicatesView groups={await listDuplicates(db)} />;
}

export default function DuplicatesPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Finding duplicate songs…</p>}>
        <Duplicates />
      </Suspense>
    </main>
  );
}
