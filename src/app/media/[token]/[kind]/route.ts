// GET | HEAD /media/<token>/<audio|cdg>: a library song's MP3 or CD+G, streamed with
// byte ranges. Outside /api so next.config.ts's /api no-store rule doesn't apply; the
// handler sets its own Cache-Control. It reads the request (headers, params) on every
// call, so under Cache Components it is never prerendered.
// Logic and the home-network gate: src/lib/library/media-handlers.ts.
import { handleMediaFile } from "@/lib/library/media-handlers";
import { getMediaDeps } from "@/lib/library/media-server";

export async function GET(
  request: Request,
  ctx: RouteContext<"/media/[token]/[kind]">,
): Promise<Response> {
  const { token, kind } = await ctx.params;
  return handleMediaFile(request, { token, kind }, getMediaDeps());
}

export async function HEAD(
  request: Request,
  ctx: RouteContext<"/media/[token]/[kind]">,
): Promise<Response> {
  return GET(request, ctx);
}
