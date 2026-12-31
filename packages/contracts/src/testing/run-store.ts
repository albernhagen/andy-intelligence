import { describe, expect, it } from "vitest";
import { Run } from "../entities";
import type { NewRun, RunStore } from "../ports";
import { rejectsWith } from "./work-tracker";

/** Options for a RunStore adapter's contract run. */
export interface RunStoreContractOptions {
  /**
   * Timeout (ms) for each case that races two updates on one run. Unset: the test runner's
   * default. An adapter whose store resolves contention slowly sets it, with a comment giving the
   * measured cause (AI-71).
   */
  raceTimeoutMs?: number;
}

/**
 * RunStore suite. Every test makes runs under a random project id, so it can share a store
 * (e.g. the Firestore emulator).
 * @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow.
 */
export function runStoreContract(
  name: string,
  make: () => Promise<RunStore>,
  options: RunStoreContractOptions = {},
): void {
  /** A case that races two updates on one run: gets the adapter's race timeout. */
  const itRaces = (title: string, fn: () => Promise<void>) => it(title, fn, options.raceTimeoutMs);

  describe(`RunStore contract: ${name}`, () => {
    const newRun = (projectId: string, ticketId = "t1"): NewRun => ({
      projectId,
      ticketId,
      step: "refine",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
      deadline: "2026-11-04T13:00:00.000Z",
      prompt: "Read the ticket.",
      maxTurns: 30,
    });
    const project = () => `p${crypto.randomUUID().slice(0, 8)}`;

    it("GivenANewRun_WhenCreated_ThenItIsQueuedAndReadBackUnchanged", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      expect(Run.parse(run)).toEqual(run);
      expect(run.status).toBe("queued");
      expect(run.createdAt).not.toBeNull();
      expect(await store.get(run.id)).toEqual(run);
    });

    it("GivenACostPatch_WhenUpdated_ThenUsageAndQuotaDeltaAreStored", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      expect(run.usage).toBeNull();
      const usage = {
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        turns: 5,
        wallMs: 6,
      };
      const quotaDelta = { "5h": 1.5, weekly: null };
      await store.update(run.id, { status: "succeeded", usage, quotaDelta }, ["queued"]);
      expect(await store.get(run.id)).toMatchObject({ usage, quotaDelta });
    });

    it("GivenAnUnknownId_WhenRead_ThenNull", async () => {
      expect(await (await make()).get(crypto.randomUUID())).toBeNull();
    });

    it("GivenRunsOnTwoTickets_WhenListedForOne_ThenOnlyItsRunsNewestFirst", async () => {
      const store = await make();
      const p = project();
      const first = await store.create(newRun(p, "a"));
      await new Promise((r) => setTimeout(r, 5));
      const second = await store.create(newRun(p, "a"));
      await store.create(newRun(p, "b"));
      const ids = (await store.listForTicket(p, "a")).map((r) => r.id);
      expect(ids).toEqual([second.id, first.id]);
    });

    it("GivenRunsOfTwoSteps_WhenListedForOneStep_ThenOnlyThatStepsRuns", async () => {
      const store = await make();
      const p = project();
      const refine = await store.create(newRun(p, "a"));
      await store.create({ ...newRun(p, "a"), step: "build" });
      expect((await store.listForTicket(p, "a", "refine")).map((r) => r.id)).toEqual([refine.id]);
      expect(await store.listForTicket(p, "b", "refine")).toEqual([]);
    });

    it("GivenQueuedAndFinishedRuns_WhenListingActive_ThenOnlyQueuedOrRunning", async () => {
      const store = await make();
      const p = project();
      const queued = await store.create(newRun(p));
      const done = await store.create(newRun(p));
      await store.update(done.id, { status: "succeeded" }, ["queued"]);
      expect((await store.listActive(p)).map((r) => r.id)).toEqual([queued.id]);
    });

    it("GivenRunsEndedInAndOutOfAWindow_WhenListingEndedBetween_ThenOnlyThoseInsideAndCapped", async () => {
      const store = await make();
      const p = project();
      const end = async (endedAt: string, projectId = p) => {
        const run = await store.create(newRun(projectId));
        return store.update(run.id, { status: "failed", endedAt }, ["queued"]);
      };
      await end("2026-11-03T23:59:59.000Z");
      const early = await end("2026-11-04T01:00:00.000Z");
      const late = await end("2026-11-04T02:00:00.000Z");
      await end("2026-11-04T01:30:00.000Z", project());
      await store.create(newRun(p));
      const from = "2026-11-04T00:00:00.000Z";
      const to = "2026-11-05T00:00:00.000Z";
      const all = await store.listEndedBetween(p, from, to, 10);
      expect(all.runs.map((r) => r.id)).toEqual([late.id, early.id]);
      expect(all.complete).toBe(true);
      const capped = await store.listEndedBetween(p, from, to, 1);
      expect(capped.runs.length).toBeLessThanOrEqual(1);
      expect(capped.complete).toBe(false);
    });

    it("GivenAQueuedRun_WhenUpdatedFromQueued_ThenOnlyThePatchedFieldsChange", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      const updated = await store.update(
        run.id,
        { status: "running", startedAt: "2026-11-04T12:01:00.000Z" },
        ["queued"],
      );
      expect(updated).toEqual({ ...run, status: "running", startedAt: "2026-11-04T12:01:00.000Z" });
      expect(await store.get(run.id)).toEqual(updated);
    });

    it("GivenAFinishedRun_WhenUpdatedFromActive_ThenConflictAndNothingChanges", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      const done = await store.update(run.id, { status: "succeeded", summary: "ok" }, ["queued"]);
      await rejectsWith(
        store.update(run.id, { status: "failed" }, ["queued", "running"]),
        "conflict",
      );
      expect(await store.get(run.id)).toEqual(done);
    });

    it("GivenAnUnknownRun_WhenUpdated_ThenNotFound", async () => {
      const store = await make();
      await rejectsWith(
        store.update(crypto.randomUUID(), { status: "failed" }, ["queued"]),
        "not_found",
      );
    });

    itRaces(
      "GivenTwoConcurrentMergeClaimsOnOneHead_WhenApplied_ThenOneWinsAndANewHeadCanClaim",
      async () => {
        const store = await make();
        const run = await store.create(newRun(project()));
        await store.update(run.id, { status: "succeeded" }, ["queued"]);
        const results = await Promise.allSettled([
          store.update(run.id, { mergeAttemptedSha: "a" }, ["succeeded"]),
          store.update(run.id, { mergeAttemptedSha: "a" }, ["succeeded"]),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const next = await store.update(run.id, { mergeAttemptedSha: "b" }, ["succeeded"]);
        expect(next.mergeAttemptedSha).toBe("b");
      },
    );

    // AI-1495: a queued job is replaced once, even by two checks at the same time.
    itRaces("GivenTwoConcurrentRunnerRestarts_WhenApplied_ThenExactlyOneWins", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      const at = "2026-11-04T12:11:00.000Z";
      const patch = {
        deadline: "2026-11-04T13:11:00.000Z",
        runnerRestart: { at, replaced: { repo: "a/b", ref: "x", externalId: "1" } },
      };
      const results = await Promise.allSettled([
        store.update(run.id, patch, ["queued"]),
        store.update(run.id, patch, ["queued"]),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await store.get(run.id)).toMatchObject(patch);
    });

    itRaces("GivenTwoConcurrentUpdatesFromQueued_WhenApplied_ThenExactlyOneWins", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      const results = await Promise.allSettled([
        store.update(run.id, { status: "succeeded" }, ["queued"]),
        store.update(run.id, { status: "failed" }, ["queued"]),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    });
  });
}
