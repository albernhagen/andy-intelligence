import {
  InMemoryCodeHost,
  InMemoryConfigChangeStore,
  InMemoryReviewFindingSource,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  ReviewFinding,
  configPrOpening,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigProposals } from "./config-proposals";
import { AUTOPILOT_ACTOR } from "./permissions";

/** AI-897 (ADR-0300): Andy's accept returns at once; the queued callback opens the PR. */

const NOW = new Date("2026-11-12T12:00:00.000Z");
const REPO = "albernhagen/andy-intelligence";
const ANDY = "user:uid-1";

function finding(pull: number, projectId: string): ReviewFinding {
  return ReviewFinding.parse({
    projectId,
    repo: REPO,
    pullNumber: pull,
    reviewer: "adversarial",
    kind: "missing-test",
    severity: "should-fix",
    title: `finding on PR ${pull}`,
    file: "packages/domain/src/x.ts",
    headSha: "abc1234",
    recordedAt: new Date(NOW.getTime() - (100 - pull) * 60_000).toISOString(),
  });
}

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const findings = new InMemoryReviewFindingSource();
  const changes = new InMemoryConfigChangeStore();
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  host.files.set("AGENTS.md", "# Agent rules\n");
  const queue = new InMemoryWatchdogQueue();
  let n = 0;
  let now = NOW;
  const service = new ConfigProposals(
    tracker,
    findings,
    changes,
    () => now,
    () => `cc-${++n}`,
    undefined,
    null,
    undefined,
    host,
  );
  service.queueAccepts(queue);
  findings.add(...[1, 2, 3].map((p) => finding(p, project.id)));
  await service.sweep(project.id);
  const advance = (ms: number) => (now = new Date(now.getTime() + ms));
  return { service, changes, host, queue, projectId: project.id, advance };
}

describe("ConfigProposals queued accept", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAQueue_WhenAndyAccepts_ThenItReturnsOpeningWithNoGitHubCallAndQueuesTheCallback", async () => {
    const { service, host, queue, projectId } = await setup();

    const result = await service.decideMany(["cc-1"], "accepted", ANDY);

    expect(result.queued).toBe(true);
    expect(result.pullRequest).toBeNull();
    expect(result.changes[0]).toMatchObject({
      status: "pending",
      prOpening: { ids: ["cc-1"], by: ANDY, error: null },
    });
    expect(configPrOpening(result.changes[0]!, NOW)).toEqual({ state: "opening" });
    expect(host.proposals).toHaveLength(0);
    expect(queue.takeDue(NOW)).toEqual([
      { kind: "config_accept", projectId, changeId: "cc-1", at: NOW.toISOString() },
    ]);
  });

  it("GivenAQueuedAccept_WhenTheCallbackRuns_ThenThePrOpensAndTheChangeIsAcceptedByAndy", async () => {
    const { service, changes, host, projectId } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);

    expect(await service.finishQueued(projectId, "cc-1")).toBe("opened");

    expect(host.proposals).toHaveLength(1);
    const accepted = await changes.get("cc-1");
    expect(accepted).toMatchObject({ status: "accepted", decidedBy: ANDY, prOpening: null });
    expect(accepted?.pullRequest?.number).toBeGreaterThan(0);
    // A replay does nothing.
    expect(await service.finishQueued(projectId, "cc-1")).toBe("not_queued");
    expect(host.proposals).toHaveLength(1);
  });

  it("GivenTheOpeningPr_WhenAndyDecidesAgain_ThenRefused", async () => {
    const { service } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);

    await expect(service.decideMany(["cc-1"], "rejected", ANDY)).rejects.toThrow(
      "its PR is opening",
    );
  });

  it("GivenThePrCannotOpen_WhenTheCallbackRuns_ThenTheReasonIsRecordedAndAcceptRetriesIt", async () => {
    const { service, changes, host, queue, projectId } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);
    host.failPropose = new Error("Validation Failed");

    expect(await service.finishQueued(projectId, "cc-1")).toBe("failed");
    const failed = (await changes.get("cc-1"))!;
    expect(failed.status).toBe("pending");
    expect(configPrOpening(failed, NOW)).toEqual({ state: "failed", reason: "Validation Failed" });

    host.failPropose = null;
    queue.takeDue(NOW);
    const retry = await service.decideMany(["cc-1"], "accepted", ANDY);
    expect(retry.queued).toBe(true);
    expect(await service.finishQueued(projectId, "cc-1")).toBe("opened");
    expect((await changes.get("cc-1"))?.status).toBe("accepted");
  });

  it("GivenAnOpeningPastTenMinutes_WhenRead_ThenItShowsStoppedAndAcceptRetries", async () => {
    const { service, changes, advance } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);
    const later = advance(11 * 60_000);

    expect(configPrOpening((await changes.get("cc-1"))!, later)?.state).toBe("failed");
    expect((await service.decideMany(["cc-1"], "accepted", ANDY)).queued).toBe(true);
  });

  it("GivenTheQueueFails_WhenAndyAccepts_ThenThePrOpensInline", async () => {
    const { service, changes, host, queue } = await setup();
    vi.spyOn(queue, "scheduleCheck").mockRejectedValue(new Error("queue down"));

    const result = await service.decideMany(["cc-1"], "accepted", ANDY);

    expect(result.queued).toBeUndefined();
    expect(result.pullRequest).not.toBeNull();
    expect(host.proposals).toHaveLength(1);
    expect((await changes.get("cc-1"))?.prOpening).toBeNull();
  });

  it("GivenAutopilot_WhenItAccepts_ThenThePrOpensInline", async () => {
    const { service, host, queue } = await setup();

    const result = await service.decideMany(["cc-1"], "accepted", AUTOPILOT_ACTOR);

    expect(result.pullRequest).not.toBeNull();
    expect(host.proposals).toHaveLength(1);
    expect(queue.takeDue(NOW)).toEqual([]);
  });

  it("GivenAnotherProject_WhenTheCallbackNamesIt_ThenNothingHappens", async () => {
    const { service, host } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);

    expect(await service.finishQueued("other", "cc-1")).toBe("not_queued");
    expect(host.proposals).toHaveLength(0);
  });
});
