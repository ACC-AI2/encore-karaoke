import type { Metadata } from "next";
import { Suspense } from "react";
import { ListsView } from "@/components/admin/lists-view";
import { NotConfigured } from "@/components/admin/not-configured";
import { getSongLists } from "@/lib/admin/actions/lists";
import { requireAdminPage } from "@/lib/admin/guard";
import { THEME_OPTIONS } from "./themes";

export const metadata: Metadata = { title: "Lists" };

async function Lists() {
  await requireAdminPage();
  const r = await getSongLists();
  if (!r.ok)
    return r.code === "not_configured" ? (
      <NotConfigured />
    ) : (
      <p className="ad-error" role="alert">
        {r.error}
      </p>
    );
  return <ListsView lists={r.data.data} themes={THEME_OPTIONS} now={new Date().getTime()} />;
}

export default function ListsPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Loading the lists…</p>}>
        <Lists />
      </Suspense>
    </main>
  );
}
