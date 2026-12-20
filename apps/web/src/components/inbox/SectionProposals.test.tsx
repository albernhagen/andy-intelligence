import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SectionProposalRow } from "@andy/contracts";
import { SectionProposalsWaiting } from "./SectionProposals";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: string; to: string }) => <a href={to}>{children}</a>,
}));

const row = (sections: SectionProposalRow["sections"]): SectionProposalRow => ({
  projectId: "ai",
  projectKey: "AI",
  projectName: "AI",
  sections,
});

describe("SectionProposalsWaiting (AI-778)", () => {
  it("GivenProposalsOnBothPages_WhenRendered_ThenEachPageIsLinked", () => {
    render(
      <SectionProposalsWaiting
        rows={[row(["architecture.data", "product.users"])]}
        showProject={false}
      />,
    );
    const hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/p/$projectId/architecture", "/p/$projectId/product"]);
  });

  it("GivenProposalsOnOnePage_WhenRendered_ThenOneLinkPointsAtThatPage", () => {
    render(<SectionProposalsWaiting rows={[row(["architecture.data"])]} showProject={false} />);
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
      "/p/$projectId/architecture",
    ]);
  });
});
