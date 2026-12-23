import { InMemoryWatchdogQueue } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { defaultBranchMergeFollowUps } from "./merge-follow-ups";
import { BASELINE_SOURCE } from "./registration";

const MERGE = "c".repeat(40);
const pr = (budgetMs: number) => ({
  repo: BASELINE_SOURCE,
  number: 7,
  headRef: "feature",
  headSha: "d".repeat(40),
  mergeSha: MERGE,
  budgetMs,
});

/** AI-1141: the source's ruleset check runs on the queue, not on what's left of the delivery. */
describe("defaultBranchMergeFollowUps (AI-1141)", () => {
  const services = (queue: InMemoryWatchdogQueue | null) =>
    ({
      tracker: {},
      baselineConfigs: {},
      settingsRetry: { queue, limitedUntil: () => null },
      taskEvals: undefined,
      now: () => new Date("2026-12-22T21:24:00Z"),
    }) as never;

  it("GivenNoDeliveryTimeLeft_WhenTheSourceMerges_ThenTheRulesetCheckIsQueuedForRetry", async () => {
    const queue = new InMemoryWatchdogQueue();
    await defaultBranchMergeFollowUps(services(queue), {} as never)(pr(0));
    expect([...queue.queued.values()]).toEqual([
      {
        kind: "source_ruleset",
        number: 7,
        mergeSha: MERGE,
        at: "2026-12-22T21:24:00.000Z",
      },
    ]);
  });

  it("GivenAnAlreadyQueuedCheck_WhenTheWebhookIsRedelivered_ThenOneCheckStaysQueued", async () => {
    const queue = new InMemoryWatchdogQueue();
    const run = defaultBranchMergeFollowUps(services(queue), {} as never);
    await run(pr(0));
    await run(pr(0));
    expect(queue.queued.size).toBe(1);
  });
});
