import { Suspense } from "react";
import { JoinScreen } from "@/components/phone/join-screen";

export default function JoinPage() {
  return (
    <Suspense fallback={<main className="min-h-dvh bg-bg" aria-busy="true" />}>
      <JoinScreen />
    </Suspense>
  );
}
