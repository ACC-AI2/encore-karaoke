import { NextResponse, type NextRequest } from "next/server";
import { originAllowed, requestOrigin } from "@/lib/admin/origin";

/**
 * Defence in depth for the admin area (Next 16's `proxy` convention, Node.js runtime).
 *
 * The in-app guard (src/lib/admin/guard.ts) is the authority: it refuses admin
 * requests that came through the Cloudflare tunnel (CF-Connecting-IP present) unless
 * ENCORE_ADMIN_PUBLIC is on. Under Cache Components that refusal renders the not-found
 * UI but the status is already 200 once streaming starts. This answers the same
 * requests with a real 404 before any rendering, using the guard's own origin helper
 * so the two can't drift. A Cloudflare tunnel in front should block /admin* at the edge
 * as well.
 *
 * Server actions are POSTs to the page that uses them, so the admin's own actions are
 * covered here too; an action ID replayed against another path is not, which is why
 * every admin action checks the guard itself.
 */
export function proxy(request: NextRequest) {
  if (originAllowed(requestOrigin(request.headers))) return NextResponse.next();
  return new NextResponse("Not Found", {
    status: 404,
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
  });
}

export const config = {
  matcher: ["/admin", "/admin/:path*"],
};
