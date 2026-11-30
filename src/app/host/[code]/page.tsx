import { Suspense } from "react";
import { HostScreen } from "@/components/phone/host-screen";

async function Host({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <HostScreen code={code.toUpperCase()} />;
}

export default function HostRoomPage({ params }: PageProps<"/host/[code]">) {
  return (
    <Suspense fallback={<main className="min-h-dvh bg-bg" aria-busy="true" />}>
      <Host params={params} />
    </Suspense>
  );
}
