import { describe, expect, it } from "vitest";
import type { NeedsYouCause, TicketEvent } from "@andy/contracts";
import { linkedPullRequest } from "../linked-pull-request";
import { needsYouAction, needsYouLinks } from "./action";
import { needsYouAdvice } from "./advice";
import { systemReasonOf } from "./flags";
import { AT, reason } from "./testlib";

describe("needsYouAdvice on the PR", () => {
  it("GivenAStoppedUpdateFromMain_WhenAdvised_ThenItsActionStartsAnotherAndThePrStaysLinked", () => {
    // AI-1529: main may have fixed what stopped it; else the PR's branch is where it is settled.
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: systemReasonOf(
        "sync_stopped",
        "Update from main stopped on PR #9 (a conflict it couldn't resolve). Files: a.ts.",
        new Date(AT),
        { id: "r1", step: "sync" },
      ),
    })!;
    expect(advice).toMatchObject({ cause: "sync_stopped", move: null, runId: "r1" });
    expect(advice.nextStep).toMatch(/merge main into its branch/);
    const pr = { number: 9, url: "https://github.com/a/b/pull/9" };
    expect(needsYouAction(advice, pr)).toEqual({
      kind: "update_start",
      label: "Start an update from main",
    });
    expect(needsYouLinks(advice, pr)).toEqual([{ label: "Open PR #9", url: pr.url }]);
  });
});

describe("needsYouLinks (AI-505)", () => {
  const PR = { number: 551, url: "https://github.com/o/r/pull/551" };
  const flagged = (cause: NeedsYouCause) =>
    needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause, note: "n", at: AT },
    })!;

  it("GivenACauseOnThePr_WhenLinked_ThenThePrLeads", () => {
    expect(needsYouLinks(flagged("merge_failed"), PR)).toEqual([
      { label: "Open PR #551", url: PR.url },
    ]);
  });

  it("GivenACauseOffThePr_WhenLinked_ThenNoPrLink", () => {
    expect(needsYouLinks(flagged("not_ready"), PR)).toEqual([]);
  });

  it("GivenAFailedTask_WhenLinked_ThenItsLog", () => {
    const advice = needsYouAdvice({ needsAttention: true, needsYouReason: reason() })!;
    expect(needsYouLinks(advice, PR)).toEqual([
      { label: "Task log", url: "https://github.com/o/r/actions/runs/1" },
    ]);
  });
});

describe("needsYouAction on the PR (AI-533)", () => {
  const PR = { number: 551, url: "https://github.com/o/r/pull/551" };
  const flagged = (cause: NeedsYouCause, note = "n") =>
    needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause, note, at: AT },
    })!;

  it("GivenACauseOnThePr_WhenActed_ThenItOpensThePrOrNothingWithoutOne", () => {
    expect(needsYouAction(flagged("merge_hold"), PR)).toEqual({
      kind: "link",
      label: "Open PR #551",
      url: PR.url,
    });
    expect(needsYouAction(flagged("merge_hold"), null)).toBeNull();
  });
});

describe("linkedPullRequest (AI-505)", () => {
  const link = (url: string, state = "open", number = 7) =>
    ({ kind: "pr_linked", data: { number, url, state } }) as unknown as TicketEvent;

  it("GivenTwoLinks_WhenRead_ThenTheNewestInAnyState", () => {
    const events = [
      link("https://github.com/o/r/pull/7"),
      link("https://github.com/O/R/pull/8", "closed", 8),
    ];
    expect(linkedPullRequest(events, ["o/r"])).toEqual({
      number: 8,
      url: "https://github.com/O/R/pull/8",
      state: "closed",
    });
  });

  it("GivenALinkOutsideTheProjectsRepos_WhenRead_ThenNull", () => {
    expect(linkedPullRequest([link("https://github.com/x/y/pull/7")], ["o/r"])).toBeNull();
    expect(linkedPullRequest([link("https://evil.example/o/r/pull/7")], ["o/r"])).toBeNull();
    expect(linkedPullRequest([], ["o/r"])).toBeNull();
  });
});
