// POST /api/search/youtube: the "Search YouTube" fallback. Logic and limits:
// src/lib/youtube/handlers.ts. POST route handlers are never cached by Next.
import { handleSearchYouTube } from "@/lib/youtube/handlers";
import { getRouteDeps } from "@/lib/youtube/server";

export async function POST(request: Request): Promise<Response> {
  return handleSearchYouTube(request, getRouteDeps());
}
