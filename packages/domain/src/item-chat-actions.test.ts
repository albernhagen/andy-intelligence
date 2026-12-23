import { ITEM_CHAT_LIMITS, type ChatProposal } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  chatActionSummary,
  checkChatProposals,
  neverChatAction,
  proposeActionsTool,
  type ChatActionArgsCheck,
} from "./item-chat-actions";
import { ITEM_CHAT_SYSTEM, itemChatContext } from "./item-chat";

const AT = "2026-12-23T10:00:00.000Z";
let n = 0;
const at = { runId: "run-1", anchorVersion: "v1", now: AT, newId: () => `p${++n}` };

/** Accepts `comment_ticket` with a string body; refuses anything else. */
const check: ChatActionArgsCheck = (tool, args) => {
  if (tool !== "comment_ticket") return { ok: false, reason: `${tool} isn't an action` };
  const a = args as { ticket?: unknown; body?: unknown };
  return typeof a.body === "string"
    ? { ok: true, args: { ticket: a.ticket, body: a.body } }
    : { ok: false, reason: "body: required" };
};

describe("checkChatProposals", () => {
  it("GivenAValidProposal_WhenChecked_ThenItIsProposedWithItsRunVersionAndSummary", () => {
    const [p] = checkChatProposals(
      { actions: [{ tool: "comment_ticket", args: { ticket: "AI-7", body: "hi" }, why: " Why " }] },
      check,
      at,
    );
    expect(p).toMatchObject({
      tool: "comment_ticket",
      args: { ticket: "AI-7", body: "hi" },
      why: "Why",
      summary: "Comment on AI-7",
      runId: "run-1",
      anchorVersion: "v1",
      status: "proposed",
      result: null,
      settledAt: null,
    });
  });

  it("GivenAnUnknownToolBadArgsNoToolOrLongArgs_WhenChecked_ThenEachIsDroppedWithItsReason", () => {
    const proposals = checkChatProposals(
      {
        actions: [
          { tool: "merge_pr", args: {}, why: "x" },
          { tool: "comment_ticket", args: { ticket: "AI-7" }, why: "x" },
          { args: {}, why: "x" },
          { tool: "comment_ticket", args: { body: "x".repeat(ITEM_CHAT_LIMITS.args) }, why: "x" },
        ],
      },
      check,
      at,
    );
    expect(proposals.map((p) => [p.status, p.result])).toEqual([
      ["dropped", "Dropped: merge_pr isn't an action"],
      ["dropped", "Dropped: body: required"],
      ["dropped", "Dropped: no tool named"],
      ["dropped", `Dropped: its args are over ${ITEM_CHAT_LIMITS.args} characters`],
    ]);
    expect(proposals.every((p) => p.settledAt === AT && Object.keys(p.args).length === 0)).toBe(
      true,
    );
  });

  it("GivenMoreThanTheTurnCap_WhenChecked_ThenTheRestAreDropped", () => {
    const one = { tool: "comment_ticket", args: { ticket: "AI-7", body: "x" }, why: "x" };
    const proposals = checkChatProposals(
      { actions: Array.from({ length: ITEM_CHAT_LIMITS.proposalsPerTurn + 2 }, () => one) },
      check,
      at,
    );
    expect(proposals.filter((p) => p.status === "proposed")).toHaveLength(
      ITEM_CHAT_LIMITS.proposalsPerTurn,
    );
    expect(proposals.at(-1)!.result).toMatch(/over 5 proposals/);
  });

  it.each([null, "text", { actions: "no" }])(
    "GivenNoListOfActions_WhenChecked_ThenNone",
    (input) => {
      expect(checkChatProposals(input, check, at)).toEqual([]);
    },
  );
});

describe("chat action rules", () => {
  it.each([
    "merge_pr",
    "promote",
    "rollback",
    "set_setting",
    "confirm_routing",
    "cancel_ticket",
    "archive_ticket",
    "revert_spend_cap_change",
    "pause_project",
    "set_secret",
  ])("GivenTheNeverListTool_%s_WhenAsked_ThenItCanNeverBeAChatAction", (tool) => {
    expect(neverChatAction(tool)).toBe(true);
  });

  it.each([
    "build",
    "refine",
    "edit_ticket",
    "move_ticket",
    "comment_ticket",
    "answer_question",
    "create_ticket",
  ])("GivenTheStartingTool_%s_WhenAsked_ThenItMayBeAChatAction", (tool) => {
    expect(neverChatAction(tool)).toBe(false);
  });

  it.each([
    ["build", { ticket: "AI-7" }, "Start a build task on AI-7"],
    ["build", { ticket: "AI-7", fresh: true }, "Close AI-7's PR and start a fresh build"],
    ["move_ticket", { ticket: "AI-7", to: "ready" }, "Move AI-7 to ready"],
    ["edit_ticket", { ticket: "AI-7", title: "T", body: "B" }, "Edit AI-7: title, body"],
    ["create_ticket", { project: "AI", title: "Fix it" }, "Create a ticket in AI: Fix it"],
    ["answer_question", { questionId: "q1" }, "Answer question q1"],
  ])("GivenTool_%s_WhenSummarized_ThenPlainWordsFromItsArgs", (tool, args, text) => {
    expect(chatActionSummary(tool, args)).toBe(text);
  });

  it("GivenActions_WhenTheOutputToolIsBuilt_ThenEachToolIsOneItemShapeAndTheCapIsSet", () => {
    const tool = proposeActionsTool([
      { name: "build", description: "Starts a build.", argsSchema: { type: "object" } },
    ]);
    expect(tool.name).toBe("propose_actions");
    expect(tool.inputSchema).toMatchObject({
      properties: {
        actions: {
          maxItems: ITEM_CHAT_LIMITS.proposalsPerTurn,
          items: { anyOf: [{ properties: { tool: { const: "build" } } }] },
        },
      },
    });
  });

  it("GivenStoredProposals_WhenTheContextIsBuilt_ThenTheNextTurnSeesHowEachEnded", () => {
    const p: ChatProposal = {
      ...checkChatProposals(
        { actions: [{ tool: "comment_ticket", args: { ticket: "AI-7", body: "hi" }, why: "x" }] },
        check,
        at,
      )[0]!,
      status: "done",
      result: '{"comment":{}}',
    };
    const parts = itemChatContext({ project: { key: "AI", name: "AI" }, proposals: [p] });
    const part = parts.find((x) => x.title.startsWith("Actions proposed"));
    expect(part!.fields[0]![1]).toContain('(done: {"comment":{}})');
    expect(ITEM_CHAT_SYSTEM).toContain("propose_actions");
  });
});
