import { InMemoryCodeHost, InMemoryWorkTracker } from "@andy/contracts";
import type { HeadCheck } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MainCheckReruns, flakyTitle } from "./main-reruns";

const REPO = "albernhagen/andy-intelligence";
const TIP = "d".repeat(40);
const check = (name: string, conclusion: HeadCheck["conclusion"], id: number): HeadCheck => ({
  name,
  status: "completed",
  conclusion,
  sourceId: null,
  id,
});

describe("MainCheckReruns", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let reruns: MainCheckReruns;
  let projectId: string;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    tracker = new InMemoryWorkTracker();
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] })).id;
    reruns = new MainCheckReruns(host, tracker);
  });

  it("GivenFailedChecksOnTheTip_WhenRerun_ThenEachFailedRunIsRerunAndTheirNamesReturn", async () => {
    host.commitChecks.set(TIP, {
      items: [check("ci", "failure", 1), check("e2e", "timed_out", 2), check("lint", "success", 3)],
      complete: true,
    });
    expect(await reruns.rerunFailed(REPO, TIP, ["ci", "e2e", "lint"])).toEqual({
      checks: ["ci", "e2e"],
      ids: [1, 2],
    });
    expect(host.reruns).toEqual([1, 2]);
  });

  it("GivenARefusedOrIdlessRun_WhenRerun_ThenItIsLeftOut", async () => {
    host.commitChecks.set(TIP, {
      items: [check("ci", "failure", 1), { ...check("e2e", "failure", 2), id: null }],
      complete: true,
    });
    host.refuseRerun.add(1);
    expect(await reruns.rerunFailed(REPO, TIP, ["ci", "e2e"])).toEqual({ checks: [], ids: [] });
    expect(host.reruns).toEqual([]);
  });

  it("GivenAHostThatThrows_WhenRerun_ThenNothingReturnsAndNothingThrows", async () => {
    vi.spyOn(host, "listHeadChecks").mockRejectedValueOnce(new Error("quota"));
    expect(await reruns.rerunFailed(REPO, TIP, ["ci"])).toEqual({ checks: [], ids: [] });
    host.commitChecks.set(TIP, { items: [check("ci", "failure", 1)], complete: true });
    vi.spyOn(host, "rerunCheck").mockRejectedValueOnce(new Error("boom"));
    expect(await reruns.rerunFailed(REPO, TIP, ["ci"])).toEqual({ checks: [], ids: [] });
  });

  it("GivenRequiredChecksOnTheTip_WhenMainStateRead_ThenItReflectsThem", async () => {
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    host.commitChecks.set(TIP, {
      items: [{ ...check("ci", null, 1), status: "in_progress" }],
      complete: true,
    });
    expect(await reruns.mainState(REPO, TIP, [])).toEqual({
      state: "running",
      failing: [],
    });
    host.commitChecks.set(TIP, { items: [check("ci", "success", 2)], complete: true });
    expect(await reruns.mainState(REPO, TIP, [1])).toEqual({
      state: "passed",
      failing: [],
    });
  });

  it("GivenAnUnknownRepo_WhenMainStateRead_ThenNull", async () => {
    expect(await reruns.mainState("someone/else", TIP, [])).toBeNull();
  });

  it("GivenAListingStillShowingTheReplacedRun_WhenMainStateRead_ThenItIsRunningNotFailed", async () => {
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    host.commitChecks.set(TIP, { items: [check("ci", "failure", 1)], complete: true });
    expect(await reruns.mainState(REPO, TIP, [1])).toEqual({
      state: "running",
      failing: [],
    });
    expect(await reruns.mainState(REPO, TIP, [])).toEqual({
      state: "failed",
      failing: ["ci"],
    });
  });

  it("GivenACheckThatPassedOnlyOnItsRerun_WhenFlaky_ThenOneBugTicketPerCheckAndARepeatComments", async () => {
    await reruns.flaky(REPO, projectId, TIP, ["ci"]);
    const [ticket] = await tracker.listTickets(projectId);
    expect(ticket).toMatchObject({ title: flakyTitle("ci"), type: "bug" });
    expect(ticket!.body).toContain("not a fix");
    expect(ticket!.body).toContain(`https://github.com/${REPO}/commit/${TIP}`);

    await reruns.flaky(REPO, projectId, "e".repeat(40), ["ci"]);
    expect(await tracker.listTickets(projectId)).toHaveLength(1);
    const events = await tracker.listEvents(projectId, ticket!.id);
    expect(events.some((e) => e.kind === "comment" && e.body?.startsWith("Seen again"))).toBe(true);
  });
});
