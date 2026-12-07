import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DependencyAlert, DependencyAlertGroup } from "@andy/contracts";
import { groupDependencyAlerts } from "@andy/domain";
import { AlertGroupDetail, bumpLine } from "./DependencyAlerts";

/** AI-518: an alert group's bump: its ticket link, why none started, and Start bump. */

const alert: DependencyAlert = {
  projectId: "medi",
  repo: "albernhagen/medi",
  number: 3,
  url: "https://github.com/albernhagen/medi/security/dependabot/3",
  severity: "critical",
  packageName: "undici",
  ecosystem: "npm",
  manifestPath: "pnpm-lock.yaml",
  advisoryId: "GHSA-aaaa-bbbb-cccc",
  cveId: null,
  summary: "Request smuggling",
  patchedVersion: "7.1.2",
  headline: "Critical security alert on undici: Request smuggling",
  nextStep: "Bump it.",
};
const [base] = groupDependencyAlerts([alert]) as [DependencyAlertGroup];

const start = vi.hoisted(() => {
  const mutation: {
    mutate: (id: string) => void;
    isPending: boolean;
    isError: boolean;
    isSuccess: boolean;
    error: Error | null;
  } = { mutate: vi.fn(), isPending: false, isError: false, isSuccess: false, error: null };
  return mutation;
});
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params }: { children: unknown; params: { ticketRef: string } }) => (
    <a href={`/t/${params.ticketRef}`}>{children as string}</a>
  ),
}));
vi.mock("@/lib/queries", () => ({ useStartBump: () => start }));

describe("AlertGroupDetail bump (AI-518)", () => {
  it("GivenAnAutomaticBump_WhenShown_ThenItLinksTheTicketAndOffersNoButton", () => {
    const g: DependencyAlertGroup = {
      ...base,
      bump: {
        ticketKey: "MEDI-4",
        stage: "in_progress",
        open: true,
        fixVersion: "7.1.2",
        startedBy: "auto",
        at: "2026-12-04T10:00:00.000Z",
      },
    };
    render(<AlertGroupDetail group={g} alerts={[alert]} />);
    expect(screen.getByRole("link", { name: "MEDI-4" }).getAttribute("href")).toBe("/t/MEDI-4");
    expect(screen.getByText(/Bump started on its own/).textContent).toContain(
      "(in progress, to 7.1.2)",
    );
    expect(screen.queryByRole("button", { name: /Start bump/ })).toBeNull();
    expect(bumpLine(g)).toBe("MEDI-4 in progress");
  });

  it("GivenTheCapIsReached_WhenStartBumpIsClicked_ThenItStartsThatGroup", () => {
    const g: DependencyAlertGroup = {
      ...base,
      bumpNote: "This project's cap of 3 automatic bumps in 24 hours is reached.",
      canStartBump: true,
    };
    render(<AlertGroupDetail group={g} alerts={[alert]} />);
    expect(screen.getByText(/cap of 3 automatic bumps/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start bump to 7.1.2" }));
    expect(start.mutate).toHaveBeenCalledWith(g.id);
    expect(bumpLine(g)).toBeNull();
  });

  it("GivenStartWasRefused_WhenShown_ThenTheReasonShows", () => {
    start.isError = true;
    start.error = new Error("MEDI-4 already bumps undici");
    render(<AlertGroupDetail group={{ ...base, canStartBump: true }} alerts={[alert]} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Not started: /);
  });

  it("GivenMainsImageScanFindings_WhenShown_ThenTheyNameTheScanAndLinkItsRun", () => {
    const run = "https://github.com/albernhagen/medi/actions/runs/9";
    const finding: DependencyAlert = {
      ...alert,
      number: 1,
      url: run,
      packageName: "openssl",
      ecosystem: "debian",
      advisoryId: "CVE-2026-1",
      cveId: "CVE-2026-1",
      source: "image-scan",
    };
    const [g] = groupDependencyAlerts([finding]) as [DependencyAlertGroup];
    render(<AlertGroupDetail group={g} alerts={[finding]} />);
    expect(screen.getByText("Image scan finding on main")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Open main's image scan run on GitHub" })
        .getAttribute("href"),
    ).toBe(run);
    expect(screen.getByRole("link", { name: "CVE-2026-1" })).toBeTruthy();
  });
});
