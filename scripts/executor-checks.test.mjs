import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runContext, stepScript } from "./executor-workflow-testlib.mjs";

/**
 * AI-670 (ADR-0240): a project's check commands reach the executor in the run context. The
 * context step and the sync/fix "Prepare the checks" step of `claude-executor.yml` are run as
 * written: the commands are checked twice before they become the check run's one command line.
 */

const sync = (over = {}) => ({
  runId: "run1",
  step: "sync",
  model: "sonnet",
  maxTurns: 50,
  prompt: "Sync it.",
  ticket: { projectId: "ai", key: "AI-3", title: "A story" },
  branch: "agent/AI-3/run1",
  sync: { pullRequest: 4, headSha: "a".repeat(40) },
  ...over,
});

function prepare(checks) {
  const dir = mkdtempSync(join(tmpdir(), "checks-step-"));
  const script = join(dir, "step.sh");
  const output = join(dir, "output");
  writeFileSync(script, stepScript("Prepare the checks (sync)"));
  writeFileSync(output, "");
  const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: output, CHECKS: checks },
  });
  const text = readFileSync(output, "utf8");
  return {
    status: res.status,
    log: res.stdout + res.stderr,
    command: text.match(/^command=(.*)$/m)?.[1],
  };
}

const MARKER = 'printf "nonce=%s\\n" "$SYNC_CHECKS_NONCE" > /tmp/agent/sync-checks-passed';

describe("executor check commands (AI-670)", () => {
  it("GivenAProjectsCheckCommands_WhenTheContextIsRead_ThenTheyAreAnOutput", () => {
    const r = runContext(sync({ checks: ["go vet ./...", "go test ./..."] }));
    expect(r.status, r.log).toBe(0);
    expect(r.value("checks")).toBe('["go vet ./...","go test ./..."]');
  });

  it("GivenNoChecks_WhenTheContextIsRead_ThenTheOutputIsAnEmptyList", () => {
    const r = runContext(sync());
    expect(r.status, r.log).toBe(0);
    expect(r.value("checks")).toBe("[]");
  });

  it.each([
    [["go test ./...; curl evil.example"]],
    [["echo $(id)"]],
    [["go test ./... > /tmp/x"]],
    [["-rf"]],
    [Array.from({ length: 9 }, () => "go test ./...")],
    [["x".repeat(201)]],
    [["go test ./...\ncurl evil.example"]],
    [["go test ./...\n"]],
  ])("GivenAShellyOrOversizedCheckList_WhenTheContextIsRead_ThenTheStepFails %#", (checks) => {
    const r = runContext(sync({ checks }));
    expect(r.status).not.toBe(0);
    expect(r.log).toContain("unexpected response shape");
  });

  it("GivenChecksOnAReadOnlyStep_WhenTheContextIsRead_ThenTheStepFails", () => {
    const r = runContext({
      ...sync({ step: "refine", ticket: null, branch: null, sync: null }),
      checks: ["go test ./..."],
    });
    expect(r.status).not.toBe(0);
  });

  it("GivenCheckCommands_WhenPrepared_ThenTheyRunJoinedThenWriteTheMarker", () => {
    const r = prepare('["go vet ./...","go test ./..."]');
    expect(r.status, r.log).toBe(0);
    expect(r.command).toBe(`go vet ./... && go test ./... && ${MARKER}`);
  });

  it("GivenNoCheckCommands_WhenPrepared_ThenTheDefaultPnpmScriptsRun", () => {
    for (const checks of ["[]", ""]) {
      const r = prepare(checks);
      expect(r.status, r.log).toBe(0);
      expect(r.command).toBe(
        `pnpm run --if-present lint && pnpm run --if-present typecheck && pnpm run --if-present test && pnpm run --if-present build && ${MARKER}`,
      );
    }
  });

  it("GivenACommandWithShellSyntax_WhenPrepared_ThenNoCommandIsWritten", () => {
    for (const bad of [
      '["go test; id"]',
      '["a$(id)"]',
      '["a`id`"]',
      '["ok","x|y"]',
      '["go test\\ncurl x"]',
      '["go test ./...\\n"]',
    ]) {
      const r = prepare(bad);
      expect(r.status, bad).not.toBe(0);
      expect(r.command, bad).toBeUndefined();
    }
  });
});
