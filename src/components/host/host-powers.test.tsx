import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hostKeyHash, loadHostKey, saveHostKey } from "@/lib/room/device";
import { RoomError, type Participant, type RoomActions, type RoomSnapshot } from "@/lib/room/types";
import { HostLink } from "./invite-panel";
import { LAST_HOST_TEXT, PeoplePanel } from "./people-panel";

const person = (id: string, displayName: string, role: Participant["role"]): Participant => ({
  id,
  roomId: "r",
  userId: id,
  displayName,
  avatar: "mic",
  colour: "#ffffff",
  role,
});

const tv = person("tv", "TV", "tv");
const ploy = person("ploy", "Ploy", "host");
const mai = person("mai", "Mai", "host");
const nok = person("nok", "Nok", "guest");

function snap(me: Participant, participants = [tv, ploy, mai, nok]): RoomSnapshot {
  return {
    room: {
      id: "r",
      code: "ABCD",
      themeId: "classic",
      status: "open",
      locked: false,
      currentItemId: null,
      playback: "idle",
      restartNonce: 0,
      hostKeyRotatedAt: null,
    },
    me,
    participants,
    queue: [],
    history: [],
  } as RoomSnapshot;
}

function fakeActions(over: Partial<RoomActions> = {}) {
  return {
    demoteHost: vi.fn(async () => {}),
    rotateHostKey: vi.fn(async () => ({ hostKey: "new-key-2" })),
    removeParticipant: vi.fn(async () => {}),
    ...over,
  } as unknown as RoomActions & {
    demoteHost: ReturnType<typeof vi.fn>;
    rotateHostKey: ReturnType<typeof vi.fn>;
  };
}

const rowOf = (name: string) =>
  screen.getAllByTestId("person").find((li) => li.textContent?.includes(name))!;

beforeEach(() => localStorage.clear());

describe("PeoplePanel: host powers", () => {
  it("the TV can take another host's powers away (asked first)", async () => {
    const user = userEvent.setup();
    const actions = fakeActions();
    const show = vi.fn();
    render(<PeoplePanel snapshot={snap(tv)} actions={actions} show={show} />);
    // Hosts get the action, guests don't.
    expect(screen.getAllByRole("button", { name: /Remove host powers/ })).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Remove host powers from Mai" }));
    expect(screen.getByTestId("demote-confirm")).toHaveTextContent(
      "old host QR and link stop working",
    );
    expect(actions.demoteHost).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Yes, remove powers" }));
    expect(actions.demoteHost).toHaveBeenCalledWith("mai");
    await waitFor(() =>
      expect(show).toHaveBeenCalledWith(expect.stringMatching(/Mai isn't a host/)),
    );
    expect(screen.queryByTestId("demote-confirm")).toBeNull();
  });

  it("a host can't take another host's powers, only stop being one", () => {
    render(<PeoplePanel snapshot={snap(ploy)} actions={fakeActions()} show={() => {}} />);
    expect(screen.queryByRole("button", { name: /Remove host powers/ })).toBeNull();
    expect(rowOf("Ploy")).toContainElement(
      screen.getByRole("button", { name: "Stop being a host" }),
    );
    expect(screen.getAllByTestId("demote-host")).toHaveLength(1);
  });

  it("the TV can remove a host from the party; the confirm says the host code changes", async () => {
    const user = userEvent.setup();
    const actions = fakeActions();
    const show = vi.fn();
    render(<PeoplePanel snapshot={snap(tv)} actions={actions} show={show} />);
    for (const name of ["Ploy", "Mai", "Nok"])
      expect(screen.getByRole("button", { name: `Remove ${name} from the party` })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Remove Mai from the party" }));
    const confirm = screen.getByRole("group", { name: "Confirm removing Mai" });
    expect(confirm).toHaveTextContent("Remove Mai from the party?");
    expect(confirm).toHaveTextContent(
      "The host code changes too, so the old host QR and link stop working.",
    );
    expect(actions.removeParticipant).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    expect(actions.removeParticipant).toHaveBeenCalledWith("mai");
    await waitFor(() =>
      expect(show).toHaveBeenCalledWith(
        "Removed Mai from the party. The TV's host QR has a new code.",
      ),
    );
  });

  it("the same in the console (with Add a song), and a guest's confirm doesn't mention the code", async () => {
    const user = userEvent.setup();
    render(
      <PeoplePanel
        snapshot={snap(tv)}
        actions={fakeActions()}
        show={() => {}}
        onAddFor={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Remove Ploy from the party" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Remove Nok from the party" }));
    expect(screen.getByRole("group", { name: "Confirm removing Nok" })).not.toHaveTextContent(
      "host code",
    );
  });

  it("a host can't remove another host (only guests)", () => {
    render(<PeoplePanel snapshot={snap(ploy)} actions={fakeActions()} show={() => {}} />);
    expect(screen.queryByRole("button", { name: "Remove Mai from the party" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove Ploy from the party" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove Nok from the party" })).toBeVisible();
  });

  it("a guest row never offers host powers", () => {
    render(<PeoplePanel snapshot={snap(tv)} actions={fakeActions()} show={() => {}} />);
    expect(rowOf("Nok").querySelector("[data-testid=demote-host]")).toBeNull();
  });

  it("stopping being a host forgets this device's dead host key", async () => {
    const user = userEvent.setup();
    saveHostKey("ABCD", "old-key");
    const actions = fakeActions();
    render(<PeoplePanel snapshot={snap(ploy)} actions={actions} show={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Stop being a host" }));
    await user.click(screen.getByRole("button", { name: "Yes, stop hosting" }));
    expect(actions.demoteHost).toHaveBeenCalledWith("ploy");
    await waitFor(() => expect(loadHostKey("ABCD")).toBeNull());
  });

  it("the last host is told plainly when the server refuses", async () => {
    const user = userEvent.setup();
    const show = vi.fn();
    const actions = fakeActions({
      demoteHost: vi.fn(async () => {
        throw new RoomError("not_allowed");
      }),
    });
    render(<PeoplePanel snapshot={snap(ploy, [tv, ploy, nok])} actions={actions} show={show} />);
    await user.click(screen.getByRole("button", { name: "Stop being a host" }));
    await user.click(screen.getByRole("button", { name: "Yes, stop hosting" }));
    expect(await screen.findByTestId("demote-refused")).toHaveTextContent(LAST_HOST_TEXT);
    expect(show).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Yes, stop hosting" })).toBeDisabled();
  });
});

describe("HostLink: New host code", () => {
  const hostUrl = (key: string) => `${window.location.origin}/host/ABCD${hostKeyHash(key)}`;

  it("asks first, then shows the new host link and keeps it on this device", async () => {
    const user = userEvent.setup();
    saveHostKey("ABCD", "old-key");
    const actions = fakeActions();
    const show = vi.fn();
    render(<HostLink snapshot={snap(ploy)} actions={actions} show={show} />);
    expect(screen.getByLabelText("Host link")).toHaveValue(hostUrl("old-key"));

    await user.click(screen.getByRole("button", { name: "New host code" }));
    expect(screen.getByTestId("new-host-code-confirm")).toHaveTextContent(
      "The old host QR and link stop working.",
    );
    // A host's phone is told the TV elsewhere won't follow.
    expect(screen.getByTestId("new-host-code-confirm")).toHaveTextContent(/TV/);
    await user.click(screen.getByRole("button", { name: "Keep this one" }));
    expect(actions.rotateHostKey).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "New host code" }));
    await user.click(screen.getByRole("button", { name: "Yes, new code" }));
    expect(actions.rotateHostKey).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByLabelText("Host link")).toHaveValue(hostUrl("new-key-2")),
    );
    expect(loadHostKey("ABCD")).toBe("new-key-2");
    expect(screen.getByTestId("new-host-code-made")).toBeInTheDocument();
    expect(show).toHaveBeenCalledWith(expect.stringMatching(/old host QR and link no longer work/));
  });

  it("a device without the code can make one", async () => {
    const user = userEvent.setup();
    render(<HostLink snapshot={snap(tv)} actions={fakeActions()} show={() => {}} />);
    expect(screen.queryByLabelText("Host link")).toBeNull();
    await user.click(screen.getByRole("button", { name: "New host code" }));
    await user.click(screen.getByRole("button", { name: "Yes, new code" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Host link")).toHaveValue(hostUrl("new-key-2")),
    );
  });

  it("says what went wrong and keeps the old link when the server refuses", async () => {
    const user = userEvent.setup();
    saveHostKey("ABCD", "old-key");
    const show = vi.fn();
    const actions = fakeActions({
      rotateHostKey: vi.fn(async () => {
        throw new RoomError("not_allowed");
      }),
    });
    render(<HostLink snapshot={snap(ploy)} actions={actions} show={show} />);
    await user.click(screen.getByRole("button", { name: "New host code" }));
    await user.click(screen.getByRole("button", { name: "Yes, new code" }));
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.any(String), "error"));
    expect(loadHostKey("ABCD")).toBe("old-key");
  });
});
