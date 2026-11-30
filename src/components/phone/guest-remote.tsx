"use client";

import { use } from "react";
import { browser } from "react-dom";
import { Remote } from "./remote";

/** /room/CODE: the guest remote. Browser only: identity lives in this tab's storage. */
export function GuestRemote({ code }: { code: string }) {
  use(browser("The remote depends on this phone's identity in browser storage."));
  return <Remote code={code} mode="guest" />;
}
