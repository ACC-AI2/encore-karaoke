import { Suspense } from "react";
import { AdminTopBar, AdminTopBarFallback } from "@/components/admin/top-bar";

export default function ConsoleLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Suspense fallback={<AdminTopBarFallback />}>
        <AdminTopBar />
      </Suspense>
      {children}
    </>
  );
}
