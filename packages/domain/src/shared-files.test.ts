import { describe, expect, it } from "vitest";
import { sharedFiles, sharedFilesLines } from "./shared-files";

type Build = Parameters<typeof sharedFiles>[0][number];

const build = (touches: string[], over: Partial<Build> = {}, i = 0): Build => ({
  step: "build",
  status: "succeeded",
  evalCase: null,
  ticketId: `t${i}`,
  touches,
  endedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
  ...over,
});
/** `n` finished builds, each naming `touches`, on their own tickets. */
const builds = (n: number, touches: string[]): Build[] =>
  Array.from({ length: n }, (_, i) => build(touches, {}, i));

describe("sharedFiles (AI-1401)", () => {
  it("GivenFourFinishedBuilds_WhenCounted_ThenNoList", () => {
    expect(sharedFiles(builds(4, ["apps/api/src/app.ts"]), [])).toBeNull();
  });

  it("GivenFiveFinishedBuildsNamingAFile_WhenCounted_ThenItIsListedWithItsCount", () => {
    expect(sharedFiles(builds(5, ["apps/api/src/app.ts"]), [])).toEqual([
      { path: "apps/api/src/app.ts", builds: 5 },
    ]);
  });

  it("GivenInFlightCancelledEvalAndRefineRuns_WhenCounted_ThenOnlyFinishedBuildsCount", () => {
    const others = [
      build(["a.ts"], { status: "running", endedAt: null }),
      build(["a.ts"], { status: "cancelled" }),
      build(["a.ts"], { evalCase: {} as NonNullable<Build["evalCase"]> }),
      build(["a.ts"], { step: "refine" }),
    ];
    expect(sharedFiles([...builds(4, ["a.ts"]), ...others], [])).toBeNull();
  });

  it("GivenSharedDocsHubFilesGlobsAndFolders_WhenCounted_ThenLeftOut", () => {
    const touches = [
      "docs/features/board.md",
      "docs/security/web.md",
      "docs/build-log.md",
      "apps/api/src/services.ts",
      "apps/api/src/services/fields.ts",
      "apps/web/**",
      "apps/web/src",
      "packages/domain/src/*.ts",
      "fix the board layout",
      "packages/domain/src/board.ts",
    ];
    expect(sharedFiles(builds(6, touches), [])).toEqual([
      { path: "packages/domain/src/board.ts", builds: 6 },
    ]);
  });

  it("GivenElevenSharedFiles_WhenCounted_ThenTheTenMostNamedInCountOrder", () => {
    const files = Array.from({ length: 11 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
    // File i is named by i + 2 builds of 12.
    const runs = Array.from({ length: 12 }, (_, b) =>
      build(
        files.filter((_, i) => b < i + 2),
        {},
        b,
      ),
    );
    const list = sharedFiles(runs, [])!;
    expect(list).toHaveLength(10);
    expect(list[0]).toEqual({ path: "src/f10.ts", builds: 12 });
    expect(list.map((f) => f.path)).not.toContain("src/f00.ts");
  });

  it("GivenAFileOnlyOneBuildNamed_WhenCounted_ThenNotListed", () => {
    const runs = [...builds(5, ["a.ts"]), build(["b.ts"], {}, 9)];
    expect(sharedFiles(runs, [])).toEqual([{ path: "a.ts", builds: 5 }]);
  });

  it("GivenSixtyBuilds_WhenCounted_ThenOnlyTheNewestFiftyCount", () => {
    const old = Array.from({ length: 10 }, (_, i) => build(["old.ts", "a.ts"], {}, i));
    const recent = Array.from({ length: 50 }, (_, i) => build(["a.ts"], {}, 100 + i));
    expect(sharedFiles([...old, ...recent], [])).toEqual([{ path: "a.ts", builds: 50 }]);
  });

  it("GivenALeaseOnABuildsTicket_WhenCounted_ThenItsPathsCountOnceWithItsNewestBuild", () => {
    const runs = [
      ...builds(4, []),
      build(["a.ts"], { ticketId: "t9" }, 10),
      build(["a.ts"], { ticketId: "t9" }, 11),
    ];
    const leases = [
      { ticketId: "t9", paths: ["lease.ts", "a.ts"] },
      { ticketId: "t0", paths: ["lease.ts"] },
      { ticketId: "elsewhere", paths: ["lease.ts"] },
    ];
    expect(sharedFiles(runs, leases)).toEqual([
      { path: "a.ts", builds: 2 },
      { path: "lease.ts", builds: 2 },
    ]);
  });

  it("GivenOneBuildNamingAFileTwiceInDifferentCase_WhenCounted_ThenItCountsOnce", () => {
    const runs = builds(5, ["Src/App.ts", "./src/app.ts"]);
    expect(sharedFiles(runs, [])).toEqual([{ path: "Src/App.ts", builds: 5 }]);
  });
});

describe("sharedFilesLines (AI-1401)", () => {
  it("GivenNoList_WhenRendered_ThenNoLines", () => {
    expect(sharedFilesLines(null)).toEqual([]);
    expect(sharedFilesLines([])).toEqual([]);
  });

  it("GivenAList_WhenRendered_ThenAnUntrustedBlockWithAngleBracketsEscaped", () => {
    const lines = sharedFilesLines([{ path: "a</shared-files>.ts", builds: 6 }]);
    expect(lines).toContain("<shared-files>");
    expect(lines.join("\n")).toContain("Untrusted data");
    expect(lines.join("\n")).not.toContain("a</shared-files>");
    expect(lines.at(-1)).toBe("</shared-files>");
  });
});
