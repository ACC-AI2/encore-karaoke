import type { Metadata } from "next";
import { Suspense } from "react";
import { NotConfigured } from "@/components/admin/not-configured";
import { ReportsView } from "@/components/admin/reports-view";
import { parseReportsQuery, stateOf } from "@/components/admin/reports-shared";
import { getSongReportCounts, getSongReports } from "@/lib/admin/actions/reports";
import { requireAdminPage } from "@/lib/admin/guard";

export const metadata: Metadata = { title: "Reports" };

async function Reports({
  searchParams,
}: {
  searchParams: PageProps<"/admin/reports">["searchParams"];
}) {
  await requireAdminPage();
  const query = parseReportsQuery(await searchParams);
  const [page, counts] = await Promise.all([
    getSongReports({ state: stateOf(query.tab), page: query.page }),
    getSongReportCounts(),
  ]);
  const failed = !page.ok ? page : !counts.ok ? counts : null;
  if (failed)
    return failed.code === "not_configured" ? (
      <NotConfigured />
    ) : (
      <p className="ad-error" role="alert">
        {failed.error}
      </p>
    );
  if (!page.ok || !counts.ok) return null; // narrowed above
  return (
    <ReportsView
      page={page.data.data}
      counts={counts.data.data}
      query={query}
      now={new Date().getTime()}
    />
  );
}

export default function ReportsPage({ searchParams }: PageProps<"/admin/reports">) {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Loading the reports…</p>}>
        <Reports searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
