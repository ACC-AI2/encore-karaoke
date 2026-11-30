// POST /api/songs/resolve: a pasted YouTube link or video id -> a catalogue song.
// Logic and limits: src/lib/youtube/handlers.ts. POST route handlers are never cached.
import { handleResolveSong } from "@/lib/youtube/handlers";
import { getRouteDeps } from "@/lib/youtube/server";

export async function POST(request: Request): Promise<Response> {
  return handleResolveSong(request, getRouteDeps());
}
