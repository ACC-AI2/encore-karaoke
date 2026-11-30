import type { Metadata } from "next";
import { Suspense } from "react";
import { AccountForm } from "@/components/admin/account-form";
import { adminAuth, requireAdminPage } from "@/lib/admin/guard";

export const metadata: Metadata = { title: "Account" };

async function Account() {
  await requireAdminPage({ allowDefault: true }); // the one page a default session opens
  const auth = await adminAuth();
  if (!auth.enabled) return null; // requireAdminPage has already sent the browser away
  return (
    <AccountForm
      username={auth.credentials.username}
      isDefault={auth.credentials.kind === "default"}
      changedAt={auth.credentials.kind === "custom" ? auth.credentials.changedAt : null}
      file={auth.credentialsFile}
    />
  );
}

export default function AccountPage() {
  return (
    <main className="ad-page">
      <Suspense fallback={<p className="ad-sub">Loading…</p>}>
        <Account />
      </Suspense>
    </main>
  );
}
