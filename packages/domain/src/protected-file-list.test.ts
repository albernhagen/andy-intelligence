import { describe, expect, it } from "vitest";
import { KEPT_PATHS, KEPT_UNLESS_AUTOPILOT_PATHS } from "./merge-paths";
import {
  PROTECTED_FILE_ASK,
  PROTECTED_LIST_MAX,
  protectedFileKind,
  protectedFileList,
} from "./protected-file-list";

describe("protectedFileKind", () => {
  it.each([
    [".github/workflows/ci.yml", "workflow"],
    ["template/.github/workflows/ci.yml", "workflow"],
    ["AGENTS.md", "agent_rules"],
    ["packages/contracts/CLAUDE.md", "agent_rules"],
    [".claude/settings.json", "agent_rules"],
    [".mcp.json", "agent_rules"],
    ["platform/procedures/build.md", "agent_rules"],
    ["lefthook.yml", "git_hooks"],
    [".husky/pre-commit", "git_hooks"],
    [".github/CODEOWNERS", "merge_rules"],
    ["packages/domain/src/gate.ts", "merge_rules"],
    ["packages/domain/src/merge-verdict.ts", "merge_rules"],
    ["platform/baseline/github/rulesets/protect-main.json", "merge_rules"],
    ["platform/procedures/adversarial-review.md", "review"],
    ["scripts/review-gate.mjs", "review"],
    ["platform/actions/agent-review-finish/action.yml", "review"],
    ["apps/api/src/project-access.ts", "access"],
    ["apps/api/src/github/token.ts", "access"],
    ["packages/domain/src/run-gate.ts", "access"],
    ["platform/executor/profile.json", "access"],
    ["packages/store/firestore.rules", "access"],
    ["apps/web/src/auth/session.ts", "access"],
    ["infra/main.tf", "infra"],
    ["apps/api/infra/main.tf", "infra"],
    ["apps/api/src/app.ts", "other"],
  ])("%s is %s", (path, kind) => {
    expect(protectedFileKind(path)).toBe(kind);
  });
});

describe("protectedFileList", () => {
  it("groups by kind in a fixed order and drops empty kinds", () => {
    expect(protectedFileList(["infra/main.tf", "AGENTS.md", ".github/workflows/ci.yml"])).toEqual({
      groups: [
        { kind: "workflow", files: [".github/workflows/ci.yml"], ...PROTECTED_FILE_ASK.workflow },
        { kind: "agent_rules", files: ["AGENTS.md"], ...PROTECTED_FILE_ASK.agent_rules },
        { kind: "infra", files: ["infra/main.tf"], ...PROTECTED_FILE_ASK.infra },
      ],
      more: 0,
    });
  });

  it("lists each file once, whatever the repeats", () => {
    const list = protectedFileList(["AGENTS.md", "AGENTS.md", " AGENTS.md ", "", "lefthook.yml"]);
    expect(list.groups.map((g) => [g.kind, g.files])).toEqual([
      ["agent_rules", ["AGENTS.md"]],
      ["git_hooks", ["lefthook.yml"]],
    ]);
    expect(list.more).toBe(0);
  });

  it("keeps the first 50 distinct files and counts the rest", () => {
    const paths = Array.from({ length: 60 }, (_, i) => `infra/f${i}.tf`);
    const list = protectedFileList([...paths, ...paths]);
    expect(list.groups.flatMap((g) => g.files)).toHaveLength(PROTECTED_LIST_MAX);
    expect(list.groups[0]!.files[0]).toBe("infra/f0.tf");
    expect(list.more).toBe(10);
  });

  it("is empty for no files", () => {
    expect(protectedFileList([])).toEqual({ groups: [], more: 0 });
  });
});

describe("PROTECTED_FILE_ASK (ADR-0659)", () => {
  it("GivenEveryKeptPath_WhenGrouped_ThenItHasASpecificAsk", () => {
    // A concrete file for each kept glob: `*` and `**` filled with a plain name.
    const sample = (glob: string) =>
      glob
        .replace(/^\*\*\//, "")
        .replace(/\*\*/g, "x/y")
        .replace(/\*/g, "x");
    const all = [...KEPT_PATHS, ...KEPT_UNLESS_AUTOPILOT_PATHS];
    expect(all.filter((g) => protectedFileKind(sample(g)) === "other")).toEqual([]);
    expect(protectedFileKind("platform/baseline/files.mjs")).toBe("baseline");
    expect(protectedFileKind("platform/baseline/github/ruleset.json")).toBe("merge_rules");
  });
});
