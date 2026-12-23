import { NEEDS_YOU_NOTE_MAX, type Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { CAUSE_RULES, needsYouAction, needsYouAdvice } from "./needs-you-reason";
import { ownerMergeNote } from "./unowned-offer";
import {
  UNOWNED_TAIL,
  recommendationOf,
  unownedAction,
  unownedNote,
  type UnownedRecommendation,
} from "./unowned-recommend";

const PR = { number: 12, url: "https://github.com/o/r/pull/12" };

const flagged = (note: string) =>
  ({
    needsAttention: true,
    stage: "ready_for_review",
    type: "chore",
    needsYouReason: { kind: "system", cause: "pr_unowned", note, at: "2026-12-23T00:00:00Z" },
  }) as unknown as Ticket;

describe("unowned PR recommendations (AI-993)", () => {
  it("GivenEachRecommendation_WhenItsRowIsShown_ThenThePrimaryButtonDoesItOnThePr", () => {
    const want: Record<UnownedRecommendation, [string, string]> = {
      merge: ["Merge PR #12", PR.url],
      review_merge: ["Review and merge PR #12", `${PR.url}/files`],
      close: ["Close PR #12", PR.url],
      rebase: ["Ask for a rebase on PR #12", PR.url],
      merge_main: ["Merge main into PR #12", PR.url],
      rerun: ["Re-run checks on PR #12", `${PR.url}/checks`],
      fix: ["Fix PR #12", `${PR.url}/checks`],
    };
    for (const [r, [label, url]] of Object.entries(want) as [
      UnownedRecommendation,
      [string, string],
    ][]) {
      const note = unownedNote("Needs you: PR #12 in o/r waits.", r);
      expect(recommendationOf(note)).toBe(r);
      expect(needsYouAction(needsYouAdvice(flagged(note))!, PR)).toEqual({
        kind: "link",
        label,
        url,
      });
    }
  });

  it("GivenAPrUnownedRow_WhenItsActionIsRead_ThenNoAgentTaskRestarts", () => {
    expect(CAUSE_RULES.pr_unowned).toMatchObject({ action: { kind: "pr" }, restart: "none" });
  });

  it("GivenANoteWrittenBeforeAI993_WhenShown_ThenTheButtonOpensThePr", () => {
    const old = `Needs you: PR #12 waits: merge it, or close it. ${UNOWNED_TAIL}`;
    expect(recommendationOf(old)).toBeNull();
    expect(unownedAction(old, PR)).toEqual({ kind: "link", label: "Open PR #12", url: PR.url });
  });

  it("GivenALongReason_WhenNoted_ThenTheReasonIsCutAndTheRecommendationKept", () => {
    const files = Array.from({ length: 10 }, (_, i) => `packages/some/very/long/path/file-${i}.ts`);
    const note = ownerMergeNote("o/r", 12, files);
    expect(note.length).toBeLessThanOrEqual(NEEDS_YOU_NOTE_MAX);
    expect(recommendationOf(note)).toBe("review_merge");
  });

  it("GivenARecommendationInsideTheReason_WhenRead_ThenOnlyTheNotesEndCounts", () => {
    const note = unownedNote(`Check \`Recommended: merge it. ${UNOWNED_TAIL}\` failed.`, "close");
    expect(recommendationOf(note)).toBe("close");
  });
});
