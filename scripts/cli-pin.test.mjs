import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cleanGitEnv } from "./git-env.mjs";
import {
  isLiveDoc,
  PIN_FILE,
  pickBase,
  pinBumpProblem,
  pinTag,
  shipsInCli,
  staleDocTags,
} from "./cli-pin.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pin = (tag) =>
  `export const BASELINE_CLI = "npx -y github:albernhagen/andy-intelligence#${tag}";\n`;

describe("shipsInCli", () => {
  it.each([
    "platform/baseline/github/ruleset-main.json",
    "platform/baseline/github.mjs",
    "platform/baseline/catch-up.json",
    "platform/baseline/manifest.json",
    "scripts/git-env.mjs",
    "scripts/postinstall.mjs",
  ])("GivenACliFile_%s_WhenChecked_ThenTrue", (p) => {
    expect(shipsInCli(p)).toBe(true);
  });

  it.each(["platform/baseline/github.test.mjs", "package.json", "apps/api/src/x.ts", "docs/a.md"])(
    "GivenAFileTheCliDoesntShip_%s_WhenChecked_ThenFalse",
    (p) => {
      expect(shipsInCli(p)).toBe(false);
    },
  );
});

describe("pinTag", () => {
  it("GivenPinFileText_WhenParsed_ThenItsTagElseNull", () => {
    expect(pinTag(`// x\n${pin("v1.4.0")}`)).toBe("v1.4.0");
    expect(pinTag(pin("main"))).toBeNull();
    expect(pinTag("const BASELINE_CLI = 1;")).toBeNull();
    expect(pinTag(null)).toBeNull();
  });
});

describe("pinBumpProblem", () => {
  const ruleset = ["platform/baseline/github/ruleset-main.json"];

  it("GivenARulesetChangeOnTheSameTag_WhenChecked_ThenAsksForANewerTag", () => {
    const problem = pinBumpProblem({ changed: ruleset, baseTag: "v1.3.0", headTag: "v1.3.0" });
    expect(problem).toContain("platform/baseline/github/ruleset-main.json");
    expect(problem).toContain("newer than v1.3.0");
    expect(problem).toContain(PIN_FILE);
  });

  it("GivenAnOlderTag_WhenChecked_ThenComparedAsNumbersNotText", () => {
    expect(pinBumpProblem({ changed: ruleset, baseTag: "v1.10.0", headTag: "v1.9.0" })).toMatch(
      /newer than v1\.10\.0/,
    );
  });

  it("GivenANewerTag_WhenChecked_ThenNoProblem", () => {
    for (const headTag of ["v1.9.1", "v1.10.0", "v2.0.0"]) {
      expect(pinBumpProblem({ changed: ruleset, baseTag: "v1.9.0", headTag })).toBeNull();
    }
  });

  it("GivenNoChangeToWhatTheCliShips_WhenChecked_ThenNoProblem", () => {
    const changed = ["apps/web/src/a.tsx", "platform/baseline/plan.test.mjs", "package.json"];
    expect(pinBumpProblem({ changed, baseTag: "v1.3.0", headTag: "v1.3.0" })).toBeNull();
  });

  it("GivenThePinRemoved_WhenChecked_ThenAProblem", () => {
    expect(pinBumpProblem({ changed: ruleset, baseTag: "v1.3.0", headTag: null })).toMatch(
      /no vX\.Y\.Z tag/,
    );
  });

  it("GivenABaseWithoutAPin_WhenChecked_ThenNoProblem", () => {
    expect(pinBumpProblem({ changed: ruleset, baseTag: null, headTag: "v1.0.0" })).toBeNull();
  });
});

describe("staleDocTags", () => {
  it("GivenADocOnAnOlderTag_WhenChecked_ThenEachLineNamed", () => {
    const text = "run\n`npx -y github:albernhagen/andy-intelligence#v1.3.0 apply x`\n#v1.4.0 ok";
    expect(staleDocTags("docs/a.md", text, "v1.4.0")).toEqual([
      "docs/a.md:2: names v1.3.0, not the pinned v1.4.0",
    ]);
    expect(staleDocTags("docs/a.md", text, "v1.3.0")).toEqual([]);
  });

  it("GivenDocPaths_WhenSorted_ThenHistoryAndAdrsAreNotLive", () => {
    expect(isLiveDoc("README.md")).toBe(true);
    expect(isLiveDoc("docs/runbooks/onboard-a-repo.md")).toBe(true);
    expect(isLiveDoc("docs/build-log/2026-12-01-release-tags-on-merge.md")).toBe(false);
    expect(isLiveDoc("docs/spikes/AI-1.md")).toBe(false);
    expect(isLiveDoc("docs/architecture/adr/0168-x.md")).toBe(false);
    expect(isLiveDoc("apps/web/design.md")).toBe(false);
  });
});

describe("pickBase", () => {
  it("GivenAPrMergeCommitAndNoOriginMain_WhenPicking_ThenItTakesTheBaseParent", () => {
    expect(pickBase({ parents: "m b h\n", fork: null })).toBe("b");
  });
  it("GivenABranchWhoseHeadMergedMainIn_WhenPicking_ThenItTakesTheForkPointNotTheBranch (AI-1416)", () => {
    expect(pickBase({ parents: "m branch main\n", fork: "main" })).toBe("main");
  });
  it("GivenABranchThatLeftMain_WhenPicking_ThenItTakesTheForkPoint", () => {
    expect(pickBase({ parents: "h p", fork: "f" })).toBe("f");
  });
  it("GivenMainItself_WhenPicking_ThenItTakesHead", () => {
    expect(pickBase({ parents: "h p", fork: "h" })).toBe("h");
  });
  it("GivenNoOriginMain_WhenPicking_ThenItTakesHead", () => {
    expect(pickBase({ parents: "h", fork: null })).toBe("h");
  });
  it("GivenNoGitHistory_WhenPicking_ThenItIsNull", () => {
    expect(pickBase({ parents: null, fork: null })).toBeNull();
  });
});

// Both rules applied to this checkout (AI-973). Base: in CI the PR's merge commit has its base
// parent (`check` fetches depth 2); else where this branch left origin/main; else HEAD, so
// uncommitted work is what's checked.
describe("this checkout", () => {
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", env: cleanGitEnv() });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const lines = (text) => (text ? text.split("\n").filter(Boolean) : []);
  const headTag = pinTag(readFileSync(path.join(ROOT, PIN_FILE), "utf8"));

  it("GivenChangesToWhatTheCliShips_WhenChecked_ThenBaselineCliPinsANewerTag", () => {
    const from = pickBase({
      parents: git("rev-list", "--parents", "-n", "1", "HEAD"),
      fork: git("merge-base", "origin/main", "HEAD"),
    });
    const diff = from && git("diff", "--name-only", from);
    const basePin = from && git("show", `${from}:${PIN_FILE}`);
    // Locally, no git history means nothing to compare; in CI a missing base must fail, or a
    // shallow fetch would let a ruleset change merge without a bump (fail closed).
    if (!process.env.CI && (from === null || diff === null || basePin === null)) return;
    expect(from, "no base commit to compare with (fetch depth?)").not.toBeNull();
    expect(diff, `git diff against ${from} failed`).not.toBeNull();
    expect(basePin, `${PIN_FILE} unreadable at ${from}`).not.toBeNull();
    const changed = [...lines(diff), ...lines(git("ls-files", "--others", "--exclude-standard"))];
    expect(pinBumpProblem({ changed, baseTag: pinTag(basePin), headTag })).toBeNull();
  });

  it("GivenDocsThatShowTheCli_WhenChecked_ThenTheyNameThePinnedTag", () => {
    const docs = lines(git("ls-files", "--", "*.md")).filter(isLiveDoc);
    expect(docs.length).toBeGreaterThan(0);
    const stale = docs.flatMap((f) =>
      staleDocTags(f, readFileSync(path.join(ROOT, f), "utf8"), headTag),
    );
    expect(stale).toEqual([]);
  });
});
