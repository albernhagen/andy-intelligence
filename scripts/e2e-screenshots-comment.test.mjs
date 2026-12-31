import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MARKER,
  MAX_ARTIFACT_BYTES,
  MAX_NAMES,
  buildComment,
  comment,
  imagesIn,
  listArtifactZip,
  nameSpan,
} from "./e2e-screenshots-comment.mjs";
import { ReportError, Skip } from "./screenshot-report.mjs";

const HEAD = "a".repeat(40);
const REPO = "o/r";
const ENV = { GH_REPO: REPO, RUN_ID: "5" };
const BOT = "github-actions[bot]";

const RUN = {
  id: 5,
  event: "pull_request",
  path: ".github/workflows/e2e.yml@refs/pull/7/merge",
  head_branch: "agent/X-1/run",
  head_sha: HEAD,
  head_repository: { full_name: REPO },
};
const PULL = { number: 7, state: "open", head: { sha: HEAD, repo: { full_name: REPO } }, body: "" };
const SHOTS = { id: 90, name: "e2e-screenshots", expired: false, size_in_bytes: 1000 };

/** A fake GitHub: the run, its artifacts, the open PRs and the PR's comments. Records writes. */
function fakeGh({ run = RUN, artifacts = [SHOTS], pulls = [PULL], comments = [] } = {}) {
  const writes = [];
  const gh = (args, input) => {
    if (args[1] === "-X") {
      writes.push({ method: args[2], path: args[3], body: JSON.parse(input).body });
      return {};
    }
    const path = args[1];
    if (path.includes("/artifacts")) return { artifacts };
    if (path.includes("/actions/runs/")) return run;
    if (path.includes("/pulls?")) return pulls;
    const page = Number(/[?&]page=(\d+)/.exec(path)[1]);
    return comments.slice((page - 1) * 100, page * 100);
  };
  return { gh, writes };
}

const go = (github, names = ["apps/web/e2e-screenshots/home.png"]) =>
  comment({ env: ENV, gh: github.gh, listZip: () => names });

describe("e2e screenshots comment", () => {
  it("GivenScreenshots_WhenTheRunEnds_ThenOneCommentLinksTheArtifactAndListsThem", () => {
    const github = fakeGh();
    expect(go(github, ["b/e2e-screenshots/b.png", "a/e2e-screenshots/a.png"])).toEqual({
      pr: 7,
      images: 2,
      comment: "posted",
    });
    expect(github.writes).toHaveLength(1);
    const [w] = github.writes;
    expect([w.method, w.path]).toEqual(["POST", `repos/${REPO}/issues/7/comments`]);
    expect(w.body.startsWith(MARKER)).toBe(true);
    expect(w.body).toContain("2 screenshots");
    expect(w.body).toContain(
      "[e2e-screenshots](https://github.com/o/r/actions/runs/5/artifacts/90)",
    );
    expect(w.body.indexOf("a.png")).toBeLessThan(w.body.indexOf("b.png"));
  });

  it("GivenItsEarlierComment_WhenANewRunEnds_ThenThatCommentIsEdited", () => {
    const comments = Array.from({ length: 120 }, (_, i) => ({
      id: i + 1,
      user: { login: "someone" },
      // The same text by a person is not this script's comment.
      body: i === 0 ? MARKER : "hi",
    }));
    comments[110] = { id: 555, user: { login: BOT }, body: `${MARKER}\nold` };
    const github = fakeGh({ comments });
    expect(go(github).comment).toBe("updated");
    expect(github.writes.map((w) => [w.method, w.path])).toEqual([
      ["PATCH", `repos/${REPO}/issues/comments/555`],
    ]);
  });

  it("GivenShardsAndARerun_WhenRead_ThenEachShardsNewestArtifactIsLinked", () => {
    const artifacts = [
      { ...SHOTS, id: 1, name: "e2e-screenshots-1" },
      { ...SHOTS, id: 3, name: "e2e-screenshots-1" },
      { ...SHOTS, id: 2, name: "e2e-screenshots-10" },
      { ...SHOTS, id: 4, name: "e2e-screenshots-2" },
      { ...SHOTS, id: 9, name: "e2e-screenshots-x" },
      { ...SHOTS, id: 8, name: "e2e-screenshots-3", expired: true },
    ];
    const github = fakeGh({ artifacts });
    go(github);
    const ids = [...github.writes[0].body.matchAll(/artifacts\/(\d+)\)/g)].map((m) => m[1]);
    expect(ids).toEqual(["3", "4", "2"]);
  });

  it.each([
    ["a push run", { run: { ...RUN, event: "push" } }, /not a pull request run/],
    ["a fork's run", { run: { ...RUN, head_repository: { full_name: "x/r" } } }, /not a pull/],
    ["another workflow", { run: { ...RUN, path: ".github/workflows/x.yml" } }, /not a pull/],
    ["an unsafe branch", { run: { ...RUN, head_branch: "a b" } }, /branch name/],
    ["no artifact", { artifacts: [] }, /uploaded no screenshots/],
    ["a closed PR", { pulls: [] }, /no open PR/],
    [
      "a PR that moved on",
      { pulls: [{ ...PULL, head: { ...PULL.head, sha: "b".repeat(40) } }] },
      /no open PR/,
    ],
    ["two PRs on the branch", { pulls: [PULL, { ...PULL, number: 8 }] }, /more than one/],
    [
      "a huge artifact",
      { artifacts: [{ ...SHOTS, size_in_bytes: MAX_ARTIFACT_BYTES + 1 }] },
      /too large/,
    ],
  ])("Given_%s_WhenRead_ThenNothingIsPosted", (_, given, why) => {
    const github = fakeGh(given);
    expect(() => go(github)).toThrow(Skip);
    expect(() => go(github)).toThrow(why);
    expect(github.writes).toEqual([]);
  });

  it("GivenAnArtifactWithNoImages_WhenRead_ThenNothingIsPosted", () => {
    const github = fakeGh();
    const names = ["apps/web/test-results/trace.zip", "apps/web/playwright-report/data/x.png"];
    expect(() => go(github, names)).toThrow(/holds no screenshots/);
    expect(github.writes).toEqual([]);
  });

  it("GivenBadInput_WhenRun_ThenItFails", () => {
    const { gh } = fakeGh();
    const run = (env) => () => comment({ env, gh, listZip: () => [] });
    expect(run({ ...ENV, GH_REPO: "o/r/x" })).toThrow(ReportError);
    expect(run({ ...ENV, RUN_ID: "5;ls" })).toThrow(ReportError);
  });
});

describe("artifact file names are untrusted", () => {
  it("GivenHostileNames_WhenListed_ThenEachStaysInsideItsCodeSpan", () => {
    const name = "e2e-screenshots/`</details>\r[x](https://evil.test) @you <img src=x>.png";
    const span = nameSpan(name);
    expect(span).toMatch(/^`[A-Za-z0-9 ._/()+=,?-]+`$/);
    expect(nameSpan(`${"a".repeat(500)}.png`).length).toBeLessThan(170);
  });

  it("GivenManyNames_WhenListed_ThenTheRestAreCounted", () => {
    const images = Array.from({ length: MAX_NAMES + 3 }, (_, i) => `e2e-screenshots/${i}.png`);
    const body = buildComment({ headSha: HEAD, artifacts: [{ name: "n", url: "u", images }] });
    expect(body.match(/^- `/gm)).toHaveLength(MAX_NAMES);
    expect(body).toContain("- and 3 more");
  });

  it("GivenZipEntries_WhenFiltered_ThenOnlyImagesOutsideTheReport", () => {
    expect(
      imagesIn(["b.PNG", "a.webp", "c.txt", "playwright-report/d.png", "test-results/e.jpeg"]),
    ).toEqual(["a.webp", "b.PNG", "test-results/e.jpeg"]);
  });
});

describe("listArtifactZip", () => {
  it("GivenAnArtifact_WhenListed_ThenItsNamesAreReadWithoutExtracting", () => {
    const calls = [];
    const run = (cmd, args) => {
      calls.push([cmd, ...args]);
      return cmd === "unzip" ? "e2e-screenshots/a.png\ne2e-screenshots/b.png\n" : "";
    };
    expect(listArtifactZip(REPO, 90, run)).toEqual([
      "e2e-screenshots/a.png",
      "e2e-screenshots/b.png",
    ]);
    expect(calls[0]).toEqual(["gh", "api", `repos/${REPO}/actions/artifacts/90/zip`]);
    expect(calls[1].slice(0, 2)).toEqual(["unzip", "-Z1"]);
  });
});

describe("managed workflow and action", () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
  const workflow = read("../template/.github/workflows/e2e-screenshots.yml");
  const e2e = read("../platform/actions/e2e/action.yml");

  it("GivenTheCommentJob_WhenRead_ThenItWritesOnlyPrCommentsAndRunsNoPrCode", () => {
    expect(workflow).toContain("\npermissions: {}\n");
    const perms = /\n {4}permissions:\n((?: {6}.*\n)+)/.exec(workflow)[1];
    expect([...perms.matchAll(/^ {6}([\w-]+: \w+)/gm)].map((m) => m[1])).toEqual([
      "pull-requests: write",
      "actions: read",
    ]);
    expect(workflow).toContain("workflow_run:");
    expect(workflow).not.toMatch(
      /actions\/checkout|pull_request_target|^\s*run:|download-artifact/m,
    );
  });

  it("GivenTheE2eWorkflow_WhenRead_ThenTheTriggerNamesIt", () => {
    const name = /^name: (.+)$/m.exec(read("../template/.github/workflows/e2e.yml"))[1];
    expect(workflow).toContain(`workflows: ["${name}"]`);
  });

  /** Runs the action's "Find screenshots" step in `files`, returning its `found` output. */
  function found(files, bin = null) {
    const root = mkdtempSync(join(tmpdir(), "e2e-find-"));
    for (const f of files) {
      mkdirSync(join(root, f, ".."), { recursive: true });
      writeFileSync(join(root, f), "x");
    }
    const step = e2e.slice(e2e.indexOf("- name: Find screenshots"));
    const block = step.slice(step.indexOf("run: |\n") + 7, step.indexOf("    # One artifact"));
    const out = join(root, "output");
    execFileSync("bash", ["-eo", "pipefail", "-c", block], {
      cwd: root,
      env: { PATH: (bin ? `${bin}:` : "") + process.env.PATH, GITHUB_OUTPUT: out },
    });
    return readFileSync(out, "utf8").trim();
  }

  it("GivenARunsFiles_WhenSearched_ThenOnlyScreenshotFoldersCount", () => {
    expect(
      found([
        "apps/web/e2e-screenshots/home.png",
        "apps/web/test-results/a/test-failed-1.png",
        "apps/web/playwright-report/data/copy.png",
        "apps/web/public/logo.png",
        "node_modules/x/test-results/y.png",
      ]),
    ).toBe("found=2");
    expect(found(["apps/web/test-results/trace.zip"])).toBe("found=0");
  });

  it("GivenAnUnreadableFolder_WhenSearched_ThenTheStepStillPassesWithTheRest", () => {
    // A `find` that lists one image, then fails as it does on a folder it can't read.
    const bin = mkdtempSync(join(tmpdir(), "e2e-bin-"));
    writeFileSync(join(bin, "find"), "#!/bin/sh\necho a/e2e-screenshots/x.png\nexit 1\n", {
      mode: 0o755,
    });
    expect(found([], bin)).toBe("found=1");
  });

  it("GivenCommittedScreenshots_WhenTheChecksStart_ThenTheyAreCleared", () => {
    const line = /^ *(find \. .*-name e2e-screenshots .*)$/m.exec(e2e)[1];
    const root = mkdtempSync(join(tmpdir(), "e2e-clear-"));
    for (const f of ["apps/web/e2e-screenshots/old.png", "apps/web/src/a.ts"]) {
      mkdirSync(join(root, f, ".."), { recursive: true });
      writeFileSync(join(root, f), "x");
    }
    execFileSync("bash", ["-eo", "pipefail", "-c", line], { cwd: root });
    expect(existsSync(join(root, "apps/web/e2e-screenshots"))).toBe(false);
    expect(existsSync(join(root, "apps/web/src/a.ts"))).toBe(true);
    expect(e2e.indexOf(line)).toBeLessThan(e2e.indexOf("pnpm exec playwright test"));
  });

  it("GivenTheE2eAction_WhenItUploads_ThenOneArtifactKept14Days", () => {
    expect(e2e).toMatch(/continue-on-error: true\n\s+uses: actions\/upload-artifact@/);
    expect(e2e.match(/actions\/upload-artifact@/g)).toHaveLength(1);
    expect(e2e).toContain("name: e2e-screenshots${{");
    expect(e2e).toContain("retention-days: 14");
    expect(e2e).toContain("if-no-files-found: ignore");
  });
});
