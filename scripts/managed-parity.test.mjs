import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkRepo, namedActions, parityProblems } from "./managed-parity.mjs";

const base = () => ({
  workflows: ["ci.yml", "agent-run.yml", "claude-executor.yml", "firestore-suite.yml"],
  templateWorkflows: ["agent-run.yml"],
  actions: ["ci-check", "agent-review-prepare"],
  manifest: {
    source: "acme/platform",
    managed: [
      { path: ".github/workflows/ci.yml", from: ".github/workflows/ci.yml" },
      { path: ".github/workflows/agent-run.yml", from: "template/.github/workflows/agent-run.yml" },
    ],
  },
  parity: { sourceOnly: { ".github/workflows/firestore-suite.yml": "Control plane only." } },
  managedSources: {
    "template/.github/workflows/agent-run.yml":
      "uses: acme/platform/.github/workflows/claude-executor.yml@main",
  },
  inventory:
    "| CI | `platform/actions/ci-check` | A |\n| Reviews | `platform/actions/agent-review-*` |",
});

describe("parityProblems", () => {
  it("GivenEveryPieceDeclared_WhenChecked_ThenNoProblems", () => {
    expect(parityProblems(base())).toEqual([]);
  });

  it("GivenANewWorkflowNotCarriedOrListed_WhenChecked_ThenNamesItAndTheFix", () => {
    const input = base();
    input.workflows.push("new-guard.yml");
    const [problem, ...rest] = parityProblems(input);
    expect(rest).toEqual([]);
    expect(problem).toContain(".github/workflows/new-guard.yml");
    expect(problem).toContain("platform/baseline/manifest.json");
    expect(problem).toContain("platform/baseline/parity.json sourceOnly");
  });

  it("GivenASourceOnlyWorkflowWithAnEmptyReason_WhenChecked_ThenFails", () => {
    const input = base();
    input.parity.sourceOnly[".github/workflows/firestore-suite.yml"] = "  ";
    expect(parityProblems(input)).toHaveLength(1);
  });

  it("GivenAReusableWorkflowCalledByAManagedFile_WhenChecked_ThenItCountsAsCarried", () => {
    const input = base();
    input.managedSources = {};
    expect(parityProblems(input)[0]).toContain("claude-executor.yml");
  });

  it("GivenASourceOnlyEntryThatIsAlsoManaged_WhenChecked_ThenAsksToDropIt", () => {
    const input = base();
    input.parity.sourceOnly[".github/workflows/ci.yml"] = "stale";
    expect(parityProblems(input)).toEqual([
      expect.stringContaining(".github/workflows/ci.yml: carried to managed projects"),
    ]);
  });

  it("GivenASourceOnlyEntryForAMissingWorkflow_WhenChecked_ThenAsksToDropIt", () => {
    const input = base();
    input.parity.sourceOnly[".github/workflows/gone.yml"] = "old";
    expect(parityProblems(input)).toEqual([
      expect.stringContaining("gone.yml, which doesn't exist"),
    ]);
  });

  it("GivenATemplateWorkflowNoManagedEntryUses_WhenChecked_ThenFails", () => {
    const input = base();
    input.templateWorkflows.push("orphan.yml");
    expect(parityProblems(input)).toEqual([
      expect.stringContaining("template/.github/workflows/orphan.yml"),
    ]);
  });

  it("GivenAnActionMissingFromTheInventory_WhenChecked_ThenNamesIt", () => {
    const input = base();
    input.actions.push("new-scan");
    expect(parityProblems(input)).toEqual([
      expect.stringContaining("platform/actions/new-scan: not in the ARCHITECTURE §8.1"),
    ]);
  });
});

describe("namedActions", () => {
  it("GivenBracesAndGlobs_WhenRead_ThenExpandsThem", () => {
    const text =
      "`platform/actions/{codeql,dependency-review}` and `platform/actions/agent-review-*`, " +
      "then platform/actions/e2e, and more";
    const named = namedActions(text, ["agent-review-prepare", "agent-review-finish", "other"]);
    expect([...named].sort()).toEqual([
      "agent-review-finish",
      "agent-review-prepare",
      "codeql",
      "dependency-review",
      "e2e",
    ]);
  });
});

describe("checkRepo", () => {
  it("GivenThisRepo_WhenChecked_ThenEveryWorkflowAndActionIsDeclared", () => {
    expect(checkRepo(join(import.meta.dirname, ".."))).toEqual([]);
  });
});
