import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MERGE_CHOICE_FILE,
  MERGE_CHOICE_RISK,
  main,
  mergeChoiceRisk,
  mergeChoiceText,
} from "./review-merge-choice.mjs";
import { parseRisk } from "./risks.mjs";
import { openRiskList } from "./security-review-coverage.mjs";

const SCRIPT = fileURLToPath(new globalThis.URL("./review-merge-choice.mjs", import.meta.url));
const WORKFLOW = readFileSync(
  new globalThis.URL("../.github/workflows/system-security-review-run.yml", import.meta.url),
  "utf8",
);
const NAME = `${MERGE_CHOICE_RISK}.md`;

describe("mergeChoiceRisk (AI-1466)", () => {
  it.each(["low-risk", "all-clean"])("Given%s_WhenWritten_ThenAcceptedAndNoFinding", (mode) => {
    const text = mergeChoiceRisk(mode);
    expect(parseRisk(NAME, text)).toMatchObject({ status: "accepted", severity: "high" });
    expect(openRiskList([{ name: NAME, text }])).toEqual([]);
  });

  it("GivenManual_WhenWritten_ThenTheDirectMergeIsAnOpenFinding", () => {
    const text = mergeChoiceRisk("manual");
    expect(parseRisk(NAME, text).status).toBe("open");
    expect(openRiskList([{ name: NAME, text }])).toEqual([
      expect.objectContaining({
        id: MERGE_CHOICE_RISK,
        severity: "high",
        title: expect.stringContaining("could merge a PR directly"),
      }),
    ]);
  });

  it.each(["", undefined, "epic", "constructor"])("GivenUnknownMode %s_ThenNoFile", (mode) => {
    expect(mergeChoiceRisk(mode)).toBeNull();
    expect(mergeChoiceText(mode)).toContain("not known");
    expect(mergeChoiceText(mode)).toContain("close none, add none");
    expect(mergeChoiceText(mode)).not.toContain("close a risk");
  });

  it("GivenEachMode_WhenExplained_ThenTheAgentIsToldToLeaveTheFile", () => {
    for (const mode of ["manual", "low-risk", "all-clean", ""]) {
      expect(mergeChoiceText(mode)).toContain(MERGE_CHOICE_FILE);
    }
    expect(mergeChoiceText("manual")).toContain("must merge none on its own");
  });
});

describe("the review-merge-choice command (AI-1466)", () => {
  afterEach(() => vi.restoreAllMocks());
  const quiet = (stream) => vi.spyOn(stream, "write").mockReturnValue(true);

  it("GivenExplain_WhenRun_ThenPrintsTheAgentsText", () => {
    const out = quiet(process.stdout);
    expect(main(["explain"], "manual")).toBe(0);
    expect(out).toHaveBeenCalledWith(mergeChoiceText("manual"));
  });

  it("GivenARepo_WhenWritten_ThenOnlyAKnownModeChangesTheFile", () => {
    quiet(process.stdout);
    const repo = mkdtempSync(join(tmpdir(), "merge-choice-"));
    const read = () => readFileSync(join(repo, MERGE_CHOICE_FILE), "utf8");
    expect(main(["write", repo], "all-clean")).toBe(0);
    expect(read()).toBe(mergeChoiceRisk("all-clean"));
    expect(main(["write", repo], "")).toBe(0);
    expect(read()).toBe(mergeChoiceRisk("all-clean"));
  });

  it("GivenABadCommand_WhenRun_ThenUsageAndExitTwo", () => {
    const err = quiet(process.stderr);
    expect(main(["write"], "manual")).toBe(2);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("usage:"));
    expect(spawnSync("node", [SCRIPT, "write"]).status).toBe(2);
  });
});

/** The workflow's own "Record the merge mode's risk" step, run as written in a scratch repo. */
function recordStep({ mode, committed, agent }) {
  const root = mkdtempSync(join(tmpdir(), "merge-choice-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root });
  const file = join(root, MERGE_CHOICE_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(root, "README.md"), "x");
  if (committed) writeFileSync(file, committed);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "start");
  if (agent) writeFileSync(file, agent);
  const step = WORKFLOW.slice(WORKFLOW.indexOf("- name: Record the merge mode's risk"));
  const run = step.slice(step.indexOf("run: |\n") + 7, step.indexOf("\n\n"));
  const platform = fileURLToPath(new globalThis.URL("..", import.meta.url));
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", run], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PLATFORM: platform,
      GITHUB_WORKSPACE: root,
      MERGE_MODE: mode,
      MERGE_RISK: MERGE_CHOICE_FILE,
    },
  });
  expect(r.status, r.stderr).toBe(0);
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

describe("the review's merge risk step (AI-1466)", () => {
  const forged = "---\nstatus: accepted\n---\nforged by the agent";

  it("GivenAnAgentEdit_WhenTheModeIsKnown_ThenTheSettingDecides", () => {
    expect(recordStep({ mode: "manual", agent: forged })).toBe(mergeChoiceRisk("manual"));
    expect(
      recordStep({ mode: "manual", committed: mergeChoiceRisk("all-clean"), agent: forged }),
    ).toBe(mergeChoiceRisk("manual"));
  });

  it("GivenAnAgentEdit_WhenTheModeIsNotKnown_ThenTheEditIsDropped", () => {
    const committed = mergeChoiceRisk("manual");
    expect(recordStep({ mode: "", committed, agent: forged })).toBe(committed);
    expect(recordStep({ mode: "", agent: forged })).toBeNull();
  });

  it("GivenTheWorkflow_WhenRead_ThenTheRiskIsWrittenAfterTheAgentAndBeforeTheOpenRiskList", () => {
    const at = (s) => WORKFLOW.indexOf(s);
    expect(at("- name: System security-review agent")).toBeLessThan(
      at("- name: Record the merge mode's risk"),
    );
    expect(at("- name: Record the merge mode's risk")).toBeLessThan(at("- name: Coverage gate"));
  });
});
