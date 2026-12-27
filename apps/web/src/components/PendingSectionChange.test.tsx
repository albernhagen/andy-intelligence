import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SectionView } from "@andy/contracts";
import { PendingSectionChange } from "./PendingSectionChange";

type WithPending = SectionView & { pending: NonNullable<SectionView["pending"]> };

const section = (over: Partial<WithPending> = {}, pending: Partial<WithPending["pending"]> = {}) =>
  ({
    id: "product.users",
    title: "Users",
    path: "docs/product/brief.md#users",
    kind: "heading",
    state: "present",
    markdown: "Hikers.\nRunners.",
    entries: null,
    truncated: false,
    lastConfirmed: null,
    pending: {
      sectionId: "product.users",
      path: "docs/product/brief.md#users",
      markdown: "Hikers.\nClimbers.",
      source: "review",
      at: "2026-12-27T00:00:00.000Z",
      base: "Hikers.\nRunners.",
      reason: "Users list misses climbers",
      ...pending,
    },
    ...over,
  }) satisfies WithPending;

const fold = (children: React.ReactNode) => <div>{children}</div>;

describe("PendingSectionChange (AI-1289)", () => {
  it("GivenAReviewFix_WhenShown_ThenItSaysWhyAndShowsTheLineDiff", () => {
    render(<PendingSectionChange section={section()} fold={fold} />);
    expect(screen.getByText("Users list misses climbers")).toBeTruthy();
    expect(screen.getByText("1 line added, 1 removed")).toBeTruthy();
    const diff = screen.getByRole("list", { name: "Changes to Users" });
    expect(diff.textContent).toContain("Runners.");
    expect(diff.textContent).toContain("Climbers.");
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("GivenTheDiff_WhenShowFullTextIsPressed_ThenTheNewTextShows", () => {
    render(<PendingSectionChange section={section()} fold={fold} />);
    fireEvent.click(screen.getByRole("button", { name: "Show full text" }));
    expect(screen.queryByRole("list", { name: "Changes to Users" })).toBeNull();
    expect(screen.getByRole("button", { name: "Show changes" })).toBeTruthy();
  });

  it("GivenAStaleOwnerEdit_WhenShown_ThenItIsMarkedOutOfDate", () => {
    render(
      <PendingSectionChange
        section={section({ pendingStale: true }, { source: "owner", reason: null })}
        fold={fold}
      />,
    );
    expect(screen.getByRole("note").textContent).toContain("Out of date");
  });

  it("GivenAChangeWithNoBase_WhenShown_ThenItOpensOnTheFullText", () => {
    const s = section();
    const { base: _drop, ...pending } = s.pending;
    render(<PendingSectionChange section={{ ...s, pending }} fold={fold} />);
    expect(screen.getByRole("button", { name: "Show changes" })).toBeTruthy();
  });

  it("GivenACutSection_WhenShown_ThenOnlyTheFullTextShows", () => {
    render(<PendingSectionChange section={section({ truncated: true })} fold={fold} />);
    expect(screen.queryByRole("list", { name: "Changes to Users" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show changes" })).toBeNull();
  });
});
