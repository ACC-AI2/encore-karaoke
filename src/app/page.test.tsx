import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import Home from "@/app/page";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

describe("home page", () => {
  it("offers starting a party on this screen", () => {
    render(<Home />);
    expect(screen.getByRole("heading", { level: 1, name: "Encore" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Start a party on this screen" })).toHaveAttribute(
      "href",
      "/tv",
    );
  });

  it("joins with a four-letter code, cleaned up", async () => {
    render(<Home />);
    const input = screen.getByLabelText("Join a party");
    await userEvent.type(input, "ab-c1d9");
    expect(input).toHaveValue("ABCD");
    await userEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(push).toHaveBeenCalledWith("/join/ABCD");
  });

  it("explains a short code instead of navigating", async () => {
    push.mockClear();
    render(<Home />);
    await userEvent.type(screen.getByLabelText("Join a party"), "ab");
    await userEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByText("Room codes are four letters, shown on the TV.")).toBeInTheDocument();
  });
});
