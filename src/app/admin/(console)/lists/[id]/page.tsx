import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { ListEditor } from "@/components/admin/list-editor";
import { NotConfigured } from "@/components/admin/not-configured";
import { getSongList } from "@/lib/admin/actions/lists";
import { requireAdminPage } from "@/lib/admin/guard";
import { THEME_OPTIONS } from "../themes";

export const metadata: Metadata = { title: "Song list" };

function Missing() {
  return (
    <div className="ad-panel ad-ls-empty" role="status">
      <h2>That list doesn&apos;t exist</h2>
      <p className="ad-note">It may have been deleted.</p>
      <p>
        <Link href="/admin/lists">Back to lists</Link>
      </p>
    </div>
  );
}

async function List({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;
  const r = await getSongList({ id });
  if (!r.ok) {
    if (r.code === "not_configured") return <NotConfigured />;
    if (r.code === "invalid") return <Missing />;
    return (
      <p className="ad-error" role="alert">
        {r.error}
      </p>
    );
  }
  if (r.data.state === "missing") return <Missing />;
  return <ListEditor detail={r.data.data} themes={THEME_OPTIONS} />;
}

export default function ListPage({ params }: PageProps<"/admin/lists/[id]">) {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Loading the list…</p>}>
        <List params={params} />
      </Suspense>
    </main>
  );
}
