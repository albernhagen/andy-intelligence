import type { Deployment, DeploymentVerification } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { SKIP_AFTER_EMPTY, SKIP_MAX_DEPLOYS, verifySkipReason } from "./verify-skip";

const NOW = new Date("2026-12-08T12:00:00.000Z");
const current = { id: "now", environment: "dev" as const };

const dep = (
  id: string,
  status: DeploymentVerification["status"],
  checked: number | null,
): Pick<Deployment, "id" | "verification"> => ({
  id,
  verification: {
    status,
    runId: null,
    ticketKeys: [],
    reason: null,
    checked,
    updatedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
  },
});
const emptyVerdicts = Array.from({ length: SKIP_AFTER_EMPTY }, (_, i) =>
  dep(`v${i}`, "started", 0),
);

describe("verifySkipReason (ADR-0239)", () => {
  it("GivenThreeEmptyVerdicts_WhenAsked_ThenItSkipsAndSaysWhy", () => {
    expect(verifySkipReason(emptyVerdicts, current, NOW)).toContain("Post-deploy check skipped");
  });

  it("GivenFewerSkippedDeploysThanTheCapSinceTheLastVerdict_WhenAsked_ThenItStillSkips", () => {
    const skipped = Array.from({ length: SKIP_MAX_DEPLOYS - 1 }, (_, i) =>
      dep(`s${i}`, "skipped", null),
    );
    expect(verifySkipReason([...skipped, ...emptyVerdicts], current, NOW)).not.toBeNull();
  });

  it("GivenAWindowThatCoveredTheCapOfDeploys_WhenAsked_ThenTheTaskRuns", () => {
    // R-AI-668: model-written verdicts can't switch verification off for a busy day.
    const skipped = Array.from({ length: SKIP_MAX_DEPLOYS }, (_, i) =>
      dep(`s${i}`, "skipped", null),
    );
    expect(verifySkipReason([...skipped, ...emptyVerdicts], current, NOW)).toBeNull();
  });

  it("GivenTheCurrentDeploymentInTheList_WhenAsked_ThenItIsIgnored", () => {
    expect(
      verifySkipReason([dep("now", "started", 5), ...emptyVerdicts], current, NOW),
    ).not.toBeNull();
  });
});
