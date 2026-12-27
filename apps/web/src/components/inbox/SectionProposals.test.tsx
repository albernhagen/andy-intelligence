import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SectionProposalRow } from "@andy/contracts";
import { SectionProposalsWaiting } from "./SectionProposals";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, hash }: { children: React.ReactNode; to: string; hash?: string }) => (
    <a href={`${to}#${hash ?? ""}`}>{children}</a>
  ),
}));

const row = (
  sections: SectionProposalRow["sections"],
  fixes: SectionProposalRow["fixes"] = [],
): SectionProposalRow => ({
  projectId: "ai",
  projectKey: "AI",
  projectName: "AI",
  sections,
  fixes,
});

describe("SectionProposalsWaiting (AI-778, AI-1289)", () => {
  it("GivenFixesOnBothPages_WhenRendered_ThenEachSectionIsLinkedOnItsPage", () => {
    render(
      <SectionProposalsWaiting
        rows={[row(["architecture.data", "product.users"])]}
        showProject={false}
      />,
    );
    const hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/p/$projectId/architecture#data",
      "/p/$projectId/architecture#data",
      "/p/$projectId/product#users",
    ]);
  });

  it("GivenFixesWithReasons_WhenRendered_ThenEachReasonShowsBesideItsSection", () => {
    render(
      <SectionProposalsWaiting
        rows={[
          row(
            ["architecture.data"],
            [{ section: "architecture.data", reason: "Firestore collections list is outdated" }],
          ),
        ]}
        showProject={false}
      />,
    );
    expect(screen.getByText("1 proposed doc fix")).toBeTruthy();
    expect(screen.getByText(/Firestore collections list is outdated/)).toBeTruthy();
  });
});
