// AI-1300 (ADR-0637), AI-1316: evaluates project-env's Workload Identity attribute mappings over
// sample GitHub tokens, so a typo in the CEL can't pass by matching a copy of itself (the module's
// terraform test only compares strings). The mappings use only the CEL that JavaScript shares
// (single-quoted strings, ==, &&, ||, + on strings, ?:), so each runs here as a JS expression.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const TF = readFileSync("infra/modules/project-env/identities.tf", "utf8");
const VARS = {
  "var.github_repository": "o/r",
  "var.github_repository_id": "456",
  "local.repo_owner": "o",
  "local.repo_name": "r",
};

/** The mapping's CEL with Terraform's `${…}` filled in from VARS. */
function mapping(name) {
  const line = TF.split("\n").find((l) => l.trim().startsWith(`"attribute.${name}"`));
  if (!line) throw new Error(`no attribute.${name} mapping`);
  const quoted = line.slice(line.indexOf("=") + 1).trim();
  return JSON.parse(quoted).replace(/\$\{([^}]+)\}/g, (_, v) => {
    if (!(v in VARS)) throw new Error(`unknown ${v}`);
    return VARS[v];
  });
}

const evaluate = (name, assertion) =>
  new Function("assertion", `return ${mapping(name)};`)(assertion);

const token = (sub, extra = {}) => ({
  event_name: "pull_request",
  repository: "o/r",
  repository_owner_id: "123",
  repository_id: "456",
  workflow_ref: "o/r/.github/workflows/preview.yml@refs/pull/7/merge",
  sub,
  ...extra,
});

describe("attribute.preview_deploy", () => {
  it.each([
    ["the old subject", "repo:o/r:environment:preview"],
    ["the immutable subject", "repo:o@123/r@456:environment:preview"],
  ])("GivenAPullRequestJobInEnvironmentPreviewWith%s_WhenMapped_ThenYes", (_, sub) => {
    expect(evaluate("preview_deploy", token(sub))).toBe("yes");
  });

  it.each([
    ["a suffix-only match", "repo:o/r:environment:x:environment:preview"],
    ["the immutable form of a suffix match", "repo:o@123/r@456:environment:x:environment:preview"],
    ["another environment", "repo:o/r:environment:preview-check"],
    ["no environment", "repo:o/r:pull_request"],
    ["another repo id", "repo:o@123/r@999:environment:preview"],
    ["another owner id than the token's", "repo:o@999/r@456:environment:preview"],
  ])("GivenASubjectWith%s_WhenMapped_ThenNo", (_, sub) => {
    expect(evaluate("preview_deploy", token(sub))).toBe("no");
  });

  it("GivenAPushJobInEnvironmentPreview_WhenMapped_ThenNo", () => {
    expect(
      evaluate("preview_deploy", token("repo:o/r:environment:preview", { event_name: "push" })),
    ).toBe("no");
  });
});

describe("attribute.preview_check", () => {
  const onMain = {
    event_name: "workflow_dispatch",
    workflow_ref: "o/r/.github/workflows/agent-run.yml@refs/heads/main",
  };

  it.each([
    ["the old subject", "repo:o/r:environment:preview-check"],
    ["the immutable subject", "repo:o@123/r@456:environment:preview-check"],
  ])("GivenAgentRunOnMainInEnvironmentPreviewCheckWith%s_WhenMapped_ThenYes", (_, sub) => {
    expect(evaluate("preview_check", token(sub, onMain))).toBe("yes");
  });

  it.each([
    ["a suffix-only match", "repo:o/r:environment:x:environment:preview-check"],
    ["environment preview", "repo:o@123/r@456:environment:preview"],
  ])("GivenASubjectWith%s_WhenMapped_ThenNo", (_, sub) => {
    expect(evaluate("preview_check", token(sub, onMain))).toBe("no");
  });

  it("GivenAnotherWorkflowInEnvironmentPreviewCheck_WhenMapped_ThenNo", () => {
    const other = { ...onMain, workflow_ref: "o/r/.github/workflows/preview.yml@refs/heads/main" };
    expect(evaluate("preview_check", token("repo:o/r:environment:preview-check", other))).toBe(
      "no",
    );
  });
});

// AI-1370: terraform-apply.yml on main; apply_check only in environment apply, applies in apply
// or apply-approval.
describe.each([
  ["apply_check", ["apply"], ["apply-approval"]],
  ["applies", ["apply", "apply-approval"], []],
])("attribute.%s", (name, yes, alsoNo) => {
  const onMain = {
    event_name: "push",
    workflow_ref: "o/r/.github/workflows/terraform-apply.yml@refs/heads/main",
  };

  it.each(yes.flatMap((e) => [`repo:o/r:environment:${e}`, `repo:o@123/r@456:environment:${e}`]))(
    "GivenTerraformApplyOnMainWithSubject_%s_WhenMapped_ThenYes",
    (sub) => {
      expect(evaluate(name, token(sub, onMain))).toBe("yes");
    },
  );

  it.each([
    "repo:o/r:environment:x:environment:apply",
    "repo:o/r:ref:refs/heads/main",
    "repo:o@123/r@999:environment:apply",
    ...alsoNo.map((e) => `repo:o/r:environment:${e}`),
  ])("GivenSubject_%s_WhenMapped_ThenNo", (sub) => {
    expect(evaluate(name, token(sub, onMain))).toBe("no");
  });

  it.each([
    "o/r/.github/workflows/terraform-apply.yml@refs/heads/other",
    "o/r/.github/workflows/deploy.yml@refs/heads/main",
  ])("GivenWorkflowRef_%s_WhenMapped_ThenNo", (workflow_ref) => {
    expect(evaluate(name, token("repo:o/r:environment:apply", { ...onMain, workflow_ref }))).toBe(
      "no",
    );
  });
});
