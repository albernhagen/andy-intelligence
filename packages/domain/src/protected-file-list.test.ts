import { describe, expect, it } from "vitest";
import { KEPT_PATHS, KEPT_UNLESS_AUTOPILOT_PATHS } from "./merge-paths";
import {
  PROTECTED_FILE_ASK,
  PROTECTED_FILE_KINDS,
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
    // AI-1506: each kind of file that grants access has its own ask.
    ["apps/api/src/auth.ts", "sign_in"],
    ["apps/api/src/project-access.ts", "project_access"],
    ["apps/api/src/project-access.test.ts", "project_access"],
    ["apps/api/src/github/token.ts", "tokens"],
    ["apps/api/src/github/agent-token-sync.ts", "tokens"],
    ["apps/api/src/github/run-gate-sweep.ts", "tokens"],
    ["packages/domain/src/run-gate.ts", "tokens"],
    ["platform/executor/profile.json", "sandbox"],
    ["scripts/executor-sandbox.mjs", "sandbox"],
    ["scripts/executor-publish.mjs", "sandbox"],
    ["scripts/executor-preview-check.mjs", "sandbox"],
    ["apps/api/src/firebase.ts", "sign_in"],
    ["apps/api/src/mcp/oauth.ts", "tokens"],
    ["apps/api/src/mcp/tokens.ts", "tokens"],
    ["apps/api/src/mcp/endpoint.ts", "tokens"],
    ["scripts/claude-token.mjs", "access"],
    ["apps/api/src/watchdog.ts", "access"],
    ["packages/store/firestore.rules", "access"],
    ["apps/web/src/auth/session.ts", "access"],
    ["infra/main.tf", "infra"],
    ["apps/api/infra/main.tf", "infra"],
    [".terraform-version", "infra"],
    // AI-1452: an access-like name under infra/ still gets the infrastructure ask.
    ["infra/control-plane/auth.tf", "infra"],
    ["infra/dns/.terraform.lock.hcl", "infra"],
    ["infra/dns/terraform.tfvars.example", "infra"],
    ["infra/modules/project-budget/kill-switch.workflow.yaml", "infra"],
    ["infra/deploy.sh", "infra_script"],
    ["infra/control-plane/scripts/migrate.mjs", "infra_script"],
    ["infra/control-plane/oauth.py", "infra_script"],
    ["infra/bin/apply", "infra_script"],
    ["infra/Makefile", "infra_script"],
    ["infra/AGENTS.md", "agent_rules"],
    ["apps/api/infra/deploy.sh", "infra_script"],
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
  it("GivenTerraformAndAScriptUnderInfra_WhenListed_ThenEachIsApartWithWhatToCheck", () => {
    // AI-1452.
    const { groups } = protectedFileList(["infra/main.tf", "infra/deploy.sh"]);
    expect(groups.map((g) => [g.kind, g.files])).toEqual([
      ["infra_script", ["infra/deploy.sh"]],
      ["infra", ["infra/main.tf"]],
    ]);
    const [script, terraform] = groups;
    expect(script!.controls).toMatch(/deploy workflows run them with cloud credentials after/i);
    for (const topic of [/new resources.*costs/i, /IAM and service accounts/, /secrets/i]) {
      expect(terraform!.check).toMatch(topic);
    }
    expect(terraform!.check).toMatch(/deletions/i);
  });

  it("GivenEveryAsk_WhenMeasured_ThenItFitsTheContract", () => {
    for (const kind of PROTECTED_FILE_KINDS) {
      const { label, controls, check } = PROTECTED_FILE_ASK[kind];
      expect(label.length).toBeLessThanOrEqual(80);
      expect(controls.length).toBeLessThanOrEqual(300);
      expect(check.length).toBeLessThanOrEqual(300);
    }
  });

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
