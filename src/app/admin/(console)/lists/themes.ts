import { THEMES } from "@/themes";
import type { ThemeOption } from "@/components/admin/lists-shared";

/** The themes a list can be tied to, for the pickers (ids from src/themes). */
export const THEME_OPTIONS: ThemeOption[] = THEMES.map((t) => ({ id: t.id, name: t.name }));
