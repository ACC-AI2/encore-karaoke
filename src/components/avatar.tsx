import { avatarFor } from "@/themes/avatars";
import { cx } from "./ui";

/** Avatar glyph in a ring of the person's colour. The name always appears beside it. */
export function Avatar({
  avatar,
  colour,
  size = "md",
  className,
  label,
}: {
  avatar: string;
  colour: string;
  size?: "sm" | "md" | "lg" | "xl";
  className?: string;
  /** Pass to announce the avatar; omit when the name is right beside it. */
  label?: string;
}) {
  const a = avatarFor(avatar);
  const sizes = {
    sm: "size-8 text-lg border-2",
    md: "size-11 text-2xl border-[3px]",
    lg: "size-16 text-4xl border-4",
    // em of its own (enlarged) font: 4em glyph in a 1.8x circle.
    xl: "size-[1.8em] text-[4em] border-[0.05em]",
  } as const;
  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label ? `${label}: ${a.label}` : undefined}
      aria-hidden={label ? undefined : true}
      className={cx(
        "inline-grid shrink-0 place-items-center rounded-full bg-raised leading-none",
        sizes[size],
        className,
      )}
      style={{ borderColor: colour }}
    >
      <span aria-hidden="true">{a.glyph}</span>
    </span>
  );
}
