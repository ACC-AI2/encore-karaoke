"use client";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import type { ActionResult } from "@/lib/admin/action";

export interface Flash {
  kind: "ok" | "error";
  text: string;
}

/**
 * Runs an admin server action and turns its result into data or a message. A signed
 * out or disabled admin goes to the sign-in page; one still on the default password,
 * to the Account page.
 */
export function useAdminAction() {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<Flash | null>(null);

  const run = useCallback(
    async <I, T>(
      label: string,
      action: (input: I) => Promise<ActionResult<T>>,
      input: I,
    ): Promise<T | null> => {
      setBusy(label);
      try {
        const r = await action(input);
        if (r.ok) return r.data;
        if (r.code === "signed_out" || r.code === "disabled") {
          router.push("/admin/login");
          return null;
        }
        if (r.code === "change_password") {
          router.push("/admin/account");
          return null;
        }
        setFlash({ kind: "error", text: r.error });
        return null;
      } catch {
        setFlash({ kind: "error", text: `${label} failed: the server didn't answer. Try again.` });
        return null;
      } finally {
        setBusy(null);
      }
    },
    [router],
  );

  return { run, busy, flash, setFlash };
}
