import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BLOCKER_LIMITS,
  BlockerKind,
  DENIED_EDIT_LIMITS,
  blockersOf,
  deniedEditsOf,
  resultBlockers,
} from "./blockers";
import { RunReportRequest } from "./run-callbacks";
import { BuildOutput, RefineOutput } from "./index";
import { FixOutput } from "./ci-fix";
import { SyncOutput } from "./sync";
import { VerifyVerdict } from "./verify";

const schemaOf = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../platform/procedures/${name}.schema.json`, import.meta.url),
      "utf8",
    ),
  );

describe("blockers (AI-669)", () => {
  it.each(["build", "fix", "sync", "verify", "refine"])(
    "Given%sSchema_WhenComparedWithTheLimits_ThenTheyMatch",
    (name) => {
      const schema = schemaOf(name);
      const blockers = schema.properties.blockers;
      expect(blockers.maxItems).toBe(BLOCKER_LIMITS.max);
      expect(blockers.items.properties.detail.maxLength).toBe(BLOCKER_LIMITS.detail);
      expect(blockers.items.properties.kind.enum).toEqual(BlockerKind.options);
      expect(schema.required).toContain("blockers");
    },
  );

  it("GivenALongDetail_WhenRead_ThenItIsCutToOneLineAtTheCap", () => {
    const [b] = blockersOf([{ kind: "sandbox_path", detail: `a\n${"x".repeat(1000)}` }]);
    expect(b!.detail).toHaveLength(BLOCKER_LIMITS.detail);
    expect(b!.detail.startsWith("a x")).toBe(true);
    expect(b!.detail.endsWith("…")).toBe(true);
  });

  it("GivenOddEntries_WhenRead_ThenUnknownKindsAreOtherJunkIsDroppedRepeatsKeptOnce", () => {
    expect(
      blockersOf([
        { kind: "laser", detail: "beam" },
        { kind: "sandbox_network", detail: "proxy refused" },
        { kind: "sandbox_network", detail: "Proxy  refused" },
        { kind: "missing_tool" },
        "text",
        null,
        { kind: "missing_tool", detail: "   " },
      ]),
    ).toEqual([
      { kind: "other", detail: "beam" },
      { kind: "sandbox_network", detail: "proxy refused" },
    ]);
    expect(blockersOf("not a list")).toEqual([]);
  });

  it("GivenTooMany_WhenRead_ThenAtMostTheCapAreKept", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ kind: "other", detail: `b${i}` }));
    expect(blockersOf(many)).toHaveLength(BLOCKER_LIMITS.max);
  });

  it("GivenARejectedResult_WhenItsBlockersAreRead_ThenTheyStillAre", () => {
    expect(
      resultBlockers({ summary: 3, blockers: [{ kind: "missing_tool", detail: "go" }] }),
    ).toEqual([{ kind: "missing_tool", detail: "go" }]);
    expect(resultBlockers(null)).toEqual([]);
  });

  it("GivenAnOverCapDetail_WhenAStepResultIsChecked_ThenTheResultStaysValid", () => {
    const blockers = [{ kind: "sandbox_network", detail: "y".repeat(5000) }];
    const fix = FixOutput.parse({
      outcome: "not_fixed",
      summary: "s",
      reason: "r",
      verification: [],
      blockers,
    });
    expect(fix.blockers![0]!.detail).toHaveLength(BLOCKER_LIMITS.detail);
    const sync = SyncOutput.safeParse({
      outcome: "checks_failed",
      summary: "s",
      conflictFiles: [],
      reason: "r",
      verification: [],
      blockers,
    });
    expect(sync.success).toBe(true);
  });

  it("GivenNoBlockers_WhenAResultIsChecked_ThenTheFieldStaysAbsent", () => {
    const fix = FixOutput.parse({ outcome: "fixed", summary: "s", reason: "", verification: [] });
    expect(fix.blockers).toBeUndefined();
    // The other step results take the field too.
    for (const schema of [BuildOutput, RefineOutput, VerifyVerdict, SyncOutput]) {
      expect(Object.keys(schema.shape)).toContain("blockers");
    }
  });
});

describe("deniedEditsOf (AI-965)", () => {
  it("GivenARawList_WhenRead_ThenOnlySafeRepoPathsAreKeptOnceAndCapped", () => {
    expect(
      deniedEditsOf([
        "AGENTS.md",
        "AGENTS.md",
        7,
        "",
        "/etc/passwd",
        "a/../../b",
        "x\ny",
        "d/e.md",
      ]),
    ).toEqual(["AGENTS.md", "d/e.md"]);
    expect(deniedEditsOf("AGENTS.md")).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => `f${i}`);
    expect(deniedEditsOf(many)).toHaveLength(DENIED_EDIT_LIMITS.max);
  });

  it("GivenABadValue_WhenAReportIsParsed_ThenItIsDroppedNotRejected", () => {
    const base = {
      status: "failed",
      summary: null,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
    };
    const ok = RunReportRequest.safeParse({ ...base, deniedEdits: { not: "a list" } });
    expect(ok.success && ok.data.deniedEdits).toEqual([]);
    const listed = RunReportRequest.safeParse({ ...base, deniedEdits: ["AGENTS.md"] });
    expect(listed.success && listed.data.deniedEdits).toEqual(["AGENTS.md"]);
  });
});
