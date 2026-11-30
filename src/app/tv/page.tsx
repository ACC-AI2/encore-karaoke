import { Suspense } from "react";
import { TvStart } from "@/components/tv/tv-start";

export default function TvPage() {
  return (
    <Suspense fallback={<main className="tv-scale bg-bg" aria-busy="true" />}>
      <TvStart />
    </Suspense>
  );
}
