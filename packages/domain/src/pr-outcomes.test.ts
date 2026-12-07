import {
  InMemoryCodeHost,
  InMemoryPrOutcomeStore,
  type CheckRun,
  type Project,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { MAX_PRS_PER_CHECK, PrOutcomes } from "./pr-outcomes";

/** AI-626, ADR-0229: every PR's failed checks and merge, for the dashboards. */

const project = { id: "ai", key: "AI" } as Project;
const D1 = "2026-12-01T00:00:00.000Z";
const END = "2026-12-01T23:59:59.999Z";

function setup() {
  const host = new InMemoryCodeHost();
  host.install({
    fullName: "o/r",
    defaultBranch: "main",
    private: false,
    url: "https://github.com/o/r",
  });
  host.requiredChecks = [
    { name: "check", sourceId: "15368" },
    { name: "adversarial-review", sourceId: "15368" },
  ];
  const store = new InMemoryPrOutcomeStore(() => new Date(D1));
  const marked: [string, string][] = [];
  const outcomes = new PrOutcomes(store, host, async (projectId, at) => {
    marked.push([projectId, at]);
  });
  return { host, store, outcomes, marked };
}

const check = (over: Partial<CheckRun>): CheckRun => ({
  id: "1",
  name: "check",
  status: "completed",
  conclusion: "failure",
  headSha: "abc",
  url: "https://github.com/o/r/runs/1",
  pullRequestNumbers: [7],
  ...over,
});

const merged = async (store: InMemoryPrOutcomeStore) =>
  (await store.listMergedBetween("ai", D1, END, 10)).outcomes;

describe("PrOutcomes (AI-626)", () => {
  it("GivenARequiredCheckFails_WhenThePrMerges_ThenItIsNotGreenOnTheFirstTry", async () => {
    const { store, outcomes, marked } = setup();
    await outcomes.checkCompleted(project, "o/r", check({}));
    await outcomes.checkCompleted(project, "o/r", check({ conclusion: "success" }));
    await outcomes.merged(project, "o/r", 7, "2026-12-01T12:00:00.000Z", "AI-7");

    expect(await merged(store)).toMatchObject([{ number: 7, ciFailed: true, ticketKey: "AI-7" }]);
    expect(marked).toEqual([["ai", "2026-12-01T12:00:00.000Z"]]);
  });

  it("GivenARequiredCheckCancelledByANewerPush_WhenThePrMerges_ThenItIsStillGreen", async () => {
    const { store, outcomes } = setup();
    await outcomes.checkCompleted(project, "o/r", check({ conclusion: "cancelled" }));
    await outcomes.checkCompleted(project, "o/r", check({ conclusion: "success" }));
    await outcomes.merged(project, "o/r", 7, "2026-12-01T12:00:00.000Z", "AI-7");

    expect(await merged(store)).toMatchObject([{ number: 7, ciFailed: false }]);
  });

  it("GivenAReviewCheckFailsOnTwoCommits_WhenRecorded_ThenEachCountsOnceAndCiStaysGreen", async () => {
    const { store, outcomes } = setup();
    const review = check({ name: "adversarial-review" });
    await outcomes.checkCompleted(project, "o/r", review);
    await outcomes.checkCompleted(project, "o/r", review);
    await outcomes.checkCompleted(project, "o/r", { ...review, headSha: "def" });
    await outcomes.merged(project, "o/r", 7, "2026-12-01T12:00:00.000Z", "AI-7");

    expect(await merged(store)).toMatchObject([
      { ciFailed: false, reviewFailures: ["adversarial-review@abc", "adversarial-review@def"] },
    ]);
  });

  it("GivenAReviewAgentErrorsOrANonRequiredCheckFails_WhenRecorded_ThenNothingCounts", async () => {
    const { store, outcomes } = setup();
    await outcomes.checkCompleted(
      project,
      "o/r",
      check({ name: "security-review", conclusion: "cancelled" }),
    );
    await outcomes.checkCompleted(project, "o/r", check({ name: "dependabot-auto-merge" }));
    await outcomes.checkCompleted(project, "o/r", check({ pullRequestNumbers: [] }));
    await outcomes.merged(project, "o/r", 7, "2026-12-01T12:00:00.000Z", "AI-7");

    expect(await merged(store)).toMatchObject([{ ciFailed: false, reviewFailures: [] }]);
  });

  it("GivenACheckNamingManyPrs_WhenItFails_ThenAtMostTheCapAreMarked", async () => {
    const { store, outcomes } = setup();
    const noted = vi.spyOn(store, "noteFailure");
    await outcomes.checkCompleted(project, "o/r", check({ pullRequestNumbers: [1, 2, 3, 4, 5] }));
    expect(noted).toHaveBeenCalledTimes(MAX_PRS_PER_CHECK);
  });

  it("GivenTheStoreFails_WhenRecorded_ThenNothingThrows", async () => {
    const { store, outcomes } = setup();
    vi.spyOn(store, "noteFailure").mockRejectedValue(new Error("down"));
    vi.spyOn(store, "markMerged").mockRejectedValue(new Error("down"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await outcomes.checkCompleted(project, "o/r", check({}));
    await outcomes.merged(project, "o/r", 7, "2026-12-01T12:00:00.000Z", "AI-7");
    expect(log).toHaveBeenCalledTimes(2);
  });
});
