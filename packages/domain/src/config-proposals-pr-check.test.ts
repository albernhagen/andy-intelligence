import type { ConfigChange } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { repeatedProblemsForPr } from "./config-proposals-pr-check";

const REPO = "octo/app";

function change(diff: Record<string, unknown>, status: ConfigChange["status"] = "for_improve") {
  return {
    id: `cc-${String(diff.kind)}`,
    entity: "agent_config",
    entityId: "ai",
    diff,
    actor: "scout",
    reason: "repeated",
    status,
    createdAt: "2026-12-04T00:00:00Z",
    appliedAt: null,
    projectId: "ai",
    dedupeKey: null,
    decidedBy: null,
    decidedAt: null,
  } as ConfigChange;
}

const findings = (kind: string, numbers: number[], repo = REPO) =>
  change({
    source: "review_findings",
    file: "AGENTS.md",
    kind,
    proposedText: "## Review lesson",
    pulls: numbers.map((number) => ({ repo, number })),
    examples: ["reviewer text"],
  });

const tasks = (kind: string, n: number) =>
  change({
    source: "agent_tasks",
    file: "AGENTS.md",
    kind,
    step: "build",
    cause: "timed-out",
    proposedText: "## Task lesson",
    tasks: Array.from({ length: n }, (_, i) => ({ runId: `run-${i}`, ticketKey: null })),
  });

describe("repeatedProblemsForPr", () => {
  it("GivenProblemsWaitingForImprove_WhenSummarizedForPr7_ThenThoseNamingPr7ComeFirstWithCountsOnly", () => {
    const out = repeatedProblemsForPr(
      [
        findings("missing-test", [1, 2, 3, 4]),
        findings("injection", [5, 7, 9]),
        tasks("build-timed-out", 5),
      ],
      REPO,
      7,
    );
    expect(out).toEqual([
      { kind: "injection", source: "review_findings", count: 3, thisPr: true },
      { kind: "build-timed-out", source: "agent_tasks", count: 5, thisPr: false },
      { kind: "missing-test", source: "review_findings", count: 4, thisPr: false },
    ]);
  });

  it("GivenTheSamePrNumberInAnotherRepo_WhenSummarized_ThenItIsNotThisPr", () => {
    const out = repeatedProblemsForPr([findings("missing-test", [7, 8, 9], "octo/other")], REPO, 7);
    expect(out[0]?.thisPr).toBe(false);
  });

  it("GivenPendingTakenDecidedOrMalformedChanges_WhenSummarized_ThenTheyAreLeftOut", () => {
    const as = (status: ConfigChange["status"]) => ({ ...findings("a", [1, 2, 3]), status });
    const out = repeatedProblemsForPr(
      [as("rejected"), as("pending"), as("given_to_improve"), change({ kind: "x" })],
      REPO,
      1,
    );
    expect(out).toEqual([]);
  });

  it("GivenMoreThanTheCap_WhenSummarized_ThenOnlyTheCapIsReturned", () => {
    const many = Array.from({ length: 5 }, (_, i) => findings(`k${i}`, [1, 2, 3]));
    expect(repeatedProblemsForPr(many, REPO, 99, 2)).toHaveLength(2);
  });
});
