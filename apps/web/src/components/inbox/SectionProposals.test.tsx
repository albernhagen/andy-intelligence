import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SectionProposalRow } from "@andy/contracts";
import { SectionProposalsWaiting } from "./SectionProposals";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, hash }: { children: string; to: string; hash?: string }) => (
    <a href={hash ? `${to}#${hash}` : to}>{children}</a>
  ),
}));

/** AI-1415: the project and its Autopilot log, for "Why you"; off unless a test turns it on. */
const autopilot = vi.hoisted(() => ({ on: false, actions: [] as unknown[] }));
vi.mock("@/lib/queries", () => ({
  useProjects: () => ({ data: [{ id: "ai", autopilot: autopilot.on, autoRefine: true }] }),
  useAutopilot: () => ({ data: { enabled: autopilot.on, actions: autopilot.actions } }),
}));

const at = "2026-12-14T00:00:00.000Z";
const row = (sections: SectionProposalRow["sections"]): SectionProposalRow => ({
  projectId: "ai",
  projectKey: "AI",
  projectName: "AI",
  sections,
  otherChanges: false,
  docsPrOpen: false,
  heldUntil: null,
  sendFailedAt: null,
  privateTextAt: null,
});

describe("SectionProposalsWaiting (AI-778, AI-1289)", () => {
  it("GivenProposalsOnBothPages_WhenRendered_ThenEachSectionLinksToItsPlaceOnItsPage", () => {
    render(
      <SectionProposalsWaiting
        rows={[
          row([
            { id: "architecture.data", reason: "Data model names a dropped store", at },
            { id: "product.users", reason: null, at },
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
        rows={[row([{ id: "architecture.data", reason: "Data model names a dropped store", at }])]}
        showProject={false}
      />,
    );
    const item = screen.getByRole("link", { name: "Data" }).closest("li");
    expect(item?.textContent).toBe("Data: Data model names a dropped store");
  });

  it("GivenAutopilotOn_WhenAFixIsOnAProductSection_ThenWhyYouSaysWhy", () => {
    autopilot.on = true;
    try {
      render(
        <SectionProposalsWaiting
          rows={[row([{ id: "product.users", reason: null, at }])]}
          showProject={false}
        />,
      );
      const why = document.querySelector("[data-why-you]");
      expect(why?.getAttribute("data-why-you")).toBe("product_section");
      expect(why?.textContent).toContain("Why you: A fix is on a Product section");
    } finally {
      autopilot.on = false;
    }
  });

  it("GivenAutopilotOff_WhenRendered_ThenNoWhyYouShows", () => {
    render(
      <SectionProposalsWaiting
        rows={[row([{ id: "product.users", reason: null, at }])]}
        showProject={false}
      />,
    );
    expect(document.querySelector("[data-why-you]")).toBeNull();
  });
});
