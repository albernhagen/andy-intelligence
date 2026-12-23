import {
  InMemoryCodeHost,
  InMemoryReviewFindingSource,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  PR_OPENING_STALE_MS,
  ReviewFinding,
  prOpeningState,
} from "@andy/contracts";
import { ProposingConfigChangeStore } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigProposals } from "./config-proposals";

const NOW = new Date("2026-11-12T12:00:00.000Z");
const REPO = "albernhagen/andy-intelligence";
const ANDY = "user:uid-1";

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const findings = new InMemoryReviewFindingSource();
  const changes = new ProposingConfigChangeStore();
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
  service.queueAcceptsOn(queue);
  for (const kind of ["missing-test", "unsafe-input"]) {
    findings.add(
      ...[1, 2, 3].map((p) =>
        ReviewFinding.parse({
          projectId: project.id,
          repo: REPO,
          pullNumber: p,
          reviewer: "adversarial",
          severity: "should-fix",
          kind,
          title: `Finding on #${p}`,
          file: "x.ts",
          headSha: "abc1234",
          recordedAt: new Date(NOW.getTime() - (100 - p) * 60_000).toISOString(),
        }),
      ),
    );
  }
  await service.sweep(project.id);
  const advance = (ms: number) => (now = new Date(now.getTime() + ms));
  return { service, changes, host, queue, projectId: project.id, advance, now: () => now };
}

describe("ConfigProposals queued accept (AI-897)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAQueue_WhenAndyAcceptsTwo_ThenItReturnsPendingWithAClaimAndNoGitHubCall", async () => {
    const { service, host, queue, projectId } = await setup();

    const result = await service.decideMany(["cc-1", "cc-2"], "accepted", ANDY);

    expect(result.queued).toBe(true);
    expect(result.pullRequest).toBeNull();
    expect(host.proposals).toEqual([]);
    expect(result.changes.map((c) => [c.status, c.prOpening?.ids])).toEqual([
      ["pending", ["cc-1", "cc-2"]],
      ["pending", ["cc-1", "cc-2"]],
    ]);
    expect([...queue.queued.values()]).toEqual([
      { kind: "config_accept", projectId, changeId: "cc-1", at: NOW.toISOString() },
    ]);
  });

  it("GivenAQueuedAccept_WhenTheCallbackRuns_ThenThePrOpensAndBothAreAccepted", async () => {
    const { service, changes, host, projectId } = await setup();
    await service.decideMany(["cc-1", "cc-2"], "accepted", ANDY);

    expect(await service.finishAccept(projectId, "cc-1")).toBe("accepted");

    expect(host.proposals).toHaveLength(1);
    const accepted = await service.get("cc-2");
    expect(accepted).toMatchObject({ status: "accepted", decidedBy: ANDY });
    expect(accepted.pullRequest?.number).toBeGreaterThan(0);
    // A repeated delivery does nothing.
    expect(await service.finishAccept(projectId, "cc-1")).toBe("not_queued");
    expect(host.proposals).toHaveLength(1);
    expect((await changes.get("cc-1"))?.status).toBe("accepted");
  });

  it("GivenAPrOpening_WhenAcceptedOrRejectedAgain_ThenRefused", async () => {
    const { service } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);

    await expect(service.decideMany(["cc-1"], "rejected", ANDY)).rejects.toMatchObject({
      code: "not_acceptable",
      message: expect.stringContaining("being opened"),
    });
  });

  it("GivenThePrCannotOpen_WhenTheCallbackRuns_ThenTheReasonIsStoredAndAcceptingAgainRetries", async () => {
    const { service, host, projectId, now } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);
    host.failPropose = new Error("Reference already exists");

    expect(await service.finishAccept(projectId, "cc-1")).toBe("failed");

    const failed = await service.get("cc-1");
    expect(failed.status).toBe("pending");
    expect(failed.prOpening?.error).toContain("already exists");
    expect(prOpeningState(failed, now())).toBe("failed");
    host.failPropose = null;
    const retried = await service.decideMany(["cc-1"], "accepted", ANDY);
    expect(retried.queued).toBe(true);
    expect(await service.finishAccept(projectId, "cc-1")).toBe("accepted");
    expect((await service.get("cc-1")).status).toBe("accepted");
  });

  it("GivenAClaimOlderThanTenMinutes_WhenRead_ThenFailedAndAcceptingAgainIsAllowed", async () => {
    const { service, advance, now } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);
    advance(PR_OPENING_STALE_MS + 1);

    expect(prOpeningState(await service.get("cc-1"), now())).toBe("failed");
    expect((await service.decideMany(["cc-1"], "accepted", ANDY)).queued).toBe(true);
  });

  it("GivenTheQueueCallFails_WhenAccepted_ThenThePrOpensInlineAsBefore", async () => {
    const { service, host, queue } = await setup();
    vi.spyOn(queue, "scheduleCheck").mockRejectedValue(new Error("queue down"));

    const result = await service.decideMany(["cc-1"], "accepted", ANDY);

    expect(result.queued).toBeUndefined();
    expect(host.proposals).toHaveLength(1);
    expect(result.changes[0]?.status).toBe("accepted");
  });

  it("GivenAutopilot_WhenItAccepts_ThenThePrOpensInline", async () => {
    const { service, host, queue } = await setup();

    const result = await service.decideMany(["cc-1"], "accepted", "autopilot");

    expect(result.changes[0]?.status).toBe("accepted");
    expect(host.proposals).toHaveLength(1);
    expect(queue.queued.size).toBe(0);
  });

  it("GivenAnotherProjectInTheCallback_WhenRun_ThenNothingHappens", async () => {
    const { service, host } = await setup();
    await service.decideMany(["cc-1"], "accepted", ANDY);

    expect(await service.finishAccept("other", "cc-1")).toBe("not_queued");
    expect(host.proposals).toEqual([]);
  });
});
