/**
 * The "Screens allowed to play your files" card on Admin → Files, with the
 * server actions faked and this browser's session token injected.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrustedScreen } from "@/lib/library/trusted-screens";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh, replace: vi.fn() }),
}));
const actions = vi.hoisted(() => ({
  trustThisScreen: vi.fn(),
  checkThisScreen: vi.fn(),
  listTrustedScreens: vi.fn(),
  revokeTrustedScreen: vi.fn(),
}));
vi.mock("@/lib/admin/actions/screens", () => actions);
vi.mock("@/lib/admin/actions/auth", () => ({ logout: vi.fn() }));

const { TrustedScreensCard } = await import("./screens-card");

const TOKEN = "t".repeat(40);
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const scr = (userId: string, label: string, revokedAt: string | null = null): TrustedScreen => ({
  userId,
  label,
  createdAt: "2026-11-28T12:00:00Z",
  createdBy: "admin",
  revokedAt,
  updatedAt: "2026-11-28T12:00:00Z",
});

async function show(
  screens: Parameters<typeof TrustedScreensCard>[0]["screens"],
  token: string | null = TOKEN,
) {
  render(<TrustedScreensCard screens={screens} getToken={async () => token} />);
  await act(async () => {});
}
const thisScreen = () => screen.getByTestId("screens-this");

beforeEach(() => {
  for (const f of Object.values(actions)) f.mockReset();
  refresh.mockReset();
});

describe("TrustedScreensCard", () => {
  it("not migrated: says so, and offers nothing to press", async () => {
    await show({ state: "not_migrated" });
    expect(screen.getByTestId("screens-not-migrated")).toHaveTextContent("isn't applied yet");
    expect(screen.queryByRole("button", { name: "Allow this screen" })).toBeNull();
  });

  it("a browser with no Encore session yet: explains, and Allow is disabled", async () => {
    await show({ state: "ok", data: [] }, null);
    expect(thisScreen()).toHaveAttribute("data-state", "no-session");
    expect(thisScreen()).toHaveTextContent("Open the TV page on this screen first");
    expect(screen.getByRole("button", { name: "Allow this screen" })).toBeDisabled();
    expect(actions.checkThisScreen).not.toHaveBeenCalled();
  });

  it("not allowed yet: allow it with a name, then the sign-out reminder", async () => {
    actions.checkThisScreen.mockResolvedValue({
      ok: true,
      data: { userId: ME, trusted: false, label: null },
    });
    actions.trustThisScreen.mockResolvedValue({ ok: true, data: scr(ME, "Lounge TV") });
    await show({ state: "ok", data: [] });
    expect(actions.checkThisScreen).toHaveBeenCalledWith({ accessToken: TOKEN });
    expect(thisScreen()).toHaveAttribute("data-state", "not-allowed");
    const name = screen.getByLabelText("Name this screen");
    expect(name).toHaveValue("Living room TV");
    fireEvent.change(name, { target: { value: "Lounge TV" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Allow this screen" }));
    });
    expect(actions.trustThisScreen).toHaveBeenCalledWith({
      accessToken: TOKEN,
      label: "Lounge TV",
    });
    expect(thisScreen()).toHaveAttribute("data-state", "allowed");
    expect(thisScreen()).toHaveTextContent("This screen is allowed as “Lounge TV”");
    const reminder = screen.getByTestId("screens-sign-out");
    expect(reminder).toHaveTextContent("sign out of Admin now");
    expect(within(reminder).getByRole("button", { name: "Sign out of admin" })).toBeInTheDocument();
    expect(refresh).toHaveBeenCalled();
  });

  it("already allowed: says so, no form", async () => {
    actions.checkThisScreen.mockResolvedValue({
      ok: true,
      data: { userId: ME, trusted: true, label: "Living room TV" },
    });
    await show({ state: "ok", data: [scr(ME, "Living room TV")] });
    expect(thisScreen()).toHaveTextContent("allowed as “Living room TV”");
    expect(screen.queryByRole("button", { name: "Allow this screen" })).toBeNull();
    expect(screen.getByTestId(`screen-${ME}`)).toHaveTextContent("(this screen)");
  });

  it("lists allowed screens (not removed ones); Remove confirms and says what happens", async () => {
    actions.checkThisScreen.mockResolvedValue({
      ok: true,
      data: { userId: ME, trusted: true, label: "Living room TV" },
    });
    actions.revokeTrustedScreen.mockResolvedValue({ ok: true, data: { revoked: true } });
    await show({
      state: "ok",
      data: [
        scr(ME, "Living room TV"),
        scr(OTHER, "Bedroom"),
        scr("x", "Old", "2026-11-01T00:00:00Z"),
      ],
    });
    const list = screen.getByTestId("screens-list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list).not.toHaveTextContent("Old");
    fireEvent.click(screen.getByRole("button", { name: "Remove Bedroom" }));
    const confirm = screen.getByRole("group", { name: "Remove Bedroom?" });
    expect(confirm).toHaveTextContent(
      "waiting in its queue won’t play there: each is skipped when its turn comes",
    );
    expect(confirm).toHaveTextContent("A song already playing finishes");
    expect(actions.revokeTrustedScreen).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Yes, remove" }));
    });
    expect(actions.revokeTrustedScreen).toHaveBeenCalledWith({ userId: OTHER });
    expect(refresh).toHaveBeenCalled();
  });

  it("no screens yet, and a list that failed to load, are said plainly", async () => {
    actions.checkThisScreen.mockResolvedValue({
      ok: true,
      data: { userId: ME, trusted: false, label: null },
    });
    await show({ state: "ok", data: [] });
    expect(screen.getByTestId("screens-none")).toHaveTextContent("no screen can play your files");
  });

  it("a list error shows the message", async () => {
    actions.checkThisScreen.mockResolvedValue({
      ok: true,
      data: { userId: ME, trusted: false, label: null },
    });
    await show({ state: "error", message: "Supabase is down." });
    expect(screen.getByRole("alert")).toHaveTextContent("Supabase is down.");
  });
});
