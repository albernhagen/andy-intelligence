import { beforeEach, describe, expect, it } from "vitest";
import type { WhatChanged, WhatChangedEntry } from "@andy/contracts";
import {
  after,
  changedSections,
  inSection,
  lastLooked,
  markLooked,
  markSectionSeen,
  sectionSeen,
  unreadLine,
} from "./what-changed";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

const entry = (over: Partial<WhatChangedEntry>): WhatChangedEntry => ({
  kind: "feature",
  page: "product",
  sectionId: "product.features",
  text: "A change",
  detail: null,
  paths: ["docs/features/a.md"],
  prNumber: 1,
  prUrl: "https://github.com/o/r/pull/1",
  ticketKey: null,
  mergedAt: at(1),
  ...over,
});

describe("what changed since Andy last looked (AI-784)", () => {
  beforeEach(() => localStorage.clear());

  it("GivenNoVisit_WhenRead_ThenTheLastSevenDays", () => {
    expect(lastLooked("ai", NOW)).toBe(at(7));
  });

  it("GivenAVisit_WhenRead_ThenItsTimeKeptWithinThirtyDays", () => {
    markLooked("ai", at(2));
    expect(lastLooked("ai", NOW)).toBe(at(2));
    markLooked("ai", at(60));
    expect(lastLooked("ai", NOW)).toBe(at(30));
  });

  it("GivenASectionOpened_WhenRead_ThenItsTime", () => {
    expect(sectionSeen("ai", "product.users")).toBeNull();
    markSectionSeen("ai", "product.users", at(1));
    expect(sectionSeen("ai", "product.users")).toBe(at(1));
  });

  it("GivenFilesFoldersAndHeadings_WhenMatched_ThenByTheirFile", () => {
    expect(inSection({ path: "docs/features/" }, "docs/features/a.md")).toBe(true);
    expect(inSection({ path: "docs/product/brief.md#vision" }, "docs/product/brief.md")).toBe(true);
    expect(inSection({ path: "docs/product/users.md" }, "docs/product/goals.md")).toBe(false);
  });

  it("GivenChangesAfterASectionWasOpened_WhenMarked_ThenOnlyThoseSections", () => {
    const changes: WhatChanged = {
      product: [
        entry({ mergedAt: at(1) }),
        entry({ paths: ["docs/product/users.md"], mergedAt: at(3) }),
      ],
      tech: [],
      drift: [],
    };
    const sections = [
      { id: "product.features" as const, path: "docs/features/" },
      { id: "product.users" as const, path: "docs/product/users.md" },
      { id: "product.goals" as const, path: "docs/product/goals.md" },
    ];
    const seen = (id: string) => (id === "product.users" ? at(2) : null);
    const marks = changedSections(changes, sections, seen, at(7));
    expect([...marks]).toEqual([["product.features", at(1)]]);
  });

  it("GivenCounts_WhenTheStripIsWritten_ThenPlainWords", () => {
    expect(unreadLine(4, 1)).toBe("Since you last looked: 4 product changes, 1 tech change");
    expect(after([entry({ mergedAt: at(1) }), entry({ mergedAt: at(9) })], at(7))).toHaveLength(1);
  });
});
