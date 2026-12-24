import { InMemoryWorkTracker, type NewTicket } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  REVIEW_PLATFORM_FEEDBACK_DAILY_CAP,
  fileReviewPlatformFeedback,
  markPlatformFindings,
  namesPlatformFile,
  reviewFeedbackTitle,
  reviewFindingPath,
} from "./review-platform-findings";

/** AI-684 (ADR-0562): platform findings in managed projects. */

const listing = (paths: string[], complete = true) => ({
  items: paths.map((path) => ({ path, previousPath: null })),
  complete,
});
const onCi = { file: ".github/workflows/ci.yml", severity: "blocker" };
const onOwn = { file: "src/app.ts", severity: "blocker" };

describe("markPlatformFindings", () => {
  it("GivenAFindingOnAnUnchangedPlatformFile_WhenMarked_ThenOnlyItIsPlatform", () => {
    const marked = markPlatformFindings(
      [onCi, onOwn, { file: null, severity: "blocker" }, { ...onCi, severity: "high" }],
      listing(["src/app.ts"]),
    );
    // A critical or high finding always stays the PR's (the reviewer read the untrusted diff).
    expect(marked.map((f) => f.platform === true)).toEqual([true, false, false, false]);
  });

  it("GivenThePrChangedThatFileOrRenamedIt_WhenMarked_ThenItIsThePrs", () => {
    expect(markPlatformFindings([onCi], listing([".github/workflows/ci.yml"]))[0]?.platform).toBe(
      undefined,
    );
    const renamed = {
      items: [{ path: "old-ci.yml", previousPath: ".github/workflows/ci.yml" }],
      complete: true,
    };
    expect(markPlatformFindings([onCi], renamed)[0]?.platform).toBe(undefined);
  });

  it("GivenAnIncompleteEmptyOrMissingFileList_WhenMarked_ThenNoneIsPlatform", () => {
    for (const files of [listing(["src/app.ts"], false), listing([]), null]) {
      expect(markPlatformFindings([onCi], files)[0]?.platform).toBe(undefined);
    }
  });

  it("GivenFindingFiles_WhenChecked_ThenPathsAreNormalizedAndOnlyPlatformOnesCount", () => {
    expect(reviewFindingPath("./scripts/eslint-split.mjs:12-14")).toBe("scripts/eslint-split.mjs");
    expect(namesPlatformFile([{ file: "/scripts/eslint-split.mjs" }])).toBe(true);
    expect(namesPlatformFile([onOwn, { file: null }])).toBe(false);
  });
});

describe("fileReviewPlatformFeedback", () => {
  const NOW = new Date("2026-12-24T12:00:00Z");
  let tracker: InMemoryWorkTracker;
  let created: NewTicket[];
  const deps = () => ({
    tracker,
    tickets: {
      create: vi.fn(async (projectId: string, input: NewTicket) => {
        created.push(input);
        return tracker.createTicket(projectId, input, "system");
      }),
    },
    platformProjectId: "ai",
    now: () => NOW,
  });
  const medi = { id: "medi", key: "MEDI" };
  const verdict = (findings: { file: string; kind: string; platform?: boolean }[]) => ({
    repo: "someone/medi",
    pullNumber: 12,
    reviewer: "adversarial",
    findings: findings.map((f) => ({ severity: "blocker" as const, ...f })),
  });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "AI", key: "AI" });
    created = [];
  });

  it("GivenPlatformFindings_WhenFiled_ThenOneTicketPerFileAndKindInProjectAiWithSystemTextOnly", async () => {
    const keys = await fileReviewPlatformFeedback(
      deps(),
      medi,
      verdict([
        { file: ".github/workflows/ci.yml", kind: "unsafe-workflow", platform: true },
        { file: ".github/workflows/ci.yml", kind: "unsafe-workflow", platform: true },
        { file: "scripts/eslint-split.mjs", kind: "edge-case", platform: true },
        { file: "src/app.ts", kind: "logic-error" },
      ]),
    );
    expect(keys).toHaveLength(2);
    expect(created.map((t) => t.title)).toEqual([
      reviewFeedbackTitle("MEDI", ".github/workflows/ci.yml", "unsafe-workflow"),
      reviewFeedbackTitle("MEDI", "scripts/eslint-split.mjs", "edge-case"),
    ]);
    expect(created[0]?.body).toContain("https://github.com/someone/medi/pull/12");
  });

  it("GivenTheSameFileAndKindStillOpen_WhenFiledAgain_ThenNothingNewIsFiled", async () => {
    const v = verdict([
      { file: ".github/workflows/ci.yml", kind: "unsafe-workflow", platform: true },
    ]);
    await fileReviewPlatformFeedback(deps(), medi, v);
    expect(await fileReviewPlatformFeedback(deps(), medi, v)).toEqual([]);
    expect(created).toHaveLength(1);
  });

  it("GivenTheDailyCap_WhenMoreAreDue_ThenOnlyTheCapIsFiled", async () => {
    const kinds = ["a", "b", "c", "d", "e"].map((k) => `kind-${k}`);
    const keys = await fileReviewPlatformFeedback(
      deps(),
      medi,
      verdict(kinds.map((kind) => ({ file: ".github/workflows/ci.yml", kind, platform: true }))),
    );
    expect(keys).toHaveLength(REVIEW_PLATFORM_FEEDBACK_DAILY_CAP);
  });

  it("GivenThePlatformProjectsOwnVerdictOrNoPlatformFindings_WhenFiled_ThenNothingIsFiled", async () => {
    const own = verdict([{ file: ".github/workflows/ci.yml", kind: "x", platform: true }]);
    expect(await fileReviewPlatformFeedback(deps(), { id: "ai", key: "AI" }, own)).toEqual([]);
    expect(
      await fileReviewPlatformFeedback(deps(), medi, verdict([{ file: "src/a.ts", kind: "x" }])),
    ).toEqual([]);
    expect(created).toEqual([]);
  });
});
