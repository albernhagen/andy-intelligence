import { describe, expect, it } from "vitest";
import { finishedOverTurnCap as executorRule } from "./executor-report.mjs";
import { finishedOverTurnCap, overLimitFindings } from "./review-answer.mjs";

const finding = {
  severity: "should-fix",
  kind: "edge-case",
  title: "t",
  scenario: "s",
  recommendation: "r",
};
const answer = (over = {}) => ({ summary: "ok", findings: [{ ...finding, ...over }] });
const result = (over = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 101,
  structured_output: answer(),
  ...over,
});
const read = (over = {}, run = {}) =>
  overLimitFindings({
    role: "adversarial",
    outcome: "failure",
    maxTurns: 100,
    messages: [{ type: "system" }, result(over)],
    ...run,
  });

describe("AI-1447: the answer of a review that finished past its turn limit", () => {
  it("GivenAFinishedAnswerPastTheLimit_WhenRead_ThenItIsReturned", () => {
    expect(JSON.parse(read())).toEqual(answer());
  });

  it("GivenACleanSecurityAnswer_WhenRead_ThenItIsReturned", () => {
    const clean = { summary: "ok", access: { wider: false, why: "" }, findings: [] };
    expect(JSON.parse(read({ structured_output: clean }, { role: "security" }))).toEqual(clean);
  });

  it.each([
    ["was cut off", { subtype: "error_max_turns" }],
    ["ended in an error", { is_error: true }],
    ["was within the limit", { num_turns: 100 }],
    ["has no findings", { structured_output: undefined }],
  ])("GivenARunThat %s_WhenRead_ThenNothing", (_, over) => {
    expect(read(over)).toBe("");
  });

  it.each([
    ["the step succeeded", { outcome: "success" }],
    ["the step was cancelled", { outcome: "cancelled" }],
    ["the limit is unknown", { maxTurns: Number.NaN }],
    ["the execution file is unreadable", { messages: null }],
    ["the log has no result", { messages: [{ type: "system" }] }],
  ])("Given %s_WhenRead_ThenNothing", (_, run) => {
    expect(read({}, run)).toBe("");
  });

  it("GivenTheExecutorsOverLimitRule_WhenCompared_ThenItIsTheSameCode", () => {
    expect(finishedOverTurnCap.toString()).toBe(executorRule.toString());
  });

  it.each([
    ["not an object", "text"],
    ["without a summary", { findings: [] }],
    ["whose findings are no list", { summary: "ok", findings: {} }],
    ["with another reviewer's severity", answer({ severity: "high" })],
    ["with an unknown kind", answer({ kind: "made-up" })],
    ["with a finding missing a field", { summary: "ok", findings: [{ severity: "blocker" }] }],
    ["with a line that is no number", answer({ line: "3" })],
  ])("GivenAnAnswer %s_WhenRead_ThenNothing", (_, structured_output) => {
    expect(read({ structured_output })).toBe("");
  });
});
