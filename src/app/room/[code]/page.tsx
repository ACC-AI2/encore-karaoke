import { Suspense } from "react";
import { GuestRemote } from "@/components/phone/guest-remote";

async function Room({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <GuestRemote code={code.toUpperCase()} />;
}

export default function GuestRoomPage({ params }: PageProps<"/room/[code]">) {
  return (
    <Suspense fallback={<main className="min-h-dvh bg-bg" aria-busy="true" />}>
      <Room params={params} />
    </Suspense>
  );
}
