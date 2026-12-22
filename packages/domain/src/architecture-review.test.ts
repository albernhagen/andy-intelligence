import {
  InMemoryReleaseNoteStore,
  InMemoryWorkTracker,
  ReleaseNote,
  type Project,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  CODE_LINES_PACKAGES_MAX,
  architectureReviewKind,
  weeklyCodeLines,
} from "./architecture-review";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const WINDOW = { from: "2026-12-14T12:00:00.000Z", to: NOW.toISOString() };

const note = (
  pr: number,
  codeLines: ReleaseNote["codeLines"],
  mergedAt = "2026-12-20T10:00:00.000Z",
) =>
  ReleaseNote.parse({
    id: `pr-${pr}`,
    projectId: "p1",
    prNumber: pr,
    prUrl: `https://github.com/o/r/pull/${pr}`,
    prTitle: `PR ${pr}`,
    ticketKey: null,
    ticketTitle: null,
    risk: null,
    mergedAt,
    mergedBy: null,
    source: "no_note",
    whatChanged: null,
    howItWorks: null,
    needsYou: null,
    links: [],
    codeLines,
    recordedAt: mergedAt,
  });

describe("weeklyCodeLines (AI-1034)", () => {
  it("GivenTheWeeksNotes_WhenSummed_ThenNetLinesPerPackageLargestChangeFirst", () => {
    const week = weeklyCodeLines(
      [
        note(1, [
          { package: "packages/domain", added: 10, removed: 200 },
          { package: "apps/api", added: 5, removed: 0 },
        ]),
        note(2, [{ package: "packages/domain", added: 40, removed: 10 }]),
      ],
      WINDOW,
      true,
    );
    expect(week).toEqual({
      window: WINDOW,
      packages: [
        { package: "packages/domain", added: 50, removed: 210, net: -160 },
        { package: "apps/api", added: 5, removed: 0, net: 5 },
      ],
      packagesTotal: 2,
      merges: 2,
      mergesUncounted: 0,
      complete: true,
    });
  });

  it("GivenAPackageWhoseLinesWerentRead_WhenSummed_ThenItIsUnknownNotZeroAndListedFirst", () => {
    const week = weeklyCodeLines(
      [
        note(1, [{ package: "apps/api", added: 5, removed: 1 }]),
        note(2, [{ package: "apps/web", added: null, removed: null }]),
        note(3, [{ package: "apps/web", added: 3, removed: 0 }]),
      ],
      WINDOW,
      true,
    );
    expect("packages" in week && week.packages).toEqual([
      { package: "apps/web", added: null, removed: null, net: null },
      { package: "apps/api", added: 5, removed: 1, net: 4 },
    ]);
  });

  it("GivenNotesWithoutCodeLines_WhenSummed_ThenCountedAsUncountedMerges", () => {
    const week = weeklyCodeLines([note(1, null), note(2, [])], WINDOW, false);
    expect(week).toMatchObject({ merges: 2, mergesUncounted: 1, packages: [], complete: false });
  });

  it("GivenMorePackagesThanTheCap_WhenSummed_ThenCappedWithTheTotal", () => {
    const lines = Array.from({ length: 60 }, (_, i) => ({
      package: `p${i}`,
      added: i,
      removed: 0,
    }));
    const week = weeklyCodeLines(
      [note(1, lines.slice(0, 30)), note(2, lines.slice(30))],
      WINDOW,
      true,
    );
    expect("packages" in week && week.packages.length).toBe(CODE_LINES_PACKAGES_MAX);
    expect(week).toMatchObject({ packagesTotal: 60 });
  });
});

describe("architectureReviewKind (AI-1034)", () => {
  const prepare = async (notes: Pick<InMemoryReleaseNoteStore, "listForProject"> | null) => {
    const tracker = new InMemoryWorkTracker();
    const project: Project = await tracker.createProject({ name: "P", key: "P" });
    const kind = architectureReviewKind({ notes, now: () => NOW });
    const prep = await kind.prepare({
      project,
      repo: "o/r",
      lastRanAt: null,
      history: [],
      now: NOW,
      tracker,
    });
    return { prep, project };
  };

  it("GivenTheWeeksNotes_WhenPrepared_ThenTheContextCarriesTheirNetLines", async () => {
    const store = new InMemoryReleaseNoteStore();
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "P", key: "P" });
    await store.put({
      ...note(1, [{ package: "apps/api", added: 3, removed: 9 }]),
      projectId: project.id,
    });
    await store.put({
      ...note(2, [{ package: "apps/api", added: 100, removed: 0 }], "2026-12-01T00:00:00.000Z"),
      projectId: project.id,
    });
    const prep = await architectureReviewKind({ notes: store, now: () => NOW }).prepare({
      project,
      repo: "o/r",
      lastRanAt: null,
      history: [],
      now: NOW,
      tracker,
    });
    expect(prep).toEqual({
      applicable: true,
      context: {
        codeLines: {
          window: WINDOW,
          packages: [{ package: "apps/api", added: 3, removed: 9, net: -6 }],
          packagesTotal: 1,
          merges: 1,
          mergesUncounted: 0,
          complete: true,
        },
      },
    });
  });

  it("GivenTheNotesCantBeRead_WhenPrepared_ThenTheReviewStillRunsAndSaysSo", async () => {
    const failing = { listForProject: () => Promise.reject(new Error("store down")) };
    const { prep } = await prepare(failing);
    expect(prep).toEqual({
      applicable: true,
      context: { codeLines: { window: WINDOW, unreadable: "store down" } },
    });
    const { prep: none } = await prepare(null);
    expect(none).toMatchObject({ context: { codeLines: { unreadable: expect.any(String) } } });
  });
});
