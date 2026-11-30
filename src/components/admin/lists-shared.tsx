/** Pieces shared by the song-list admin components (server- and client-safe). */

/** Most songs one list holds; the database refuses more (admin_add_to_song_list). */
export const MAX_LIST_SONGS = 500;

export interface ThemeOption {
  id: string;
  name: string;
}

export function themeName(themes: ThemeOption[], id: string | null): string | null {
  if (!id) return null;
  return themes.find((t) => t.id === id)?.name ?? id;
}

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString("en")} ${count === 1 ? one : many}`;

export function ListMarks({ published }: { published: boolean }) {
  return published ? (
    <span className="ad-mark ad-mark-ok" title="Guests and the host can browse it">
      Published
    </span>
  ) : (
    <span className="ad-mark ad-mark-neutral" title="Only you can see it">
      Draft
    </span>
  );
}
