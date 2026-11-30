// POST /api/media/ticket: short-lived URLs for the library song the TV is playing.
// Logic, limits and the home-network gate: src/lib/library/media-handlers.ts.
// POST route handlers are never cached by Next.
import { handleMediaTicket } from "@/lib/library/media-handlers";
import { getMediaDeps } from "@/lib/library/media-server";

export async function POST(request: Request): Promise<Response> {
  return handleMediaTicket(request, getMediaDeps());
}
