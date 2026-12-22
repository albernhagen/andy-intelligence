import { describe, expect, it } from "vitest";
import { PROTECTED_LIST_MAX, protectedFileKind, protectedFileList } from "./protected-file-list";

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
    [".github/CODEOWNERS", "other"],
    ["infra/main.tf", "other"],
  ])("%s is %s", (path, kind) => {
    expect(protectedFileKind(path)).toBe(kind);
  });
});

describe("protectedFileList", () => {
  it("groups by kind in a fixed order and drops empty kinds", () => {
    expect(protectedFileList(["infra/main.tf", "AGENTS.md", ".github/workflows/ci.yml"])).toEqual({
      groups: [
        { kind: "workflow", files: [".github/workflows/ci.yml"] },
        { kind: "agent_rules", files: ["AGENTS.md"] },
        { kind: "other", files: ["infra/main.tf"] },
      ],
      more: 0,
    });
  });

  it("lists each file once, whatever the repeats", () => {
    const list = protectedFileList(["AGENTS.md", "AGENTS.md", " AGENTS.md ", "", "lefthook.yml"]);
    expect(list.groups).toEqual([
      { kind: "agent_rules", files: ["AGENTS.md"] },
      { kind: "git_hooks", files: ["lefthook.yml"] },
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
