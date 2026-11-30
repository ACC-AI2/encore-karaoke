// GET /api/media/screen: is this browser a trusted screen, and may this network fetch
// library media. Bearer token required. Logic: src/lib/library/media-handlers.ts.
import { handleScreenStatus } from "@/lib/library/media-handlers";
import { getMediaDeps } from "@/lib/library/media-server";

export async function GET(request: Request): Promise<Response> {
  return handleScreenStatus(request, getMediaDeps());
}
