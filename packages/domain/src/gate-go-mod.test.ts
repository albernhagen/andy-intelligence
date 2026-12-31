import type { HeadCheck, RequiredCheck } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { decideGate } from "./gate";
import { goModChange, judgeGoMods, MAX_GO_MODS } from "./gate-go-mod";

const HEAD = "a".repeat(40);
const BASE = "module x\n\ngo 1.24\n\nrequire a.com/a v1.0.0\n";
const NEW = `${BASE}require b.com/b v1.2.0\n`;
const marker = (ids: string, head = HEAD) =>
  `<!-- security-review -->\n<!-- reviewed-sha: ${head} -->\n<!-- new-go-modules: ${ids} -->\n### ok`;

const check = (name: string, conclusion: HeadCheck["conclusion"] = "success"): HeadCheck => ({
  name,
  status: "completed",
  conclusion,
  sourceId: "1",
});
const required: RequiredCheck[] = ["scans", "security-review"].map((name) => ({
  name,
  sourceId: "1",
}));

const judge = (
  text: string | null,
  over: {
    comment?: string | null;
    checks?: HeadCheck[];
    paths?: string[];
    base?: string;
    mode?: string;
  } = {},
) => {
  const host = {
    readFile: vi.fn(async (_repo: string, _path: string, ref: string) =>
      ref === HEAD ? text : (over.base ?? BASE),
    ),
    listTree: vi.fn(async () => ({
      paths: over.paths ?? ["go.mod"],
      files: (over.paths ?? ["go.mod"]).map((path) => ({
        path,
        mode: over.mode ?? "100644",
        sha: HEAD,
      })),
      truncated: false,
    })),
    reviewComment: vi.fn(async () => over.comment ?? null),
  };
  const files = (over.paths ?? ["go.mod"]).map((path) => ({ path, previousPath: null }));
  const pr = { number: 1, headSha: HEAD, baseRef: "main" };
  const checks = over.checks ?? required.map((r) => check(r.name));
  return { host, verdict: judgeGoMods(host, { repo: "a/b", pr, files, required, checks }) };
};

describe("goModChange (AI-1475)", () => {
  it("GivenAddedRaisedAndNewFiles_WhenCompared_ThenOnlyNewModulesAreAdded", () => {
    const raised = NEW.replace("a.com/a v1.0.0", "a.com/a v1.1.0");
    expect(goModChange(BASE, raised)).toEqual({ held: [], added: ["b.com/b@v1.2.0"] });
    expect(goModChange(null, BASE)).toEqual({ held: [], added: ["a.com/a@v1.0.0"] });
  });

  it.each([
    "replace a.com/a => evil.com/a v1.0.0",
    "replace (\n\ta.com/a => evil.com/a v1.0.0\n)",
    "require ( // hidden\n\tevil.com/a v1.0.0\n)",
    'require "evil.com/a" v1.0.0',
  ])("GivenALineThatCouldBringAModuleIn_WhenCompared_ThenItHolds %#", (line) => {
    expect(goModChange(BASE, `${BASE}${line}\n`).held).toHaveLength(1);
  });

  it("GivenLinesThatBringNothingIn_WhenCompared_ThenNothingHolds", () => {
    const head = `${BASE.replace("1.24", "1.25")}toolchain go1.25.1\nreplace a.com/a => ../a\nexclude a.com/a v0.9.0\n// note\ntool (\n\ta.com/a/cmd\n)\n`;
    expect(goModChange(BASE, head)).toEqual({ held: [], added: [] });
  });
});

it("GivenAFolderReplacementTakenAway_WhenCompared_ThenItHoldsButMovingItIntoABlockDoesNot", () => {
  // `a.com/a` came from ./a; without the line Go fetches it.
  const replaced = `${BASE}replace a.com/a => ./a\n`;
  expect(goModChange(replaced, BASE).held).toHaveLength(1);
  expect(goModChange(replaced, `${BASE}replace (\n\ta.com/a => ./a\n)\n`).held).toEqual([]);
});

describe("judgeGoMods (AI-1475)", () => {
  it("GivenAModuleThisCommitsReviewLookedUp_WhenJudged_ThenNothingHolds", async () => {
    const { verdict } = judge(NEW, { comment: marker("b.com/b@v1.2.0") });
    expect(await verdict).toEqual({ held: [], notes: [] });
  });

  it.each([
    ["another version", { comment: marker("b.com/b@v1.2.1") }, /didn't look up/],
    ["another commit", { comment: marker("b.com/b@v1.2.0", "b".repeat(40)) }, /didn't look up/],
    ["no comment", {}, /didn't look up/],
    [
      "dependency review red",
      {
        comment: marker("b.com/b@v1.2.0"),
        checks: [check("scans", "failure"), check("security-review")],
      },
      /dependency review hasn't passed/,
    ],
  ])("GivenAnAddedModuleAnd %s_WhenJudged_ThenItHoldsAndSaysWhich", async (_what, over, why) => {
    const { held, notes } = await judge(NEW, over).verdict;
    expect(held).toEqual(["go.mod"]);
    expect(notes[0]).toMatch(why);
    expect(notes[0]).toMatch(/`go.mod`: it adds `b.com\/b/);
  });

  it("GivenNoGoFileOrOnlyARaisedVersion_WhenJudged_ThenNothingHoldsAndNoCommentIsRead", async () => {
    const other = judge(NEW, { paths: ["main.go", "go.sum", "docs/go.mod.md"] });
    expect((await other.verdict).held).toEqual([]);
    expect(other.host.readFile).not.toHaveBeenCalled();
    const raised = judge(BASE.replace("v1.0.0", "v1.1.0"));
    expect((await raised.verdict).held).toEqual([]);
    expect(raised.host.reviewComment).not.toHaveBeenCalled();
  });

  it("GivenAGoModTurnedIntoALink_WhenJudged_ThenItHoldsThoughItsTextIsTheSame", async () => {
    const { held, notes } = await judge(BASE, { mode: "120000" }).verdict;
    expect(held).toEqual(["go.mod"]);
    expect(notes[0]).toMatch(/may be a link/);
    const unlisted = judge(BASE);
    unlisted.host.listTree.mockRejectedValue(new Error("down"));
    const pr = { number: 1, headSha: HEAD, baseRef: "main" };
    const files = [{ path: "go.mod", previousPath: null }];
    const again = judgeGoMods(unlisted.host, { repo: "a/b", pr, files, required, checks: [] });
    expect((await again).held).toEqual(["go.mod"]);
  });

  it("GivenAFileThatCantBeReadOrIsPastTheCap_WhenJudged_ThenItHolds", async () => {
    expect((await judge(null).verdict).held).toEqual(["go.mod"]);
    const failing = judge(NEW);
    failing.host.readFile.mockRejectedValue(new Error("down"));
    expect(
      (
        await judgeGoMods(failing.host, {
          repo: "a/b",
          pr: { number: 1, headSha: HEAD, baseRef: "main" },
          files: [{ path: "go.work", previousPath: null }],
          required,
          checks: [],
        })
      ).held,
    ).toEqual(["go.work"]);
    const paths = Array.from({ length: MAX_GO_MODS + 1 }, (_, i) => `m${i}/go.mod`);
    const { held } = await judge(BASE, { paths }).verdict;
    expect(held).toEqual([`m${MAX_GO_MODS}/go.mod`]);
  });

  it("GivenAHeldGoMod_WhenTheGateDecides_ThenItIsAndysInEveryMode", () => {
    for (const autopilot of [true, false]) {
      const decision = decideGate({
        verification: [{ command: "go test", passed: true, output: "ok" }],
        draft: false,
        intoDefaultBranch: true,
        files: { items: [{ path: "go.mod", previousPath: null }], complete: true },
        codeowners: [],
        required,
        checks: { items: required.map((r) => check(r.name)), complete: true },
        autopilot,
        goMods: { held: ["go.mod"], notes: ["`go.mod`: why"] },
      });
      expect(decision.reasons).toContain("protected_path");
      expect(decision.protectedFiles).toEqual(["go.mod"]);
      expect(decision.manifestNotes).toEqual(["`go.mod`: why"]);
    }
  });
});
