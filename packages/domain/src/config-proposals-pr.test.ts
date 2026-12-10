import { describe, expect, it } from "vitest";
import { FileProposal, TaskProposalDiff } from "@andy/contracts";
import { pendingConfigChange } from "@andy/contracts/testing";
import { appendRules, ruleText, rulesBranch, rulesPullRequest } from "./config-proposals-pr";

describe("appendRules", () => {
  it("GivenNoFile_WhenARuleIsAppended_ThenTheFileIsTheRule", () => {
    expect(appendRules(null, ["## A"])).toEqual({ content: "## A\n", added: ["## A"] });
  });

  it("GivenAFileWithTrailingSpace_WhenTwoRulesAreAppended_ThenEachFollowsOneBlankLine", () => {
    expect(appendRules("# Rules\n\n\n", ["## A", "## B"]).content).toBe(
      "# Rules\n\n## A\n\n## B\n",
    );
  });

  it("GivenARuleAlreadyThere_WhenAppended_ThenItIsSkipped", () => {
    expect(appendRules("# Rules\n\n## A\n", ["## A", "## B"])).toEqual({
      content: "# Rules\n\n## A\n\n## B\n",
      added: ["## B"],
    });
  });
});

describe("rulesBranch", () => {
  it.each(["001796450535620-000000-73f2197d", "CC_1", "-x", "a".repeat(80)])(
    "GivenTheId%s_WhenNamed_ThenAValidProposalBranch",
    (id) => {
      const branch = rulesBranch([id]);
      expect(branch.startsWith("agent-rules/")).toBe(true);
      expect(FileProposal.shape.branch.safeParse(branch).success).toBe(true);
    },
  );
});

describe("rulesBranch batches", () => {
  it("GivenTheSameIdsInAnyOrder_WhenNamed_ThenTheSameBranch_AndAnotherBatchDiffers", () => {
    expect(rulesBranch(["b", "a"])).toBe(rulesBranch(["a", "b"]));
    expect(rulesBranch(["a"])).not.toBe(rulesBranch(["a", "b"]));
  });
});

describe("ruleText", () => {
  it("GivenAnAgentTaskProposal_WhenRendered_ThenItsFixedTextComesBackWhole", () => {
    const diff = TaskProposalDiff.parse({
      source: "agent_tasks",
      file: "AGENTS.md",
      kind: "build-timed-out",
      step: "build",
      cause: "timed-out",
      proposedText: "## Task lesson\n\nSplit big tickets.\n",
      tasks: [{ runId: "r1", ticketKey: "AI-1" }],
    });
    expect(ruleText(diff)).toBe("## Task lesson\n\nSplit big tickets.");
  });
});

describe("rulesPullRequest", () => {
  const diff = TaskProposalDiff.parse({
    source: "agent_tasks",
    file: "AGENTS.md",
    kind: "build-timed-out",
    step: "build",
    cause: "timed-out",
    proposedText: "## Task lesson\n\nSplit big tickets.\n",
    tasks: [{ runId: "r1", ticketKey: "AI-1" }],
  });
  const change = pendingConfigChange({ diff });

  it("GivenAutopilotAccepted_WhenThePrIsWritten_ThenItSaysAutopilotNotAndy", () => {
    const pr = rulesPullRequest("AI", "AGENTS.md", [{ change, diff }], "Autopilot");
    expect(pr.body).toContain("Autopilot accepted");
    expect(pr.body).not.toContain("Andy accepted");
    expect(rulesPullRequest("AI", "AGENTS.md", [{ change, diff }]).body).toContain("Andy accepted");
  });
});
