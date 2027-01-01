import { describe, expect, it } from "vitest";
import type { NeedsYouCause } from "@andy/contracts";
import { needsYouAction } from "./action";
import { needsYouAdvice } from "./advice";
import { questionsFlag } from "./questions";
import { AT } from "./testlib";

describe("questionsFlag", () => {
  it("GivenWaitingOrNot_WhenBuilt_ThenFlaggedWithTheQuestionsOrCleared", () => {
    expect(questionsFlag(true, new Date(AT))).toMatchObject({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "questions" },
    });
    expect(questionsFlag(false, new Date(AT))).toEqual({ needsAttention: false });
  });
});

describe("needsYouAction for refine (AI-656)", () => {
  const flagged = (cause: NeedsYouCause, note = "n") =>
    needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause, note, at: AT },
    })!;

  it("GivenRefineHasNothingLeftToAskOrHitItsCap_WhenActed_ThenRefineWithClaudeNotAnotherRun", () => {
    for (const cause of ["not_ready", "refine_cap"] as const) {
      expect(needsYouAction(flagged(cause), null), cause).toEqual({
        kind: "refine_chat",
        label: "Refine with Claude",
      });
    }
  });

  it("GivenAnEpicRefineHasNothingLeftToAsk_WhenActed_ThenItsFieldsNotAChatItDoesntHave", () => {
    for (const cause of ["not_ready", "refine_cap"] as const) {
      const epic = needsYouAdvice({
        needsAttention: true,
        needsYouReason: { kind: "system", cause, note: "n", at: AT },
        type: "epic",
      })!;
      expect(needsYouAction(epic, null), cause).toEqual({
        kind: "fields",
        label: "Fill the missing fields",
      });
    }
  });
});

describe("not_ready points at its held questions (AI-1000)", () => {
  const heldGap = (id: string, answer: string | null = "Refuse on configured projects") => ({
    id,
    text: "Guard: refuse on configured projects.",
    question: "Should the tool refuse, or read the config?",
    options: [],
    cost: "direction" as const,
    confidence: "unsure" as const,
    demotedBy: "daily_cap" as const,
    runId: "r1",
    status: "assumed" as const,
    questionId: null,
    answeredAt: null,
    settledBy: null,
    createdAt: AT,
    context: null,
    choices: [],
    recommendation: answer === null ? null : { answer, reason: "No new credential." },
  });
  const ready = {
    type: "feature" as const,
    body: "Why.",
    acceptanceCriteria: ["WHEN x the tool shall refuse"],
    size: "M" as const,
    sizeReason: "Small guard.",
  };
  const notReady = (
    fields: Partial<typeof ready> | { sizeReason: null },
    held: ReturnType<typeof heldGap>[],
  ) =>
    needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "not_ready", note: "n", at: AT },
      ...ready,
      ...fields,
      refineAssumptions: held,
    })!;

  it("GivenOnlyHeldQuestionsMissing_WhenActed_ThenAcceptTheRecommendationNotTheChat", () => {
    const advice = notReady({}, [heldGap("a1")]);
    expect(advice.heldOnly).toBe(true);
    expect(advice.headline).toBe("A held question keeps it out of Ready");
    expect(advice.nextStep).toContain("Accept the recommended answer");
    expect(advice.held).toEqual([
      {
        id: "a1",
        question: "Should the tool refuse, or read the config?",
        recommendation: "Refuse on configured projects",
      },
    ]);
    expect(needsYouAction(advice, null)).toEqual({
      kind: "accept_assumption",
      label: "Accept the recommendation",
      assumptionId: "a1",
    });
  });

  // AI-1008: the status line no longer names the cap (ADR-0087), so the box does.
  it("GivenAHeldQuestion_WhenAdvised_ThenTheBoxNamesTheCapThatHoldsIt", () => {
    expect(notReady({}, [heldGap("a1")]).nextStep).toContain(
      "Held by the project's daily question cap: it is asked when the cap allows.",
    );
    const perTicket = { ...heldGap("a1"), demotedBy: "ticket_cap" as never };
    expect(notReady({}, [perTicket]).nextStep).toContain(
      "Held by the limit of questions per ticket: it is asked when the cap allows.",
    );
  });

  it("GivenAHeldQuestionWithNoRecommendation_WhenListed_ThenTheAssumptionIsWhatAcceptKeeps", () => {
    expect(notReady({}, [heldGap("a1", null)]).held[0]?.recommendation).toBe(
      "Guard: refuse on configured projects.",
    );
  });

  it("GivenOnlyFieldsMissing_WhenActed_ThenRefineWithClaude", () => {
    const advice = notReady({ sizeReason: null }, []);
    expect(advice.held).toEqual([]);
    expect(needsYouAction(advice, null)).toEqual({
      kind: "refine_chat",
      label: "Refine with Claude",
    });
  });

  it("GivenFieldsAndAHeldQuestionMissing_WhenActed_ThenRefineWithClaudeAndTheHeldQuestionListed", () => {
    const advice = notReady({ acceptanceCriteria: [] }, [heldGap("a1"), heldGap("a2")]);
    expect(advice.heldOnly).toBe(false);
    expect(advice.held.map((h) => h.id)).toEqual(["a1", "a2"]);
    expect(advice.nextStep).toContain("The 2 held questions below also need accepting or asking");
    expect(advice.nextStep).toContain(
      "Held by the project's daily question cap: each is asked when the cap allows.",
    );
    expect(needsYouAction(advice, null)?.kind).toBe("refine_chat");
  });

  it("GivenAnAcceptedOrReversibleGap_WhenAdvised_ThenNothingHeld", () => {
    const advice = notReady({}, [
      { ...heldGap("a1"), status: "accepted" as never },
      { ...heldGap("a2"), cost: "reversible" as never },
    ]);
    expect(advice.held).toEqual([]);
    expect(needsYouAction(advice, null)?.kind).toBe("refine_chat");
  });

  it("GivenAnEpicWithOnlyAHeldQuestion_WhenActed_ThenAcceptNotFields", () => {
    const advice = notReady({ type: "epic" as never }, [heldGap("a1")]);
    expect(advice.heldOnly).toBe(true);
    expect(needsYouAction(advice, null)?.kind).toBe("accept_assumption");
  });

  it("GivenAHeldQuestionAndAnAskedOne_WhenActed_ThenAcceptDoesntLead", () => {
    const asked = { ...heldGap("a2"), status: "promoted" as never };
    const advice = notReady({}, [heldGap("a1"), asked]);
    expect(advice.heldOnly).toBe(false);
    expect(needsYouAction(advice, null)?.kind).toBe("refine_chat");
  });

  it("GivenTheReadyFieldsWerentRead_WhenAdvised_ThenTheChatStaysTheAction", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "not_ready", note: "n", at: AT },
      refineAssumptions: [heldGap("a1")],
    })!;
    expect(advice.held).toHaveLength(1);
    expect(needsYouAction(advice, null)?.kind).toBe("refine_chat");
  });
});

describe("a flag the removed Tolerance guard left (AI-1543)", () => {
  it("GivenAStoredToleranceLoweredFlag_WhenActed_ThenMoveToDoneAndTheStepSaysRestoreIsGone", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "tolerance_lowered", note: "n", at: AT },
    })!;
    expect(advice.nextStep).toContain("The Tolerance stays as it is now");
    expect(needsYouAction(advice, null)).toEqual({
      kind: "move",
      to: "done",
      label: "Move to Done",
    });
  });
});
