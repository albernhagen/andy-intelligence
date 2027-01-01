import { describe, expect, it } from "vitest";
import { planBaselinePr, RECORD_PATH } from "../../../../platform/baseline/plan.mjs";
import type { Rendered } from "../../../../platform/baseline/files.mjs";
import { updateFiles } from "./baseline-update";

const SOURCE = "albernhagen/andy-intelligence";
const NEW = "b".repeat(40);
const OLD = "a".repeat(40);
const pinned = (sha: string, extra = "") =>
  `${extra}uses: ${SOURCE}/platform/actions/release-note-check@${sha} # main\n`;

const rendered = {
  managed: [
    { path: ".github/workflows/release-note.yml", content: pinned(NEW) },
    { path: ".github/workflows/ci.yml", content: pinned(NEW, "# new\n") },
    { path: "lefthook.yml", content: "pre-commit: {}\n" },
  ],
  lines: [],
  seed: [],
  starter: [],
} as unknown as Rendered;

const opts = { source: SOURCE, sha: NEW, ref: "main", date: "2026-12-29", holdWorkflows: false };
const record = {
  source: SOURCE,
  sha: NEW,
  ref: "main",
  date: "2026-12-29",
  deployKind: "none" as const,
};
const recordAt = (sha: string) =>
  JSON.stringify({ source: SOURCE, version: sha, deployKind: "none" });

describe("updateFiles with stale action pins (AI-1345)", () => {
  it("GivenAnUpdateThatWrites_WhenAFileOnlyPinsAnOlderCommit_ThenItMovesToTheNewPin", () => {
    const plan = planBaselinePr(
      rendered,
      new Map([
        [".github/workflows/release-note.yml", pinned(OLD)],
        [".github/workflows/ci.yml", pinned(OLD, "# old\n")],
        ["lefthook.yml", "pre-commit: {}\n"],
        [RECORD_PATH, recordAt(OLD)],
      ]),
      opts,
    );
    expect(plan.repin).toEqual([
      {
        path: ".github/workflows/release-note.yml",
        note: "pins an older platform commit; moves to bbbbbbb",
      },
    ]);
    const files = new Map(updateFiles(plan, rendered, record).map((f) => [f.path, f.content]));
    expect(files.get(".github/workflows/release-note.yml")).toBe(pinned(NEW));
    expect(files.get(".github/workflows/ci.yml")).toBe(pinned(NEW, "# new\n"));
    expect(files.has(RECORD_PATH)).toBe(true);
  });

  it("GivenOnlyStalePins_WhenPlanned_ThenNoUpdateOpens", () => {
    const plan = planBaselinePr(
      rendered,
      new Map([
        [".github/workflows/release-note.yml", pinned(OLD)],
        [".github/workflows/ci.yml", pinned(OLD, "# new\n")],
        ["lefthook.yml", "pre-commit: {}\n"],
        [RECORD_PATH, recordAt(OLD)],
      ]),
      opts,
    );
    expect(plan.repin).toHaveLength(2);
    expect(plan.differs.map((d) => d.path)).toEqual([RECORD_PATH]);
    expect(updateFiles(plan, rendered, record)).toEqual([]);
  });

  it("GivenAnUpdateWritingNoWorkflow_WhenAFileOnlyPinsAnOlderCommit_ThenItIsLeftForAnAndyMergedUpdate", () => {
    const plan = planBaselinePr(
      rendered,
      new Map([
        [".github/workflows/release-note.yml", pinned(OLD)],
        [".github/workflows/ci.yml", pinned(OLD, "# new\n")],
        ["lefthook.yml", "pre-commit: { old: true }\n"],
        [RECORD_PATH, recordAt(OLD)],
      ]),
      opts,
    );
    expect(updateFiles(plan, rendered, record).map((f) => f.path)).toEqual([
      "lefthook.yml",
      RECORD_PATH,
    ]);
  });

  it("GivenPinsAtTheUpdatesCommit_WhenPlanned_ThenNothingIsRepinned", () => {
    const plan = planBaselinePr(
      rendered,
      new Map([
        [".github/workflows/release-note.yml", pinned(NEW)],
        [".github/workflows/ci.yml", pinned(NEW, "# new\n")],
      ]),
      opts,
    );
    expect(plan.repin).toEqual([]);
  });

  it("GivenHeldWorkflows_WhenPlanned_ThenStalePinsAreLeftAlone", () => {
    const plan = planBaselinePr(
      rendered,
      new Map([[".github/workflows/release-note.yml", pinned(OLD)]]),
      { ...opts, holdWorkflows: true },
    );
    expect(plan.repin).toEqual([]);
  });
});
