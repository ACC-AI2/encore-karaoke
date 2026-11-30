import type { Metadata, Viewport } from "next";
import {
  Anuphan,
  Atkinson_Hyperlegible_Next,
  Big_Shoulders,
  Bodoni_Moda,
  Young_Serif,
} from "next/font/google";
import { BackendGate } from "@/components/backend-gate";
import "./globals.css";

// Body: Atkinson Hyperlegible Next (built for legibility: sofa distance,
// grandparents' eyes); Anuphan carries Thai everywhere. Display faces are
// chosen per theme: marquee (Big Shoulders), storybook (Young Serif), deco (Bodoni Moda).
const body = Atkinson_Hyperlegible_Next({
  subsets: ["latin", "latin-ext"],
  variable: "--font-atkinson",
  display: "swap",
  adjustFontFallback: false, // Next has no metrics for it; avoids a warning per request
});
const thai = Anuphan({
  subsets: ["thai", "latin"],
  variable: "--font-anuphan",
  display: "swap",
});
const marquee = Big_Shoulders({
  subsets: ["latin", "latin-ext"],
  variable: "--font-marquee",
  display: "swap",
  adjustFontFallback: false,
});
const storybook = Young_Serif({
  subsets: ["latin", "latin-ext"],
  weight: "400",
  variable: "--font-storybook",
  display: "swap",
});
const deco = Bodoni_Moda({
  subsets: ["latin", "latin-ext"],
  variable: "--font-deco",
  display: "swap",
  axes: ["opsz"],
});

export const metadata: Metadata = {
  title: "Encore",
  description: "Home karaoke: the TV plays, every phone is the remote.",
};

export const viewport: Viewport = {
  themeColor: "#1E1636",
  colorScheme: "dark",
  viewportFit: "cover",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${body.variable} ${thai.variable} ${marquee.variable} ${storybook.variable} ${deco.variable}`}
    >
      <body>
        <BackendGate>{children}</BackendGate>
      </body>
    </html>
  );
}
