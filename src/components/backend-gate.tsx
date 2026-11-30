"use client";

import { usePathname } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { roomClientKind, type RoomClientKind } from "@/lib/room";

/**
 * Party pages need a room backend. In a production build without Supabase
 * settings (and no explicit NEXT_PUBLIC_ROOM_CLIENT=mock) say so plainly,
 * instead of letting each device quietly run a mock party of its own.
 * Admin and API routes are not party pages and pass through.
 */
export function BackendGate({
  children,
  kind = roomClientKind(),
}: {
  children: ReactNode;
  kind?: RoomClientKind;
}) {
  // No hooks on the normal path: this wraps every page from the root layout.
  if (kind !== "unconfigured") return <>{children}</>;
  return (
    <Suspense fallback={null}>
      <Unconfigured>{children}</Unconfigured>
    </Suspense>
  );
}

function Unconfigured({ children }: { children: ReactNode }) {
  const path = usePathname() ?? "/";
  if (path.startsWith("/admin") || path.startsWith("/api")) return <>{children}</>;
  return (
    <main
      className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-4 px-6 py-12"
      data-testid="not-configured"
    >
      <h1 className="text-3xl font-bold">Encore isn&rsquo;t set up yet</h1>
      <p className="text-lg">
        This copy of Encore has no room server, so phones and the TV can&rsquo;t share a party.
      </p>
      <p className="text-muted">
        For whoever runs it: set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
        and rebuild, or set NEXT_PUBLIC_ROOM_CLIENT=mock for a one-browser demo.
      </p>
    </main>
  );
}
