import type { ButtonHTMLAttributes, ReactNode } from "react";

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

type Variant = "primary" | "secondary" | "danger" | "quiet";
type Size = "md" | "lg";

const VARIANTS: Record<Variant, string> = {
  primary: "bg-accent text-on-accent hover:brightness-110 active:brightness-95",
  secondary: "bg-raised text-ink border border-line hover:brightness-125",
  danger: "bg-danger text-on-danger hover:brightness-110",
  quiet:
    "bg-transparent text-ink underline underline-offset-4 decoration-2 hover:decoration-spotlight",
};

const SIZES: Record<Size, string> = {
  md: "min-h-11 px-4 text-base",
  lg: "min-h-14 px-6 text-lg",
};

/** Real buttons, 44px minimum, visible focus from the base layer. */
export function Button({
  variant = "primary",
  size = "md",
  className,
  busy,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: Size;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      {...rest}
      aria-busy={busy || undefined}
      className={cx(
        "inline-flex items-center justify-center gap-2 rounded-xl font-bold transition-[filter,transform] duration-150 active:scale-[0.98] disabled:opacity-50 disabled:active:scale-100",
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
    >
      {children}
    </button>
  );
}

/** A polite live region for "Added", "Removed" and errors. */
export function Notice({
  tone = "info",
  children,
  className,
}: {
  tone?: "info" | "error" | "success";
  children: ReactNode;
  className?: string;
}) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={cx(
        "rounded-xl border px-4 py-3 text-base",
        tone === "error" && "border-danger bg-surface text-ink",
        tone === "success" && "border-spotlight bg-surface text-ink",
        tone === "info" && "border-line bg-surface text-ink",
        className,
      )}
    >
      {tone === "error" && (
        <span aria-hidden="true" className="mr-2 font-bold text-danger">
          !
        </span>
      )}
      {children}
    </p>
  );
}
