import type { ChangedFile } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { codeownersGlobs, decideGate, type GateFacts } from "./gate";
import { readyForAndysMerge } from "./merge-hold-flags";
import { mergeVerdict } from "./merge-verdict";
import { andysMergeReasons } from "./waiting-merges";

/**
 * AI-873 (ADR-0413): a build may now publish a change to a kept path (CODEOWNERS). The gate must
 * never merge that PR on its own, in any merge mode, and it must reach Andy's To merge list.
 */

const file = (path: string): ChangedFile => ({ path, previousPath: null });
const required = ["check", "adversarial-review", "security-review"].map((name) => ({
  name,
  sourceId: "15368",
}));
const CODEOWNERS = "/AGENTS.md @andy\n/packages/domain/src/gate* @andy\n";

/** A PR whose every check passed, changing `paths`, judged against the base's CODEOWNERS. */
const facts = (paths: string[]): GateFacts => ({
  verification: [{ command: "pnpm test", passed: true, output: "12 passed" }],
  draft: false,
  intoDefaultBranch: true,
  files: { items: paths.map(file), complete: true },
  codeowners: codeownersGlobs(CODEOWNERS),
  required,
  checks: {
    items: required.map((r) => ({
      name: r.name,
      status: "completed" as const,
      conclusion: "success" as const,
      sourceId: "15368",
    })),
    complete: true,
  },
  autopilot: true,
});

describe("a build's PR that changes a kept path (AI-873)", () => {
  it.each(["AGENTS.md", "packages/domain/src/gate.ts"])(
    "GivenACleanPrChanging_%s_WhenTheGateDecides_ThenItNeverAutoMergesAndHoldsItForAndy",
    (path) => {
      const decision = decideGate(facts([path, "apps/web/src/a.ts"]));
      expect(decision).toMatchObject({
        wouldAutoMerge: false,
        reasons: ["protected_path"],
        protectedFiles: [path],
        flag: true,
      });
      expect(readyForAndysMerge(decision.reasons, null)).toBe(true);
    },
  );

  it("GivenTheLoosestMergeMode_WhenTheVerdictIsRead_ThenItWaitsAndTheRunIsListedUnderToMerge", () => {
    const decision = decideGate(facts(["AGENTS.md"]));
    const verdict = mergeVerdict(
      {
        gateClean: decision.wouldAutoMerge,
        files: { items: [file("AGENTS.md")], complete: true },
        labels: [],
        acceptedHead: false,
        upToDate: true,
        conflicts: false,
        openFindings: 0,
        readyForReview: true,
        mainChecks: { state: "passed", failing: [] },
        headPassesMainRed: false,
      },
      "all-clean",
    );
    expect(verdict.verdict).toBe("wait");
    expect(verdict.reasons).toEqual(["gate_not_clean", "kept_path"]);
    expect(
      andysMergeReasons({
        outcome: null,
        mergeVerdict: verdict.verdict,
        verdictReasons: verdict.reasons,
        gateReasons: decision.reasons,
      }),
    ).toEqual(["gate_not_clean", "kept_path"]);
  });
});
