import { describe, expect, it } from "vitest";
import {
  assertSettingSubpath,
  assertSettingWrite,
  BaselineProposal,
  FileProposal,
  MAX_BASELINE_FILES,
} from "./index";

/** AI-107: what a proposed file may be; the App's credential writes it. */

const ok = {
  branch: "brief/ai-20261112080000-abcd1234",
  path: "docs/product/brief.md",
  content: "x",
  message: "m",
  title: "t",
  body: "",
};

describe("FileProposal path", () => {
  it.each(["docs/product/brief.md", "specs/weekly-summary.md", ".prettierrc.json", "a/.b/c.md"])(
    "GivenThePlainPath%s_WhenParsed_ThenAccepted",
    (path) => {
      expect(FileProposal.safeParse({ ...ok, path }).success).toBe(true);
    },
  );

  it.each([
    ".github/workflows/x.yml",
    ".GITHUB/x",
    ".claude/settings.json",
    ".github",
    "./.github/x",
    "a/../.github/x",
    "docs/./brief.md",
    "..",
    "/etc/passwd",
    "docs//brief.md",
    "docs\\brief.md",
    "%2Egithub/x",
    ".github%2Fx",
    "docs/%2e%2e/.github/x",
    "",
  ])("GivenTheUnsafePath%s_WhenParsed_ThenRefused", (path) => {
    expect(FileProposal.safeParse({ ...ok, path }).success).toBe(false);
  });
});

describe("BaselineProposal", () => {
  const base = { branch: "baseline/abc1234", message: "m", title: "t", body: "" };
  const withPath = (path: string) => ({ ...base, files: [{ path, content: "x" }] });

  it.each([
    ".github/dependabot.yml",
    ".github/CODEOWNERS",
    "lefthook.yml",
    ".andy/baseline.json",
    ".github/workflows/ci.yml",
    ".github/workflows/e2e.yaml",
    ".claude/settings.json",
  ])("GivenTheBaselinePath%s_WhenParsed_ThenAccepted", (path) => {
    expect(BaselineProposal.safeParse(withPath(path)).success).toBe(true);
  });

  it.each([
    ".GitHub/Workflows/x.yml",
    ".github/workflows/sub/x.yml",
    ".github/workflows/run.sh",
    ".github/workflows",
    ".claude/settings.local.json",
    ".claude/hooks/x.mjs",
    "a/../.github/workflows/x.yml",
    "/etc/passwd",
  ])("GivenTheHeldPath%s_WhenParsed_ThenRefused", (path) => {
    expect(BaselineProposal.safeParse(withPath(path)).success).toBe(false);
  });

  it("GivenTooManyFilesOrAnotherBranch_WhenParsed_ThenRefused", () => {
    const files = Array.from({ length: MAX_BASELINE_FILES + 1 }, (_, i) => ({
      path: `f${i}.md`,
      content: "x",
    }));
    expect(BaselineProposal.safeParse({ ...base, files }).success).toBe(false);
    expect(BaselineProposal.safeParse({ ...withPath("a.md"), branch: "brief/x" }).success).toBe(
      false,
    );
  });
});

describe("assertSettingWrite (AI-429)", () => {
  it.each([
    ["PATCH", "", { has_wiki: false }],
    ["PUT", "vulnerability-alerts", undefined],
    ["DELETE", "automated-security-fixes", undefined],
    ["PATCH", "code-scanning/default-setup", { state: "configured" }],
    ["PUT", "actions/permissions", {}],
    ["PUT", "actions/permissions/workflow", {}],
    ["POST", "labels", { name: "x" }],
    ["PATCH", "labels/security-accepted", { name: "security-accepted" }],
    ["POST", "rulesets", { name: "protect-main" }],
    ["PUT", "rulesets/123", { name: "protect-main" }],
    [
      "PUT",
      "environments/agent",
      { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
    ],
    [
      "PUT",
      "environments/agent",
      {
        wait_timer: 5,
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      },
    ],
    ["POST", "environments/agent/deployment-branch-policies", { name: "main", type: "branch" }],
    ["PUT", "environments/review", {}],
    ["POST", "environments/agent/deployment_protection_rules", { integration_id: 42 }],
    ["POST", "environments/review/deployment_protection_rules", { integration_id: 42 }],
    ["POST", "environments/preview-check/deployment_protection_rules", { integration_id: 42 }],
    ["PUT", "environments/preview", {}],
    ["POST", "environments/preview/deployment_protection_rules", { integration_id: 42 }],
  ])("GivenTheBaselineWrite%s %s_WhenChecked_ThenAccepted", (method, subpath, body) => {
    expect(() => assertSettingWrite(method, subpath, body)).not.toThrow();
  });

  it.each([
    ["DELETE", ""],
    ["DELETE", "rulesets/123"],
    ["PUT", "rulesets"],
    ["DELETE", "labels/x"],
    ["PUT", "collaborators/someone"],
    ["POST", "hooks"],
    ["PUT", "rulesets/123?x=1"],
    ["PATCH", "contents/README.md"],
    ["PUT", "environments/production"],
    ["DELETE", "environments/agent"],
    ["PUT", "environments/agent/secrets/X"],
    ["POST", "environments/review/deployment-branch-policies"],
    ["DELETE", "environments/review"],
    ["PUT", "environments/preview-check"],
    ["POST", "environments/preview-check/deployment-branch-policies"],
    ["DELETE", "environments/preview"],
    ["POST", "environments/preview/deployment-branch-policies"],
    ["PUT", "environments/preview/secrets/X"],
    ["POST", "environments/production/deployment_protection_rules"],
    ["DELETE", "environments/agent/deployment_protection_rules/1"],
  ])("GivenTheWrite%s %s_WhenChecked_ThenRefused", (method, subpath) => {
    expect(() => assertSettingWrite(method, subpath, {})).toThrow(/not allowed|unsafe/);
  });

  it.each(["name", "archived", "private", "visibility", "default_branch", "owner"])(
    "GivenARepoPatchChanging%s_WhenChecked_ThenRefused",
    (field) => {
      expect(() => assertSettingWrite("PATCH", "", { [field]: "x" })).toThrow(/may not change/);
    },
  );
});

describe("assertSettingSubpath", () => {
  it.each(["", "rulesets?includes_parents=false", "labels/security-accepted", "labels/a%20b"])(
    "GivenTheSafeSubpath%s_WhenChecked_ThenAccepted",
    (subpath) => {
      expect(() => assertSettingSubpath(subpath)).not.toThrow();
    },
  );

  it.each(["../x", "/user", "a//b", "a?b#c", "%2e%2e/x", "a%2fb", "https://x"])(
    "GivenTheUnsafeSubpath%s_WhenChecked_ThenRefused",
    (subpath) => {
      expect(() => assertSettingSubpath(subpath)).toThrow(/unsafe/);
    },
  );
});

describe("FileProposal extra files (AI-412, AI-494)", () => {
  const withExtra = (path: string) => ({ ...ok, extraFiles: [{ path, content: "x" }] });

  it.each([
    "docs/product/research.md",
    "docs/architecture/overview.md",
    "docs/architecture/adr/0001-architecture-from-the-brief.md",
    "AGENTS.md",
  ])("GivenTheExtraPath%s_WhenParsed_ThenAccepted", (path) => {
    expect(FileProposal.safeParse(withExtra(path)).success).toBe(true);
  });

  it.each([
    "CLAUDE.md",
    "docs/AGENTS.md",
    ".github/AGENTS.md",
    "docs/architecture/other.md",
    "docs/architecture/adr/1-x.md",
    "docs/architecture/adr/0001-X.md",
    "package.json",
    "lefthook.yml",
  ])("GivenTheExtraPath%s_WhenParsed_ThenRefused", (path) => {
    expect(FileProposal.safeParse(withExtra(path)).success).toBe(false);
  });
});

describe("assertSettingWrite agent environment (AI-564)", () => {
  const custom = { protected_branches: false, custom_branch_policies: true };
  it.each([
    ["no body", undefined],
    ["every branch", { deployment_branch_policy: null }],
    ["protected branches", { deployment_branch_policy: { ...custom, protected_branches: true } }],
    ["an extra policy field", { deployment_branch_policy: { ...custom, x: 1 } }],
    ["another field", { deployment_branch_policy: custom, name: "x" }],
    ["a malformed wait timer", { deployment_branch_policy: custom, wait_timer: "5" }],
    [
      "a malformed reviewer",
      { deployment_branch_policy: custom, reviewers: [{ type: "Bot", id: 1 }] },
    ],
  ])("GivenAnEnvironmentPutWith%s_WhenChecked_ThenRefused", (_, body) => {
    expect(() => assertSettingWrite("PUT", "environments/agent", body)).toThrow();
  });

  // AI-1483 (ADR-0734): each Terraform environment's PUT is exactly its rules.
  const reviewers = [{ type: "User", id: 7 }];
  const self = { prevent_self_review: false };
  const planApproval = { wait_timer: 0, reviewers, ...self, deployment_branch_policy: null };
  it.each([
    ["PUT", "plan", {}],
    ["POST", "plan/deployment_protection_rules", { integration_id: 42 }],
    ["PUT", "plan-approval", planApproval],
    ["PUT", "apply", { reviewers: [], ...self, deployment_branch_policy: custom }],
    ["PUT", "apply-approval", { reviewers, ...self, deployment_branch_policy: custom }],
    ["POST", "apply/deployment-branch-policies", { name: "main", type: "branch" }],
    ["POST", "apply-approval/deployment-branch-policies", { name: "main", type: "branch" }],
  ])("GivenTheTerraformWrite%s %s_WhenChecked_ThenAccepted", (method, path, body) => {
    expect(() => assertSettingWrite(method, `environments/${path}`, body)).not.toThrow();
  });

  it.each([
    ["PUT", "plan", { wait_timer: 0 }],
    ["PUT", "plan-approval", { ...planApproval, reviewers: [] }],
    ["PUT", "plan-approval", { ...planApproval, reviewers: [{ type: "Team", id: 7 }] }],
    ["PUT", "plan-approval", { ...planApproval, reviewers: [...reviewers, ...reviewers] }],
    ["PUT", "plan-approval", {}],
    ["PUT", "apply", { reviewers: [], ...self, deployment_branch_policy: null }],
    ["PUT", "apply-approval", { reviewers: [], ...self, deployment_branch_policy: custom }],
    ["POST", "apply/deployment-branch-policies", { name: "*", type: "branch" }],
    ["POST", "plan/deployment-branch-policies", { name: "main", type: "branch" }],
    ["POST", "apply/deployment_protection_rules", { integration_id: 42 }],
    ["DELETE", "plan-approval", undefined],
    ["PUT", "plan/secrets/X", {}],
  ])("GivenTheTerraformWrite%s %s %j_WhenChecked_ThenRefused", (method, path, body) => {
    expect(() => assertSettingWrite(method, `environments/${path}`, body)).toThrow();
  });

  it.each([{}, { integration_id: "42" }, { integration_id: 0 }, { integration_id: 42, x: 1 }])(
    "GivenTheProtectionRuleBody%o_WhenChecked_ThenRefused",
    (body) => {
      expect(() =>
        assertSettingWrite("POST", "environments/review/deployment_protection_rules", body),
      ).toThrow(/one App id/);
    },
  );

  it("GivenAReviewEnvironmentPutWithAnyField_WhenChecked_ThenRefused", () => {
    expect(() => assertSettingWrite("PUT", "environments/review", { wait_timer: 0 })).toThrow(
      /created empty/,
    );
  });

  it("GivenAPreviewEnvironmentPutWithAnyField_WhenChecked_ThenRefused", () => {
    expect(() => assertSettingWrite("PUT", "environments/preview", { wait_timer: 0 })).toThrow(
      /created empty/,
    );
  });

  it.each([
    { name: "*", type: "branch" },
    { name: "main", type: "tag" },
    { name: "main", type: "branch", extra: 1 },
    { name: "feat/*", type: "branch" },
    { name: "dev", type: "branch" },
  ])("GivenTheBranchRule%o_WhenChecked_ThenRefused", (body) => {
    expect(() =>
      assertSettingWrite("POST", "environments/agent/deployment-branch-policies", body),
    ).toThrow(/branch rule is main/);
  });
});
