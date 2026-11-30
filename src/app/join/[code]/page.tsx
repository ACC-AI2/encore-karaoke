import { Suspense } from "react";
import { JoinScreen } from "@/components/phone/join-screen";

async function Join({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <JoinScreen code={code.toUpperCase().slice(0, 4)} />;
}

export default function JoinRoomPage({ params }: PageProps<"/join/[code]">) {
  return (
    <Suspense fallback={<main className="min-h-dvh bg-bg" aria-busy="true" />}>
      <Join params={params} />
    </Suspense>
  );
}
