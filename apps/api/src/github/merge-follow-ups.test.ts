import { InMemoryWatchdogQueue, InMemoryWorkTracker } from "@andy/contracts";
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

/** AI-1285: a managed repo's update merge applies its settings from the queue, not the delivery. */
describe("defaultBranchMergeFollowUps for a managed repo (AI-1285)", () => {
  const WEB = "albernhagen/web";
  const update = {
    repo: WEB,
    number: 12,
    headRef: "baseline/update-abcdef1",
    headSha: "d".repeat(40),
    mergeSha: MERGE,
    budgetMs: 1061,
  };
  async function services(queue: InMemoryWatchdogQueue) {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
    const s = {
      tracker,
      baselineConfigs: null,
      settingsRetry: { queue, limitedUntil: () => null },
      taskEvals: undefined,
      now: () => new Date("2026-12-24T15:20:00Z"),
    };
    return { s: s as never, tracker };
  }
  /** A code host whose open update PRs are `open`; every other read fails at once. */
  const host = (open: { number: number }[] | null) => () =>
    new Proxy(
      { listOpenPullRequests: async () => open },
      {
        get: (t, k) =>
          k in t ? t[k as keyof typeof t] : () => Promise.reject(new Error("not read here")),
      },
    ) as never;

  it("GivenAMergedUpdatePr_WhenTheWebhookArrives_ThenTheSettingsApplyIsQueuedAsTheFirstTry", async () => {
    const queue = new InMemoryWatchdogQueue();
    const { s, tracker } = await services(queue);
    await defaultBranchMergeFollowUps(s, {} as never, host([]))(update);
    expect([...queue.queued.values()]).toEqual([
      { kind: "settings_retry", projectId: "web", attempt: 1, at: "2026-12-24T15:20:00.000Z" },
    ]);
    // Nothing ran inline, so nothing timed out and Andy has no ticket.
    expect(await tracker.listTickets("web")).toEqual([]);
  });

  it("GivenAMergeOfAnotherBranch_WhenTheWebhookArrives_ThenNothingIsQueued", async () => {
    const queue = new InMemoryWatchdogQueue();
    const { s } = await services(queue);
    await defaultBranchMergeFollowUps(s, {} as never, host([]))({ ...update, headRef: "feature" });
    expect(queue.queued.size).toBe(0);
  });

  it("GivenAnotherOpenUpdatePr_WhenTheWebhookArrives_ThenTheMergedVersionIsAppliedAtOnce", async () => {
    // The queued try skips a repo with an open update PR, so this merge's apply runs inline.
    const queue = new InMemoryWatchdogQueue();
    const { s } = await services(queue);
    const [, result] = await defaultBranchMergeFollowUps(
      s,
      {} as never,
      host([{ number: 13 }]),
    )(update);
    expect(result).toMatchObject({ repo: WEB });
    expect([...queue.queued.values()].filter((q) => "attempt" in q && q.attempt === 1)).toEqual([]);
  });

  it("GivenTheOpenPrsCannotBeRead_WhenTheWebhookArrives_ThenTheApplyRunsAtOnce", async () => {
    const queue = new InMemoryWatchdogQueue();
    const { s } = await services(queue);
    const [, result] = await defaultBranchMergeFollowUps(s, {} as never, host(null))(update);
    expect(result).toMatchObject({ repo: WEB });
  });
});
