import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomClient, RoomListener } from "@/lib/room/types";

/**
 * Realtime budget: every device listening to reactions costs one message per
 * reaction, so only the TV listens. The phone remote, the wide guest screen
 * and the host console are all <Remote>: it must open the room without
 * onReaction.
 */
const opened: RoomListener[] = [];
const fakeClient = {
  open: vi.fn((_code: string, listener: RoomListener) => {
    opened.push(listener);
    return { actions: {} as never, close: () => {} };
  }),
} as unknown as RoomClient;

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {} }) }));
vi.mock("@/lib/room", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/room")>()),
  getRoomClient: () => fakeClient,
}));

describe("Remote (phone, wide guest, host console)", () => {
  beforeEach(() => {
    opened.length = 0;
  });

  for (const mode of ["guest", "host"] as const) {
    it(`opens the room without listening to reactions: ${mode}`, async () => {
      const { Remote } = await import("./remote");
      render(<Remote code="ABCD" mode={mode} />);
      expect(opened).toHaveLength(1);
      expect(opened[0]).not.toHaveProperty("onReaction");
      expect(opened[0].onSnapshot).toBeTypeOf("function");
    });
  }
});
