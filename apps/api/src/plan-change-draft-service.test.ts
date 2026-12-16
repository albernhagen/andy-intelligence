import type { PlanChange } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import type { ChatTurnOutcome } from "./chat-service";
import { decidePlanChange } from "./plan-change";
import { PlanChangeDraftService } from "./plan-change-draft-service";

/** AI-774: Plan this change's one model turn, and send back's redraft. */

const OWNER = "user:andy-uid";
const run = { id: "run-1" } as never;

function setup(outcome: ChatTurnOutcome | null) {
  const plans = {
    startDraft: vi.fn(async () => ({ project: {} as never, data: "{}" })),
    finishDraft: vi.fn(async () => ({ status: "proposed" }) as PlanChange),
    failDraft: vi.fn(async () => null),
  };
  const chat = outcome ? { turn: vi.fn(async () => outcome) } : null;
  return { plans, chat, drafts: new PlanChangeDraftService(plans, chat) };
}

const done = (over: Partial<Extract<ChatTurnOutcome, { kind: "done" }>>): ChatTurnOutcome => ({
  kind: "done",
  run,
  text: "Drafted.",
  stop: "end",
  toolInput: null,
  spentMicroUsd: 1,
  ...over,
});

describe("PlanChangeDraftService (AI-774)", () => {
  it("stores a cut-off turn as failed with the reason, for Try again", async () => {
    const { plans, drafts } = setup(done({ stop: "max_tokens" }));
    const result = await drafts.draft("trl", OWNER);
    expect(result).toEqual({ kind: "failed", reason: expect.stringMatching(/cut off/) });
    expect(plans.failDraft).toHaveBeenCalledWith("trl", expect.stringMatching(/cut off/));
    expect(plans.finishDraft).not.toHaveBeenCalled();
  });

  it("stores a failed turn, and a draft that fails its check, as failed", async () => {
    const failed = setup({ kind: "failed", run, reason: "the model timed out", spentMicroUsd: 0 });
    expect(await failed.drafts.draft("trl", OWNER)).toEqual({
      kind: "failed",
      reason: "the model timed out",
    });
    const bad = setup(done({ toolInput: { summary: "no overview" } }));
    expect(await bad.drafts.draft("trl", OWNER)).toMatchObject({ kind: "failed" });
    expect(bad.plans.failDraft).toHaveBeenCalled();
  });

  it("fails with the reason when chat isn't set up, before any call", async () => {
    const { plans, drafts } = setup(null);
    expect(await drafts.draft("trl", OWNER)).toMatchObject({ kind: "failed" });
    expect(plans.failDraft).toHaveBeenCalled();
  });

  it("send back redrafts with the note", async () => {
    const { plans, drafts } = setup(done({ stop: "max_tokens" }));
    const view = vi.fn(async () => ({ planChange: { status: "failed" } as PlanChange }));
    const approve = vi.fn();
    const result = await decidePlanChange(
      { approve, view } as never,
      drafts,
      "trl",
      { decision: "rejected", reason: "Fewer epics" },
      OWNER,
    );
    expect(plans.startDraft).toHaveBeenCalledWith("trl", OWNER, "Fewer epics");
    expect(approve).not.toHaveBeenCalled();
    expect(result.draft?.kind).toBe("failed");
  });
});
