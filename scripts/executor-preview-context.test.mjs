import { describe, expect, it } from "vitest";
import { WORKFLOW, runContext } from "./executor-workflow-testlib.mjs";

/**
 * AI-1144 (ADR-0424, R-AI-879): the context step of `claude-executor.yml`, run as written, takes a
 * preview check only for the exact `pr-<n>` tag of the repo's own preview service URL.
 */

const SHA = "b".repeat(40);
const OWN = "https://medi-api-preview-abc123-uc.a.run.app";
const VARS = {
  GCP_PREVIEW_SERVICE: "medi-api-preview",
  GCP_PREVIEW_SERVICE_URL: OWN,
  GCP_PREVIEW_CHECK_SA: "medi-api-pr-check@medi-prod.iam.gserviceaccount.com",
  GCP_WIF_PROVIDER: "projects/123/locations/global/workloadIdentityPools/github/providers/github",
};
const check = (over = {}) => ({
  runId: "run1",
  step: "preview-check",
  model: "haiku",
  maxTurns: 40,
  prompt: "Check the preview.",
  ticket: { projectId: "medi", key: "MEDI-3", title: "A story" },
  previewCheck: {
    url: "https://pr-7---medi-api-preview-abc123-uc.a.run.app/",
    service: "medi-api",
    pr: 7,
    gitSha: SHA,
  },
  ...over,
});
const withCheck = (previewCheck) =>
  check({ previewCheck: { ...check().previewCheck, ...previewCheck } });

describe("executor: preview-check context (AI-1144)", () => {
  it("GivenTheOwnServicesPrTag_WhenTheContextIsRead_ThenItsTargetIsOutput", () => {
    const r = runContext(check(), VARS);
    expect(r.status, r.log).toBe(0);
    expect(r.value("preview_host")).toBe("pr-7---medi-api-preview-abc123-uc.a.run.app");
    expect(r.value("preview_service_url")).toBe(OWN);
    expect(r.value("preview_sha")).toBe(SHA);
    expect(r.value("read_only")).toBe("true");
  });

  it("GivenADevFirstRepo_WhenTheContextIsRead_ThenItReadsTheDevVariables", () => {
    const dev = Object.fromEntries(
      Object.entries(VARS).map(([k, v]) => [k.replace("GCP_", "GCP_DEV_"), v]),
    );
    const r = runContext(check(), {
      ...dev,
      GCP_PREVIEW_SERVICE_URL: "https://medi-api-preview-zzz-uc.a.run.app",
    });
    expect(r.status, r.log).toBe(0);
    expect(r.value("preview_host")).toBe("pr-7---medi-api-preview-abc123-uc.a.run.app");
  });

  it.each([
    [
      "another project's same-named service",
      { url: "https://pr-7---medi-api-preview-evil99-uc.a.run.app/" },
    ],
    ["another PR's tag", { url: "https://pr-8---medi-api-preview-abc123-uc.a.run.app/" }],
    ["another service", { service: "other-api" }],
    [
      "a host with a suffix",
      { url: "https://pr-7---medi-api-preview-abc123-uc.a.run.app.evil.com/" },
    ],
    ["a URL with a query", { url: "https://pr-7---medi-api-preview-abc123-uc.a.run.app/?x=1" }],
    ["a short head", { gitSha: "abc" }],
  ])("GivenAContextWith %s_WhenRead_ThenTheRunStops", (_name, over) => {
    const r = runContext(withCheck(over), VARS);
    expect(r.status, r.log).not.toBe(0);
    expect(r.value("preview_host")).toBeUndefined();
  });

  it("GivenNoCheckIdentityVariable_WhenRead_ThenTheRunStopsNamingIt", () => {
    const { GCP_PREVIEW_CHECK_SA: _sa, ...vars } = VARS;
    const r = runContext(check(), vars);
    expect(r.status).not.toBe(0);
    expect(r.log).toContain("GCP_PREVIEW_CHECK_SA");
  });

  it("GivenAPreviewCheckOnAnotherStep_WhenRead_ThenTheRunStops", () => {
    const r = runContext(check({ step: "review" }), VARS);
    expect(r.status, r.log).not.toBe(0);
  });

  it("GivenAPreviewCheckWithABranch_WhenRead_ThenTheRunStops", () => {
    const r = runContext(check({ branch: "agent/MEDI-3/run1" }), VARS);
    expect(r.status, r.log).not.toBe(0);
  });

  it("GivenTheWorkflow_WhenRead_ThenOnlyThePreviewJobHoldsTheToken", () => {
    const agent = WORKFLOW.slice(
      WORKFLOW.indexOf("\n  agent:\n"),
      WORKFLOW.indexOf("\n  preview:\n"),
    );
    const preview = WORKFLOW.slice(
      WORKFLOW.indexOf("\n  preview:\n"),
      WORKFLOW.indexOf("\n  publish:\n"),
    );
    expect(agent).toMatch(
      /if: >-\n[^#]*\) &&\n\s+needs\.context\.outputs\.step != 'preview-check'\n\s+runs-on/,
    );
    expect(agent).not.toContain("id-token: write");
    expect(preview).toContain("if: needs.context.outputs.step == 'preview-check'");
    expect(preview).toContain("environment: preview-check");
    expect(preview).toContain("id-token: write");
    expect(preview).toContain("--service-url");
    expect(preview).toMatch(/Delete the ID token\n\s+if: always\(\)/);
    // hashFiles sees only the workspace: the upload must not hang on a runner.temp path (AI-1144).
    expect(preview).not.toMatch(/hashFiles\([^)]*runner\.temp/);
    expect(preview).toContain("if: always() && steps.collect.outputs.has_shots == 'true'");
    expect(preview).toContain('echo "has_shots=true" >> "$GITHUB_OUTPUT"');
  });
});
