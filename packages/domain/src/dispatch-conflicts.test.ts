import { describe, expect, it } from "vitest";
import type { InFlightRun, Run } from "@andy/contracts";
import {
  adrLabel,
  blockingRun,
  editingRuns,
  globMatches,
  highestAdrNumber,
  isSharedDoc,
  overlappingKey,
  overlaps,
  runTouches,
} from "./dispatch-conflicts";

const run = (over: Partial<Run>): Run =>
  ({
    id: "r1",
    ticketId: "t1",
    step: "build",
    status: "running",
    deadline: null,
    createdAt: "2026-11-09T10:00:00.000Z",
    touches: [],
    ...over,
  }) as Run;

describe("overlaps", () => {
  it.each([
    [["packages/store/src/run-store.ts"], ["packages/store/src/run-store.ts"], true],
    [["packages/store/**"], ["packages/store/src/run-store.ts"], false],
    [["packages/store"], ["packages/store/src/run-store.ts"], false],
    [["packages/store/"], ["packages/store/src/x.ts"], false],
    [["./packages/store/x.ts"], ["packages/store/x.ts"], true],
    [["packages/store/**"], ["packages/domain/**"], false],
    [["packages/store"], ["packages/storefront/x.ts"], false],
    [["apps/web/src/components/InFlightPanel*"], ["apps/web/src/components/Board.tsx"], false],
    [
      ["apps/web/src/components/InFlightPanel*"],
      ["apps/web/src/components/InFlightPanel.tsx"],
      true,
    ],
    [["packages/*/src/index.ts"], ["packages/domain/src/index.ts"], true],
    [["apps/web/**/*.tsx"], ["apps/web/src"], false],
    [["packages/contracts/src/entities/run*"], ["packages/contracts/src/entities/index.ts"], false],
    [["packages/**"], ["packages/domain/*.ts"], false],
    [["apps/**"], ["packages/**"], false],
    [["**/*.md"], ["packages/x.ts"], false],
    [["**/*.md"], ["packages/docs"], false],
    [["apps/web/src/**/chat*"], ["apps/web/src/pages/DashboardsPage.tsx"], false],
    [["apps/web/src/**/chat*"], ["apps/web/src/components/chat-drawer.tsx"], true],
    [["apps/web/src/**/chat*"], ["apps/web/src/components"], false],
    [["apps/web/src/**/chat*"], ["apps/web/src/**/inbox*"], false],
    [["apps/web/src/**/chat*"], ["apps/web/src/components/**"], false],
    [["apps/web/src/**/chat*"], ["apps/web/src/components/Dashboard*.tsx"], false],
    [["apps/web/src/**/Dash*.tsx"], ["apps/web/src/components/Dashboard*"], true],
    [["packages/*/src/gate*.ts"], ["packages/domain/src/gate.test.ts"], true],
    [["docs/*.md"], ["docs/*.json"], false],
    [["packages/*/src"], ["packages/domain/src/gate*.ts"], true],
    [["**/*.yml"], [".github"], false],
    // AI-1169: a folder-wide entry is left out; entries naming files still conflict.
    // AI-1395: every file of a kind (`*.ts`, `*.test.ts`) is folder-wide too.
    [["packages/store/**/*.ts"], ["packages/store/src/run-store.ts"], false],
    [["packages/**/*.ts"], ["packages/domain/*.ts"], false],
    [["packages/domain/src/*.test.ts"], ["packages/domain/src/gate.test.ts"], false],
    [["packages/store/**/run*.ts"], ["packages/store/src/run-store.ts"], true],
    [["apps/api/src/mcp/*"], ["apps/api/src/mcp/tools-chat.ts"], false],
    [["apps/api/src/mcp/*.ts"], ["apps/api/src/mcp/tools-chat.ts"], false],
    [["apps/api/src/mcp/tools-*.ts"], ["apps/api/src/mcp/tools-chat.ts"], true],
    [["apps/web/src", "apps/web/src/a.tsx"], ["apps/web/src/a.tsx"], true],
    [["infra/Dockerfile"], ["infra/Dockerfile"], true],
    [["Makefile"], ["**/Makefile"], true],
    [["apps/web/src"], ["apps/web/src"], false],
    [["packages/domain/src/**"], ["packages/domain/src/**"], false],
    [["**/*.yml"], [".github/workflows/ci.yml"], false],
    [["**/ci*.yml"], [".github/workflows/ci.yml"], true],
    [["**/*.yml"], [".github/workflows/ci.ts"], false],
    [["a.ts", "b.ts"], ["c.ts", "b.ts"], true],
  ])("GivenTouches_%j_And_%j_WhenCompared_ThenOverlapIs_%s", (a, b, expected) => {
    expect(overlaps(a, b)).toBe(expected);
    expect(overlaps(b, a)).toBe(expected);
  });

  it("GivenAnEmptyTouchesList_WhenCompared_ThenItOverlapsEverything", () => {
    expect(overlaps([], ["docs/x.md"])).toBe(true);
    expect(overlaps(["docs/x.md"], [])).toBe(true);
  });
});

describe("untrusted touches (safe subset, no regular expressions)", () => {
  it.each([
    ["more stars than the limit", "*a*a*a*a*a*a*a*a*a*b"],
    ["a question mark", "src/?.ts"],
    ["a character class", "src/[ab].ts"],
    ["braces", "src/{a,b}.ts"],
    ["a space", "src/a b.ts"],
    ["too long", `src/${"a".repeat(300)}`],
    ["too deep", Array(40).fill("d").join("/")],
  ])("GivenAGlobWith_%s_WhenCompared_ThenTheListIsUnknownAndOverlaps", (_, glob) => {
    expect(overlaps([glob], ["elsewhere/x.ts"])).toBe(true);
  });

  it.each([
    ["a parent segment hiding a code path", "docs/security/../../apps/api/src/x.ts"],
    ["a leading parent segment", "../apps/api/src/x.ts"],
    ["a current-directory segment", "apps/./api/src/x.ts"],
    ["a trailing parent segment", "docs/security/.."],
  ])("GivenAnEntryWith_%s_WhenCompared_ThenTheListIsUnknownAndOverlaps", (_, entry) => {
    expect(overlaps([entry], ["apps/api/src/x.ts"])).toBe(true);
    // AI-1131: only prose is skipped; a path-shaped unsafe entry still makes the list unknown.
    expect(overlaps([entry, "apps/web/y.ts"], ["elsewhere/z.ts"])).toBe(true);
  });

  it.each([
    ["more stars than the limit", "*a*a*a*a*a*a*a*a*a*b"],
    ["too long", `src/${"a".repeat(300)}`],
    ["too deep", Array(40).fill("d").join("/")],
  ])("GivenKnownPathsAndAnEntryWith_%s_WhenCompared_ThenTheListIsStillUnknown", (_, entry) => {
    expect(overlaps([entry, "apps/web/y.ts"], ["elsewhere/z.ts"])).toBe(true);
  });

  it("GivenMoreEntriesThanTheCap_WhenCompared_ThenTheListIsUnknown", () => {
    expect(
      overlaps(
        Array.from({ length: 101 }, (_, i) => `a/${i}.ts`),
        ["b/x.ts"],
      ),
    ).toBe(true);
  });

  it("GivenAHostileGlobAtTheLimits_WhenMatchedAgainstALongPath_ThenItAnswersFast", () => {
    const glob = "**/*a*a*a*a*a*a*a*b";
    const path = `x/${"a".repeat(290)}`;
    const started = performance.now();
    expect(globMatches(glob, path)).toBe(false);
    overlaps([glob, glob, glob], [path, path, path]);
    expect(globMatches(`**/**/**/**/**/**/**/**/**/**/x`, Array(31).fill("d").join("/"))).toBe(
      false,
    );
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("GivenSegmentGlobs_WhenMatched_ThenStarStaysInASegmentAndDoubleStarCrossesThem", () => {
    expect(globMatches("a/*.ts", "a/b.ts")).toBe(true);
    expect(globMatches("a/*.ts", "a/b/c.ts")).toBe(false);
    expect(globMatches("a/**/c.ts", "a/c.ts")).toBe(true);
    expect(globMatches("a/**/c.ts", "a/b/b/c.ts")).toBe(true);
    expect(globMatches("a/b*d*.ts", "a/bxdy.ts")).toBe(true);
  });
});

describe("blockingRun", () => {
  const ticket = { id: "t9", touches: ["packages/domain/**/x.ts"] };

  it("GivenNothingInFlight_WhenATicketHasNoTouches_ThenNothingBlocksIt", () => {
    expect(blockingRun({ id: "t9", touches: [] }, [])).toBeNull();
  });

  it("GivenARunInFlight_WhenATicketHasNoTouches_ThenTheRunBlocksIt", () => {
    const r = run({ touches: ["docs/**"] });
    expect(blockingRun({ id: "t9", touches: [] }, [r])).toBe(r);
  });

  it("GivenOverlappingRuns_WhenAsked_ThenTheOldestBlocks", () => {
    const newer = run({
      id: "r2",
      createdAt: "2026-11-09T11:00:00.000Z",
      touches: ["packages/**/x.ts"],
    });
    const older = run({ id: "r1", touches: ["packages/domain/src/x.ts"] });
    expect(blockingRun(ticket, [newer, older])?.id).toBe("r1");
  });

  it("GivenOnlyDisjointRunsAndTheTicketsOwn_WhenAsked_ThenNothingBlocks", () => {
    const disjoint = run({ touches: ["apps/web/**"] });
    const own = run({ id: "r3", ticketId: "t9", touches: ["packages/domain/**"] });
    expect(blockingRun(ticket, [disjoint, own])).toBeNull();
  });

  it("GivenARunWithUnknownTouches_WhenAsked_ThenItBlocks", () => {
    expect(blockingRun(ticket, [run({ touches: [] })])).not.toBeNull();
  });
});

describe("editingRuns", () => {
  const now = new Date("2026-11-09T12:00:00.000Z");

  it("GivenRunsOfEveryKind_WhenFiltered_ThenOnlyLiveBuildRunsCount", () => {
    const live = run({ id: "build" });
    const runs = [
      live,
      run({ id: "plan", step: "plan" }),
      run({ id: "done", status: "succeeded" }),
      run({ id: "late", deadline: "2026-11-09T11:00:00.000Z" }),
    ];
    expect(editingRuns(runs, now).map((r) => r.id)).toEqual(["build"]);
  });

  // AI-1122: an eval case's empty touches overlapped every Ready ticket.
  it("GivenATaskEvalCaseRunning_WhenFiltered_ThenItNeverBlocksABuild", () => {
    const evalCase = { caseId: "build-ai-787" } as Run["evalCase"];
    const runs = [run({ id: "eval", ticketId: null, touches: [], evalCase })];
    expect(editingRuns(runs, now)).toEqual([]);
    expect(blockingRun({ id: "t1", touches: ["a.ts"] }, editingRuns(runs, now))).toBeNull();
  });
});

describe("runTouches", () => {
  it("GivenTicketTouchesAndPlanFiles_WhenCombined_ThenTheUnionWithoutRepeats", () => {
    expect(runTouches(["a/**", "b.ts"], ["b.ts", "c.ts"])).toEqual(["a/**", "b.ts", "c.ts"]);
  });

  it("GivenNoTouchesAndNoPlan_WhenCombined_ThenEmptyStaysUnknown", () => {
    expect(runTouches([])).toEqual([]);
  });
});

describe("ADR numbers", () => {
  it("GivenAdrFileNames_WhenRead_ThenTheHighestNumber", () => {
    const files = ["0079-dispatch-caps.md", "0082-worker-role.md", "README.md", "0099-notes.txt"];
    expect(highestAdrNumber(files)).toBe(82);
    expect(highestAdrNumber(["README.md"])).toBeNull();
  });

  it("GivenANumber_WhenLabelled_ThenFourDigits", () => {
    expect(adrLabel(83)).toBe("ADR-0083");
  });
});

describe("overlappingKey", () => {
  const view = (over: Partial<InFlightRun>): InFlightRun => ({
    runId: "r1",
    ticketKey: "AI-12",
    ticketTitle: "x",
    step: "build",
    status: "running",
    branch: null,
    pullRequest: null,
    startedAt: null,
    touches: ["packages/domain/**/x.ts"],
    reservedAdr: null,
    ...over,
  });

  it("GivenAnOverlappingBuildInTheView_WhenAsked_ThenItsTicketKey", () => {
    const ticket = { key: "AI-13", touches: ["packages/domain/src/x.ts"] };
    expect(overlappingKey(ticket, [view({ step: "plan", ticketKey: "AI-1" }), view({})])).toBe(
      "AI-12",
    );
  });

  it("GivenOnlyTheTicketsOwnRunOrDisjointOnes_WhenAsked_ThenNull", () => {
    const ticket = { key: "AI-12", touches: ["packages/domain/**/x.ts"] };
    expect(overlappingKey(ticket, [view({})])).toBeNull();
    expect(overlappingKey({ key: "AI-13", touches: ["apps/**"] }, [view({})])).toBeNull();
  });
});

describe("shared doc folders (AI-1089)", () => {
  // The Dec 21 stall: AI-883's lease named ADR and security docs and held 9 of 10 Ready tickets.
  const held = [
    "apps/api/src/task-evals.ts",
    "docs/architecture/adr/*",
    "docs/security/**",
    "docs/features/task-evals.md",
  ];

  it("GivenTouchesThatShareOnlyDocFolders_WhenCompared_ThenTheyDontOverlap", () => {
    const other = ["packages/domain/src/x.ts", "docs/security/agents.md", "docs/architecture/adr/"];
    expect(overlaps(other, held)).toBe(false);
    expect(overlaps(["docs/build-log.md", "docs/build-log/x.md"], ["docs/build-log*"])).toBe(false);
  });

  it("GivenTouchesThatShareACodePath_WhenCompared_ThenTheyStillOverlap", () => {
    expect(overlaps(["apps/api/src/task-evals.ts", "docs/security/x.md"], held)).toBe(true);
  });

  it("GivenADocsGlobWiderThanTheSharedFolders_WhenCompared_ThenItStillOverlaps", () => {
    expect(overlaps(["docs/**/x*.md"], ["docs/runbooks/x.md"])).toBe(true);
    expect(overlaps(["docs/architecture/review-gate.md"], ["docs/architecture/review*.md"])).toBe(
      true,
    );
  });

  it("GivenOnlySharedDocsOnBothSides_WhenAsked_ThenNoRunOrLeaseHoldsTheTicket", () => {
    const r = run({ touches: ["docs/features/a.md"] });
    expect(
      blockingRun({ id: "t9", touches: ["docs/features/b.md", "apps/web/x.ts"] }, [r]),
    ).toBeNull();
  });

  it("GivenUnknownTouches_WhenCompared_ThenTheyStillOverlapEverything", () => {
    expect(overlaps([], ["docs/security/x.md"])).toBe(true);
  });

  it.each([
    ["docs/security", true],
    ["docs/security/**", true],
    ["docs/architecture/adr/0400-x.md", true],
    ["docs/build-log*", true],
    ["docs/build-log.md", true],
    ["docs/**", false],
    ["docs/architecture/**", false],
    ["docs/securityx/a.md", false],
    ["docs/runbooks/x.md", false],
  ])("GivenTheEntry %s_WhenClassified_ThenSharedIs %s", (entry, shared) => {
    expect(isSharedDoc(entry)).toBe(shared);
  });
});

describe("a list with known paths and prose (AI-1131)", () => {
  const building = [
    "packages/domain/src/a.ts",
    "apps/api/src/**/tickets*.ts",
    "apps/api/src/**/*.ts (weekly review and summary write hooks, autopilot undo)",
  ];

  it("GivenKnownPathsPlusProse_WhenAReadyTicketIsElsewhere_ThenItDoesNotOverlap", () => {
    expect(overlaps(["apps/web/src/x.tsx"], building)).toBe(false);
    expect(overlaps(building, ["apps/web/src/x.tsx"])).toBe(false);
  });

  it("GivenKnownPathsPlusProse_WhenAReadyTicketSharesAKnownPath_ThenItOverlaps", () => {
    expect(overlaps(["apps/api/src/tickets.ts"], building)).toBe(true);
  });

  it("GivenOnlyProse_WhenCompared_ThenItStillOverlapsEverything", () => {
    expect(overlaps(["the weekly review"], ["apps/web/src/x.tsx"])).toBe(true);
    expect(overlaps(["apps/web/src/x.tsx"], ["the weekly review"])).toBe(true);
  });
});

describe("shared hub files (AI-1137)", () => {
  it("GivenOnlyAHubFileInCommon_WhenCompared_ThenTheyDoNotOverlap", () => {
    expect(
      overlaps(
        ["apps/api/src/services/fields.ts", "apps/api/src/services.ts", "apps/web/a.tsx"],
        ["apps/api/src/services.ts", "apps/api/src/services/fields.ts", "apps/api/b.ts"],
      ),
    ).toBe(false);
  });

  it("GivenTheContractsEntitiesIndexInCommon_WhenCompared_ThenTheyOverlap", () => {
    expect(
      overlaps(
        ["packages/contracts/src/entities/index.ts", "apps/web/a.tsx"],
        ["packages/contracts/src/entities/index.ts", "apps/api/b.ts"],
      ),
    ).toBe(true);
  });

  it("GivenOnlyTheServiceFieldListInCommon_WhenCompared_ThenTheyDoNotOverlap", () => {
    expect(
      overlaps(
        [
          "apps/api/src/services.ts",
          "apps/api/src/services/fields.ts",
          "apps/api/src/services/a.ts",
        ],
        ["apps/api/src/services/fields.ts", "apps/api/src/services/b.ts"],
      ),
    ).toBe(false);
  });

  it("GivenTheSameServiceModule_WhenCompared_ThenTheyOverlap", () => {
    expect(
      overlaps(
        ["apps/api/src/services/fields.ts", "apps/api/src/services/runs.ts"],
        ["apps/api/src/services/fields.ts", "apps/api/src/services/runs.ts"],
      ),
    ).toBe(true);
  });

  it("GivenAHubFileAndAnotherSharedPath_WhenCompared_ThenTheyOverlap", () => {
    expect(
      overlaps(
        ["apps/api/src/services.ts", "packages/domain/src/a.ts"],
        ["apps/api/src/services.ts", "packages/domain/src/a.ts"],
      ),
    ).toBe(true);
  });

  it("GivenAGlobOverTheHubFilesFolder_WhenCompared_ThenItOverlapsTheHubFileToo", () => {
    expect(
      overlaps(
        ["packages/contracts/src/entities/in*.ts"],
        ["packages/contracts/src/entities/index.ts"],
      ),
    ).toBe(true);
    expect(
      overlaps(
        ["packages/contracts/src/entities/r*.ts"],
        ["packages/contracts/src/entities/run.ts"],
      ),
    ).toBe(true);
  });

  it("GivenABroadGlobOverAHubFile_WhenAHubOnlyTicketIsCompared_ThenItStillOverlaps", () => {
    expect(overlaps(["apps/api/src/services.ts"], ["apps/api/**/serv*.ts"])).toBe(true);
    expect(overlaps(["apps/api/**/serv*.ts"], ["apps/api/src/services.ts"])).toBe(true);
    expect(overlaps(["apps/api/src/services/f*.ts"], ["apps/api/src/services/fields.ts"])).toBe(
      true,
    );
  });
});
