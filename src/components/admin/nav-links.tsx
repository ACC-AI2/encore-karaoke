"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/admin", label: "Library" },
  { href: "/admin/lists", label: "Lists" },
  { href: "/admin/duplicates", label: "Duplicates" },
  { href: "/admin/reports", label: "Reports" },
  { href: "/admin/add", label: "Add songs" },
  { href: "/admin/channels", label: "Channels" },
  { href: "/admin/files", label: "Files" },
  { href: "/admin/playback", label: "Playback" },
  { href: "/admin/rooms", label: "Rooms" },
  { href: "/admin/status", label: "Status" },
] as const;

/** `openReports`: videos with open song reports (no badge at zero or when unknown). */
export function NavLinks({ openReports = 0 }: { openReports?: number }) {
  const path = usePathname();
  return (
    <nav className="ad-nav" aria-label="Admin">
      {LINKS.map((l) => (
        <Link
          key={l.href}
          href={l.href}
          aria-current={
            path === l.href || (l.href !== "/admin" && path.startsWith(`${l.href}/`))
              ? "page"
              : undefined
          }
        >
          {l.label}
          {l.href === "/admin/reports" && openReports > 0 && (
            <span className="ad-nav-badge">
              <span className="ad-visually-hidden">, </span>
              {openReports > 99 ? "99+" : openReports}
              <span className="ad-visually-hidden"> open</span>
            </span>
          )}
        </Link>
      ))}
    </nav>
  );
}
