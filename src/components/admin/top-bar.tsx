import Link from "next/link";
import { requireAdminPage } from "@/lib/admin/guard";
import { logout } from "@/lib/admin/actions/auth";
import { getSongReportCounts } from "@/lib/admin/actions/reports";
import { usageStatus } from "@/lib/admin/status";
import { getAdminClient } from "@/lib/supabase/admin";
import { NavLinks } from "./nav-links";

function Brand() {
  return (
    <div className="ad-brand">
      <b>Encore</b>
      <span>admin</span>
    </div>
  );
}

export function AdminTopBarFallback() {
  return (
    <header className="ad-top">
      <Brand />
    </header>
  );
}

function SignOut() {
  return (
    <form action={logout}>
      <button className="ad-btn ad-btn-sm" type="submit">
        Sign out
      </button>
    </form>
  );
}

/**
 * Reads the session: render inside a Suspense boundary. While the password is still the
 * default, only the Account page is open: no nav, a standing notice, and Sign out.
 */
export async function AdminTopBar() {
  if ((await requireAdminPage({ allowDefault: true })) === "default")
    return (
      <>
        <header className="ad-top">
          <Brand />
          <div className="ad-top-right">
            <SignOut />
          </div>
        </header>
        <p className="ad-warn ad-default-pw" data-testid="default-password-notice">
          You are signed in with the default password (admin / admin). Choose your own below to open
          the rest of the admin area. Until then anyone at home who knows it can sign in.
        </p>
      </>
    );
  const db = getAdminClient();
  const [usage, reports] = await Promise.all([
    db ? usageStatus(db).catch(() => null) : null,
    // No badge when the reports migration isn't applied or the count fails.
    db ? getSongReportCounts().catch(() => null) : null,
  ]);
  const openReports = reports?.ok && reports.data.state === "ok" ? reports.data.data.open : 0;
  return (
    <>
      <header className="ad-top">
        <Brand />
        <NavLinks openReports={openReports} />
        <div className="ad-top-right">
          {usage && (
            <span
              className="ad-quota"
              title={`YouTube units used today (Pacific day ${usage.day}); the worker and the admin area stop at ${usage.unitsBudget.toLocaleString("en")}`}
            >
              <meter
                min={0}
                max={usage.unitsBudget}
                high={usage.unitsBudget * 0.8}
                value={usage.units}
              />
              {usage.units.toLocaleString("en")} / {usage.unitsBudget.toLocaleString("en")} units
            </span>
          )}
          <Link className="ad-top-link" href="/admin/account">
            Account
          </Link>
          <SignOut />
        </div>
      </header>
    </>
  );
}
