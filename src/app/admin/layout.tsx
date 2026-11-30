import type { Metadata } from "next";
import "./admin.css";

export const metadata: Metadata = {
  title: { default: "Encore admin", template: "%s – Encore admin" },
  robots: { index: false, follow: false },
};

export default function AdminLayout({ children }: LayoutProps<"/admin">) {
  return <div className="ad">{children}</div>;
}
