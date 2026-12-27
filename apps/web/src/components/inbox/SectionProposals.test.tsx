import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SectionProposalRow } from "@andy/contracts";
import { SectionProposalsWaiting } from "./SectionProposals";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, hash }: { children: string; to: string; hash?: string }) => (
    <a href={hash ? `${to}#${hash}` : to}>{children}</a>
  ),
}));

const row = (sections: SectionProposalRow["sections"]): SectionProposalRow => ({
  projectId: "ai",
  projectKey: "AI",
  projectName: "AI",
  sections,
});

describe("SectionProposalsWaiting (AI-778, AI-1289)", () => {
  it("GivenProposalsOnBothPages_WhenRendered_ThenEachSectionLinksToItsPlaceOnItsPage", () => {
    render(
      <SectionProposalsWaiting
        rows={[
          row([
            { id: "architecture.data", reason: "Data model names a dropped store" },
            { id: "product.users", reason: null },
          ]),
        ]}
        showProject={false}
      />,
    );
    const hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/p/$projectId/architecture",
      "/p/$projectId/architecture#data",
      "/p/$projectId/product#users",
    ]);
  });

  it("GivenAFixWithAReason_WhenRendered_ThenTheSectionAndItsReasonShow", () => {
    render(
      <SectionProposalsWaiting
        rows={[row([{ id: "architecture.data", reason: "Data model names a dropped store" }])]}
        showProject={false}
      />,
    );
    const item = screen.getByRole("link", { name: "Data" }).closest("li");
    expect(item?.textContent).toBe("Data: Data model names a dropped store");
  });
});
