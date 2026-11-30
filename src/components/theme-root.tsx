import type { CSSProperties, ReactNode } from "react";
import { ThemeBackground, ThemeOrnament } from "@/themes/animations";
import { themeStyle, type Theme } from "@/themes";

/**
 * Wraps a screen in a theme: palette and type tokens as CSS custom properties,
 * plus the theme's background animation and (on TV screens) its ornament.
 */
export function ThemeRoot({
  theme,
  decor = "background",
  className = "",
  children,
}: {
  theme: Theme;
  /** TV: background + ornament. Phones: background only, if the theme allows it there. */
  decor?: "full" | "background" | "none";
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={`theme-root ${className}`}
      style={themeStyle(theme) as CSSProperties}
      data-theme={theme.id}
    >
      {(decor === "full" || (decor === "background" && theme.animation.onPhones)) && (
        <ThemeBackground theme={theme} />
      )}
      {decor === "full" && <ThemeOrnament theme={theme} />}
      {children}
    </div>
  );
}
