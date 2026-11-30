/**
 * The Status page's warning for theme featured picks missing from the
 * catalogue. The backend supplies `featuredMissing` later; the page passes
 * nothing today, and nothing shows.
 */
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StatusReport } from "@/lib/admin/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/admin/actions/status", () => ({ endLiveRoom: vi.fn() }));

const { StatusView } = await import("./status-view");

const report: StatusReport = {
  usage: {
    day: "2026-11-28",
    units: 120,
    unitsBudget: 9000,
    unitsGoogleLimit: 10000,
    searches: 3,
    searchStop: 90,
    searchGoogleLimit: 100,
    resetsAt: "2026-11-29T15:00:00Z",
  },
  worker: {
    name: "encore-worker",
    pm2: "running",
    pid: 4242,
    logUpdatedAt: null,
    lastLines: [],
    lastCatalogueWrite: null,
  },
  totals: {
    videos: 9000,
    playable: 8800,
    hidden: 12,
    locked: 4,
    manual: 2,
    channels: 6,
    syncedChannels: 5,
  },
  rooms: [],
};
const NOW = "2026-11-29T12:00:00.000Z";

describe("StatusView: featured picks missing from the catalogue", () => {
  it("shows nothing when not given, null, empty, or every theme is complete", () => {
    const { rerender } = render(<StatusView report={report} now={NOW} />);
    expect(screen.queryByTestId("featured-missing")).toBeNull();
    rerender(<StatusView report={report} featuredMissing={null} now={NOW} />);
    expect(screen.queryByTestId("featured-missing")).toBeNull();
    rerender(<StatusView report={report} featuredMissing={[]} now={NOW} />);
    expect(screen.queryByTestId("featured-missing")).toBeNull();
    rerender(
      <StatusView
        report={report}
        featuredMissing={[{ themeId: "classic", themeName: "Stage", videoIds: [] }]}
        now={NOW}
      />,
    );
    expect(screen.queryByTestId("featured-missing")).toBeNull();
  });

  it("names each theme with missing ids, and the ids", () => {
    render(
      <StatusView
        report={report}
        featuredMissing={[
          {
            themeId: "christmas",
            themeName: "Christmas",
            videoIds: ["JRNs1yGfbsU", "aaaaaaaaaaa"],
          },
          { themeId: "classic", themeName: "Stage", videoIds: [] },
          { themeId: "new-year", themeName: "New Year", videoIds: ["file:abc123"] },
        ]}
        now={NOW}
      />,
    );
    const panel = screen.getByTestId("featured-missing");
    expect(
      within(panel).getByRole("heading", { name: "Theme picks missing from the catalogue" }),
    ).toBeVisible();
    expect(panel).toHaveTextContent("3 featured songs in 2 themes aren't in the catalogue");
    const items = within(panel).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent(
      "Christmas (christmas, 2 missing): JRNs1yGfbsU, aaaaaaaaaaa",
    );
    expect(items[1]).toHaveTextContent("New Year (new-year, 1 missing): file:abc123");
    expect(panel.querySelector("[data-theme=classic]")).toBeNull();
  });

  it("reads in the singular for one id", () => {
    render(
      <StatusView
        report={report}
        featuredMissing={[{ themeId: "christmas", themeName: "Christmas", videoIds: ["x"] }]}
        now={NOW}
      />,
    );
    expect(screen.getByTestId("featured-missing")).toHaveTextContent(
      "One featured song in one theme isn't in the catalogue",
    );
  });
});

describe("StatusView: the worker line", () => {
  const withWorker = (worker: Partial<typeof report.worker>) => ({
    ...report,
    worker: { ...report.worker, pid: null, ...worker },
  });

  it("says the state is unknown, not 'not running', when PM2 isn't used here", () => {
    render(<StatusView report={withWorker({ pm2: "no_pm2" })} now={NOW} />);
    expect(screen.getByTestId("worker-state")).toHaveTextContent(
      /^Worker status unknown: not run under PM2/,
    );
  });

  it("names the configured process when PM2 has no such process", () => {
    render(
      <StatusView
        report={withWorker({ pm2: "not_registered", name: "karaoke-worker" })}
        now={NOW}
      />,
    );
    expect(screen.getByTestId("worker-state")).toHaveTextContent(
      "there is no karaoke-worker process in PM2 on this computer",
    );
  });
});
