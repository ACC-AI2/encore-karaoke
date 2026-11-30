export function NotConfigured() {
  return (
    <p className="ad-error" role="alert">
      Supabase isn&apos;t configured on the server: NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY
      is missing from .env.local.
    </p>
  );
}

/**
 * The server has no YouTube API key. It is optional: the catalogue can come from an
 * imported file (`pnpm worker --import-catalogue`), the household's own files and pasted
 * links (oEmbed, no key). Shown on the pages whose YouTube parts it switches off.
 */
export function YouTubeKeyNotice({ what }: { what: string }) {
  return (
    <p className="ad-warn" role="status" data-testid="youtube-key-notice">
      {what} needs a YouTube API key (optional). Set <code>YOUTUBE_API_KEY</code> in .env.local,
      then restart Encore and the worker. Without it, Encore plays the catalogue it has (an imported
      catalogue file, your own karaoke files) and songs added by pasting a link.
    </p>
  );
}
