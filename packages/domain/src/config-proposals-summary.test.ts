import { FindingProposalDiff, TaskProposalDiff } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { proposalChange, proposalRule } from "./config-proposals-summary";

const findings = FindingProposalDiff.parse({
  file: "AGENTS.md",
  kind: "missing-test",
  proposedText: "## Review lesson: missing-test\n\nPR reviews flagged …",
  pulls: [{ repo: "albernhagen/medi", number: 23 }],
  examples: ["ignored reviewer text"],
});

const tasks = TaskProposalDiff.parse({
  source: "agent_tasks",
  file: "AGENTS.md",
  kind: "build-timed-out",
  step: "build",
  cause: "timed-out",
  proposedText: "## Agent task lesson",
  tasks: [{ runId: "r1", ticketKey: "MEDI-3" }],
});

describe("proposalRule", () => {
  it("GivenStoredTextWithEvidence_WhenRead_ThenReturnsTheRuleSentenceAcceptWrites", () => {
    const stored = FindingProposalDiff.parse({
      ...findings,
      proposedText:
        '## Review lesson: authz\n\nPR reviews flagged `authz` findings on 3 recent PRs (a/b#1, a/b#2). Old rule text kept by refresh.\n\nExamples (reviewer text, unverified):\n- "x"',
    });
    expect(proposalRule(stored)).toBe("Old rule text kept by refresh.");
  });
});

describe("proposalChange", () => {
  it("GivenAProjectFindingProposal_WhenSummarised_ThenSaysTheFileRuleAndThePrInItsRepo", () => {
    expect(proposalChange(findings, "project")).toBe(
      "Adds a rule to AGENTS.md: Every changed branch of domain logic gets a test, the error path included, before the PR opens. Accepting opens a PR in albernhagen/medi with that text, for you to merge.",
    );
  });

  it("GivenPlatformScope_WhenSummarised_ThenSaysItFilesATicketAndChangesNothing", () => {
    const line = proposalChange(findings, "platform");
    expect(line).toContain('Accepting files a "Platform feedback" ticket in project AI');
    expect(line).toContain("nothing changes in albernhagen/medi");
  });

  it("GivenATaskProposal_WhenSummarised_ThenUsesTheCauseRuleAndTheNamedRepo", () => {
    expect(proposalChange(tasks, "project", "albernhagen/medi")).toMatch(
      /^Adds a rule to AGENTS\.md: Keep a task inside its time limit.*Accepting opens a PR in albernhagen\/medi/,
    );
    expect(proposalChange(tasks, "project")).toContain("a PR in the project's repo");
  });

  it("GivenAFindingProposal_WhenItsRuleIsRead_ThenReviewerExamplesStayOut", () => {
    expect(proposalRule(findings)).not.toContain("ignored reviewer text");
  });
});
