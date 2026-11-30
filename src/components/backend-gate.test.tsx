import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { roomClientKind } from "@/lib/room";
import { BackendGate } from "./backend-gate";

let path = "/";
vi.mock("next/navigation", () => ({ usePathname: () => path }));

describe("roomClientKind", () => {
  it("honours the explicit mock flag everywhere", () => {
    expect(roomClientKind("mock", true, true)).toBe("mock");
    expect(roomClientKind("mock", false, true)).toBe("mock");
  });
  it("falls back to the mock in development only", () => {
    expect(roomClientKind(undefined, false, false)).toBe("mock");
    expect(roomClientKind(undefined, false, true)).toBe("unconfigured");
  });
  it("uses Supabase when configured", () => {
    expect(roomClientKind(undefined, true, true)).toBe("supabase");
  });
});

describe("BackendGate", () => {
  it("shows a full-page notice on party pages when unconfigured", () => {
    path = "/tv";
    render(
      <BackendGate kind="unconfigured">
        <p>party</p>
      </BackendGate>,
    );
    expect(screen.getByRole("heading", { name: "Encore isn’t set up yet" })).toBeInTheDocument();
    expect(screen.queryByText("party")).toBeNull();
  });
  it("lets admin pages and configured builds through", () => {
    path = "/admin/library";
    render(
      <BackendGate kind="unconfigured">
        <p>admin</p>
      </BackendGate>,
    );
    expect(screen.getByText("admin")).toBeInTheDocument();
    path = "/tv";
    render(
      <BackendGate kind="supabase">
        <p>party</p>
      </BackendGate>,
    );
    expect(screen.getByText("party")).toBeInTheDocument();
  });
});
