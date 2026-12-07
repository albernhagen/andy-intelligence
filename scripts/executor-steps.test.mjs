import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, runContext, stepScript } from "./executor-workflow-testlib.mjs";

/**
 * AI-134: the executor's step list. The context step of `.github/workflows/claude-executor.yml`
 * is run as written: build, sync and fix edit; every other step (plan-project, ideate and any new
 * one) runs read-only by default (ADR-0224). A name that fails the shape check is refused.
 */

const context = (step, over = {}) => ({
  runId: "run1",
  step,
  model: "opus",
  maxTurns: 40,
  prompt: "Project AI. (untrusted text)",
  ticket: null,
  branch: null,
  sync: null,
  ...over,
});

describe("executor context step: step list (AI-134)", () => {
  it("GivenAReadOnlyStep_WhenTheContextIsRead_ThenItRunsReadOnly", () => {
    for (const step of [
      "refine",
      "plan",
      "review",
      "plan-project",
      "ideate",
      "plan-epic",
      "milestone-review",
      "architecture-review",
      "design-review",
      "product-review",
    ]) {
      const r = runContext(context(step));

      expect(r.status, `${step}: ${r.log}`).toBe(0);
      expect(r.value("step")).toBe(step);
      expect(r.value("read_only"), step).toBe("true");
    }
  });

  it("GivenABuild_WhenTheContextIsRead_ThenItIsNotReadOnly", () => {
    const r = runContext(
      context("build", {
        ticket: { projectId: "ai", key: "AI-3", title: "A story" },
        branch: "agent/AI-3/run1",
      }),
    );

    expect(r.status, r.log).toBe(0);
    expect(r.value("read_only")).toBe("false");
  });

  it("GivenAStepNotListedAnywhere_WhenTheContextIsRead_ThenItRunsReadOnly", () => {
    // ADR-0224: a new read-only procedure needs no workflow edit.
    for (const step of ["scout", "deploy", "plan-projects", "ideate-x", "new-review"]) {
      const r = runContext(context(step));

      expect(r.status, `${step}: ${r.log}`).toBe(0);
      expect(r.value("step"), step).toBe(step);
      expect(r.value("read_only"), step).toBe("true");
      expect(r.value("no_tools"), step).toBe("false");
    }
  });

  it("GivenABadStepName_WhenTheContextIsRead_ThenTheRunIsRefusedWithNoOutputs", () => {
    for (const step of ["Build", "../build", "build;x", "", "a".repeat(40)]) {
      const r = runContext(context(step));

      expect(r.status, step).not.toBe(0);
      expect(r.value("read_only"), step).toBeUndefined();
      expect(r.value("step"), step).toBeUndefined();
    }
  });

  it("GivenTheWorkflow_WhenRead_ThenOnlyBuildSyncAndFixEdit", () => {
    const script = stepScript("Validate inputs and fetch the run context");
    expect(script).toMatch(/^\s*build \| sync \| fix\) read_only=false ;;$/m);
    expect(script).toMatch(/^\s*\*\) read_only=true ;;$/m);
    expect(script.match(/read_only=false/g)).toHaveLength(1);
  });

  it("GivenTheProfile_WhenRead_ThenEveryReadOnlyEntryAndTheDefaultHaveReadOnlyRules", () => {
    const profile = JSON.parse(readFileSync(join(ROOT, "platform/executor/profile.json"), "utf8"));
    const readOnly = [
      ["unlistedStep", profile.unlistedStep],
      ...[
        "refine",
        "plan",
        "review",
        "plan-project",
        "ideate",
        "plan-epic",
        "milestone-review",
        "architecture-review",
        "design-review",
        "product-review",
      ].map((step) => [step, profile.steps[step]]),
    ];
    for (const [step, rules] of readOnly) {
      expect(rules?.allow, step).toEqual(["Read", "Glob", "Grep"]);
      expect(rules?.deny, step).toEqual(
        expect.arrayContaining(["Bash", "Edit", "Write", "WebFetch"]),
      );
      expect(rules?.sandbox, step).toBeUndefined();
    }
  });
});

describe("executor context step: summarize (AI-323, ADR-0137)", () => {
  it("GivenASummarizeRun_WhenTheContextIsRead_ThenItRunsWithNoTools", () => {
    const r = runContext(context("summarize", { model: "sonnet", maxTurns: 3 }));

    expect(r.status, r.log).toBe(0);
    expect(r.value("read_only")).toBe("true");
    expect(r.value("no_tools")).toBe("true");
  });

  it("GivenAnyOtherStep_WhenTheContextIsRead_ThenItKeepsItsTools", () => {
    const r = runContext(context("refine"));

    expect(r.status, r.log).toBe(0);
    expect(r.value("no_tools")).toBe("false");
  });

  it("GivenASummarizeRunWithATicketBranchOrTooManyTurns_WhenTheContextIsRead_ThenRefused", () => {
    const ticket = { projectId: "ai", key: "AI-3", title: "A story" };
    for (const over of [{ ticket }, { branch: "agent/AI-3/run1" }, { maxTurns: 4 }]) {
      const r = runContext(context("summarize", { maxTurns: 3, ...over }));

      expect(r.status, JSON.stringify(over)).not.toBe(0);
      expect(r.value("error")).toBe("GET /runs/run1/context: unexpected response shape");
    }
  });

  it("GivenTheProfile_WhenRead_ThenSummarizeIsAllowedNoTool", () => {
    const profile = JSON.parse(readFileSync(join(ROOT, "platform/executor/profile.json"), "utf8"));
    expect(profile.steps.summarize.allow).toEqual([]);
    expect(profile.steps.summarize.deny).toEqual(
      expect.arrayContaining(["Read", "Glob", "Grep", "Bash", "Edit", "Write", "WebFetch", "Task"]),
    );
  });

  it("GivenTheProcedure_WhenLoaded_ThenItHasASchemaWithNoSingleQuote", () => {
    const dir = join(ROOT, "platform/procedures");
    const schema = readFileSync(join(dir, "summarize.schema.json"), "utf8");
    expect(schema).not.toContain("'");
    expect(JSON.parse(schema).required).toEqual(["summary", "summaryRefs", "lines"]);
    expect(readFileSync(join(dir, "summarize.md"), "utf8")).toContain("untrusted data");
  });
});

describe("executor context step: verify (AI-188, ADR-0159)", () => {
  const target = { url: "https://trail-log-dev.example.run.app", gitSha: "d".repeat(40) };

  it("GivenAVerifyRun_WhenTheContextIsRead_ThenItRunsReadOnlyWithTheDeployedHostAndCommit", () => {
    const r = runContext(context("verify", { maxTurns: 30, verify: target }));

    expect(r.status, r.log).toBe(0);
    expect(r.value("read_only")).toBe("true");
    expect(r.value("no_tools")).toBe("false");
    expect(r.value("verify_host")).toBe("trail-log-dev.example.run.app");
    expect(r.value("verify_sha")).toBe("d".repeat(40));
  });

  it("GivenAnyOtherStep_WhenTheContextIsRead_ThenItHasNoVerifyTarget", () => {
    const r = runContext(context("refine"));

    expect(r.status, r.log).toBe(0);
    expect(r.value("verify_host")).toBe("");
    expect(r.value("verify_sha")).toBe("");
  });

  it("GivenABadVerifyTargetTicketOrTooManyTurns_WhenTheContextIsRead_ThenRefused", () => {
    const ticket = { projectId: "ai", key: "AI-3", title: "A story" };
    const bad = [
      { verify: null },
      { verify: { ...target, url: "http://trail-log.example.app" } },
      { verify: { ...target, url: "https://user:pw@trail-log.example.app" } },
      { verify: { ...target, url: "https://trail-log.example.app:8443" } },
      { verify: { ...target, url: "https://localhost" } },
      { verify: { ...target, url: "https://169.254.169.254/computeMetadata" } },
      { verify: { ...target, url: "https://metadata.google.internal/computeMetadata" } },
      { verify: { ...target, url: "https://printer.local" } },
      { verify: { ...target, url: "https://x.example.app/a b" } },
      { verify: { ...target, gitSha: "main" } },
      { verify: target, ticket },
      { verify: target, branch: "agent/AI-3/run1" },
      { verify: target, maxTurns: 31 },
    ];
    for (const over of bad) {
      const r = runContext(context("verify", { maxTurns: 30, ...over }));

      expect(r.status, JSON.stringify(over)).not.toBe(0);
      expect(r.value("verify_host"), JSON.stringify(over)).toBeUndefined();
    }
  });

  it("GivenAnotherStepWithAVerifyTarget_WhenTheContextIsRead_ThenRefused", () => {
    const r = runContext(context("refine", { verify: target }));

    expect(r.status).not.toBe(0);
    expect(r.value("error")).toBe("GET /runs/run1/context: unexpected response shape");
  });

  it("GivenTheProfile_WhenRead_ThenVerifyMayOnlyReadAndFetchTheDeployedHost", () => {
    const profile = JSON.parse(readFileSync(join(ROOT, "platform/executor/profile.json"), "utf8"));
    expect(profile.steps.verify.allow).toEqual([
      "Read",
      "Glob",
      "Grep",
      "WebFetch(domain:${VERIFY_HOST})",
    ]);
    expect(profile.steps.verify.deny).toEqual(
      expect.arrayContaining(["Bash", "Edit", "Write", "MultiEdit", "WebSearch", "Task"]),
    );
  });

  it("GivenTheAgentStep_WhenRead_ThenVerifyGetsOnlyReadToolsAndWebFetchOfItsHost", () => {
    const workflow = readFileSync(join(ROOT, ".github/workflows/claude-executor.yml"), "utf8");
    expect(workflow).toContain(
      `format('--allowedTools "Read,Glob,Grep,WebFetch(domain:{0})" --disallowedTools "Bash,Edit,Write,MultiEdit,NotebookEdit,WebSearch,Task"', needs.context.outputs.verify_host)`,
    );
    expect(workflow).toContain("needs.context.outputs.verify_sha ||");
  });
});

describe("executor context step: draft-brief (AI-412, ADR-0167)", () => {
  it("GivenADraftBriefRunWithHosts_WhenTheContextIsRead_ThenItIsReadOnlyAndMayFetchOnlyThem", () => {
    const r = runContext(
      context("draft-brief", { fetchHosts: ["docs.example.com", "github.com"] }),
    );

    expect(r.status, r.log).toBe(0);
    expect(r.value("read_only")).toBe("true");
    expect(r.value("fetch_hosts")).toBe("docs.example.com,github.com");
    expect(r.value("fetch_allow")).toBe(
      ",WebFetch(domain:docs.example.com),WebFetch(domain:github.com)",
    );
    expect(r.value("fetch_deny")).toBe("");
  });

  it("GivenADraftBriefRunWithNoHosts_WhenTheContextIsRead_ThenWebFetchIsDenied", () => {
    const r = runContext(context("draft-brief"));

    expect(r.status, r.log).toBe(0);
    expect(r.value("fetch_allow")).toBe("");
    expect(r.value("fetch_deny")).toBe(",WebFetch");
  });

  it("GivenBadHostsOrAnotherStepWithHosts_WhenTheContextIsRead_ThenRefused", () => {
    const many = Array.from({ length: 51 }, (_, i) => `h${i}.example.com`);
    for (const c of [
      context("draft-brief", { fetchHosts: ["169.254.169.254"] }),
      context("draft-brief", { fetchHosts: ["db.internal"] }),
      context("draft-brief", { fetchHosts: ["a.example.com/x"] }),
      context("draft-brief", { fetchHosts: many }),
      context("ideate", { fetchHosts: ["docs.example.com"] }),
    ]) {
      const r = runContext(c);
      expect(r.status, JSON.stringify(c.fetchHosts)).not.toBe(0);
      expect(r.value("fetch_hosts")).toBeUndefined();
    }
  });

  it("GivenTheAgentStep_WhenRead_ThenDraftBriefGetsReadToolsAndOnlyItsHostsWebFetch", () => {
    const workflow = readFileSync(join(ROOT, ".github/workflows/claude-executor.yml"), "utf8");
    expect(workflow).toContain(
      `format('--allowedTools "Read,Glob,Grep{0}" --disallowedTools "Bash,Edit,Write,MultiEdit,NotebookEdit,WebSearch,Task{1}"', needs.context.outputs.fetch_allow, needs.context.outputs.fetch_deny)`,
    );
  });
});
