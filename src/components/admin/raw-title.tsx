/**
 * The raw YouTube title with the parse marked on it: the artist underlined in teal,
 * the song in plum, everything the parser dropped left faint. A wrong split, or a
 * field the parser couldn't find in the title, is visible at a glance.
 */
export interface Segment {
  text: string;
  kind: "artist" | "song" | null;
}

function findSpan(hay: string, needle: string | null, from = 0): [number, number] | null {
  if (!needle) return null;
  const i = hay.toLocaleLowerCase().indexOf(needle.trim().toLocaleLowerCase(), from);
  return i < 0 || !needle.trim() ? null : [i, i + needle.trim().length];
}

export function parseSegments(raw: string, artist: string | null, song: string): Segment[] {
  const a = findSpan(raw, artist);
  let s = findSpan(raw, song);
  // The song inside the artist span (or the reverse): look again after the artist.
  if (a && s && s[0] < a[1] && s[1] > a[0]) s = findSpan(raw, song, a[1]);
  const spans = [
    ...(a ? [{ at: a, kind: "artist" as const }] : []),
    ...(s ? [{ at: s, kind: "song" as const }] : []),
  ].sort((x, y) => x.at[0] - y.at[0]);
  const out: Segment[] = [];
  let pos = 0;
  for (const sp of spans) {
    if (sp.at[0] < pos) continue;
    if (sp.at[0] > pos) out.push({ text: raw.slice(pos, sp.at[0]), kind: null });
    out.push({ text: raw.slice(sp.at[0], sp.at[1]), kind: sp.kind });
    pos = sp.at[1];
  }
  if (pos < raw.length) out.push({ text: raw.slice(pos), kind: null });
  return out;
}

export function RawTitle({
  raw,
  artist,
  song,
}: {
  raw: string;
  artist: string | null;
  song: string;
}) {
  return (
    <span className="ad-raw" title={raw}>
      {parseSegments(raw, artist, song).map((seg, i) =>
        seg.kind ? (
          <span key={i} className={seg.kind === "artist" ? "hl-artist" : "hl-song"}>
            {seg.text}
          </span>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </span>
  );
}
