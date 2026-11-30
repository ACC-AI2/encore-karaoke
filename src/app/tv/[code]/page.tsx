import { Suspense } from "react";
import { TvScreen } from "@/components/tv/tv-room";

async function Room({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <TvScreen code={code.toUpperCase()} />;
}

export default function TvRoomPage({ params }: PageProps<"/tv/[code]">) {
  return (
    <Suspense fallback={<main className="tv-scale bg-bg" aria-busy="true" />}>
      <Room params={params} />
    </Suspense>
  );
}
