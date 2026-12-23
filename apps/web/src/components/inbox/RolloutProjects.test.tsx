import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { InboxRollout } from "@andy/domain";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
    hash,
  }: {
    children: unknown;
    to: string;
    params: { projectId: string };
    hash: string;
  }) => <a href={`${to.replace("$projectId", params.projectId)}#${hash}`}>{children as string}</a>,
}));
vi.mock("@/components/TicketKey", () => ({
  TicketKey: ({ ticketKey }: { ticketKey: string }) => <span>{ticketKey}</span>,
}));

const { RolloutProjects } = await import("./InboxTicketCard");

const rollout: InboxRollout = {
  kind: "version",
  key: "version:settings",
  title: "Platform GitHub settings not applied",
  projects: [
    {
      projectId: "ops",
      ticketId: "t1",
      ticketKey: "OPS-1",
      cause: "Settings failed",
      group: "act",
    },
    { projectId: "medi", ticketId: "t2", ticketKey: null, cause: "Ruleset refused", group: "act" },
  ],
};

describe("RolloutProjects (AI-1058)", () => {
  it("GivenARolloutRow_WhenRendered_ThenEachProjectShowsItsNameTicketWhyAndPlatformFilesLink", () => {
    render(<RolloutProjects rollout={rollout} names={{ ops: "Ops" }} />);
    expect(screen.getByText(/2 projects need you/)).toBeTruthy();
    const items = within(
      screen.getByRole("list", { name: "Platform GitHub settings not applied projects" }),
    ).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    const [ops, medi] = items;
    expect(within(ops!).getByText("Ops")).toBeTruthy();
    expect(within(ops!).getByText("OPS-1")).toBeTruthy();
    expect(within(ops!).getByText("Settings failed")).toBeTruthy();
    expect(within(ops!).getByRole("link", { name: "Platform files" }).getAttribute("href")).toBe(
      "/p/ops/settings#baseline",
    );
    // No name known: the project id; no ticket key: none shown.
    expect(within(medi!).getByText("medi")).toBeTruthy();
    expect(within(medi!).queryByText(/MEDI-/)).toBeNull();
    expect(within(medi!).getByText("Ruleset refused")).toBeTruthy();
  });

  it("GivenNoRollout_WhenRendered_ThenNothingShows", () => {
    const { container } = render(<RolloutProjects rollout={undefined} names={undefined} />);
    expect(container.innerHTML).toBe("");
  });
});
