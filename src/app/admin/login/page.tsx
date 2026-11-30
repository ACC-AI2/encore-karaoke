import type { Metadata } from "next";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { LoginForm } from "@/components/admin/login-form";
import { adminState } from "@/lib/admin/guard";

export const metadata: Metadata = { title: "Sign in" };

async function LoginGate() {
  const state = await adminState(); // a 404 through the public tunnel, unless allowed
  if (state === "ok") redirect("/admin");
  if (state === "default") redirect("/admin/account");
  if (state === "disabled") {
    // The reason (which variable is missing) is in the server log, not on the page.
    return (
      <div className="ad-panel" role="alert">
        <h1 className="ad-h1">Not available</h1>
        <p className="ad-note">This page isn&apos;t available right now.</p>
      </div>
    );
  }
  return <LoginForm />;
}

export default function LoginPage() {
  return (
    <main className="ad-login">
      <Suspense fallback={<div className="ad-panel" aria-busy="true" />}>
        <LoginGate />
      </Suspense>
    </main>
  );
}
