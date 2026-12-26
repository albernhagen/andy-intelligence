import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_NAME,
  buildBody,
  findShots,
  plain,
  publishShots,
  readCheck,
} from "./preview-shots-report.mjs";
import { ReportError, Skip } from "./screenshot-report.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const HEAD = "a".repeat(40);
const REPO = "o/r";

/** A downloaded `preview-shots` folder: check.json and the named PNGs. */
function shotsDir({ check, files = { "a.png": PNG, "sub/b.png": PNG } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "preview-shots-test-"));
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
  const body = check ?? {
    pr: 7,
    headSha: HEAD,
    shots: [
      { path: "a.png", caption: "Home <b>page</b> @x", ticket: "MEDI-1", criterion: "It shows" },
      { path: "sub/b.png", caption: "[link](https://evil.test)", ticket: "MEDI-1", criterion: "" },
    ],
  };
  writeFileSync(join(dir, "check.json"), typeof body === "string" ? body : JSON.stringify(body));
  return dir;
}

const pull = (extra = {}) => ({
  number: 7,
  state: "open",
  head: { sha: HEAD, repo: { full_name: REPO } },
  body: "",
  ...extra,
});

/** Records what would be published, with a copy of the staged folder's files. */
function fakeArtifacts({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    publish(args) {
      calls.push({
        ...args,
        files: readdirSync(args.dir).sort(),
        body: readFileSync(join(args.dir, args.file), "utf8"),
      });
      if (fail) throw Object.assign(new Error("x"), { stderr: "HTTP 503 unavailable" });
      return 12;
    },
  };
}

describe("plain", () => {
  it("GivenModelText_WhenMadePlain_ThenNoHtmlLinksOrMentions", () => {
    expect(plain("<img> [a](b) @x\n*y* https://e.test")).toBe(
      "&lt;img&gt; \\[a\\](b) @\u200bx \\*y\\* https:/\u200b/e.test",
    );
  });
});

describe("readCheck", () => {
  it("GivenAGoodCheck_WhenRead_ThenItsPrHeadAndShots", () => {
    expect(readCheck(shotsDir()).shots).toHaveLength(2);
  });

  it.each([
    ["not json", "no readable check.json"],
    [{ pr: 0, headSha: HEAD, shots: [] }, "no PR"],
    [{ pr: 7, headSha: "x", shots: [] }, "no head commit"],
    [{ pr: 7, headSha: HEAD, shots: [{ path: "../x.png" }] }, "not a safe screenshot path"],
    [{ pr: 7, headSha: HEAD, shots: [{ path: "a.png" }, { path: "a.png" }] }, "named twice"],
  ])("GivenABadCheck %j_WhenRead_ThenRefused", (check, why) => {
    expect(() => readCheck(shotsDir({ check }))).toThrow(why);
  });

  it("GivenNoShots_WhenRead_ThenNothingToDo", () => {
    expect(() => readCheck(shotsDir({ check: { pr: 7, headSha: HEAD, shots: [] } }))).toThrow(Skip);
  });
});

describe("buildBody", () => {
  it("GivenShots_WhenBuilt_ThenOneEscapedSectionAndImageEach", () => {
    const body = buildBody({
      pr: 7,
      headSha: HEAD,
      shots: [{ ticket: "MEDI-1", criterion: "It shows", caption: "<b>x</b>", staged: "01-a.png" }],
    });
    expect(body).toContain("PR #7 at `aaaaaaa`");
    expect(body).toContain(
      "## MEDI-1: It shows\n\n&lt;b&gt;x&lt;/b&gt;\n\n![screenshot](01-a.png)",
    );
  });
});

describe("findShots", () => {
  const gh = (artifacts) => (args) => {
    expect(args).toEqual(["api", "repos/o/r/actions/runs/5/artifacts?name=preview-shots"]);
    return { artifacts };
  };
  it("GivenTheRunUploadedShots_WhenFound_ThenItsId", () => {
    expect(
      findShots({ env: { GH_REPO: REPO, RUN_ID: "5" }, gh: gh([{ name: "preview-shots" }]) }),
    ).toEqual({ runId: "5" });
  });

  it("GivenNoneOrExpired_WhenFound_ThenNothingToDo", () => {
    const env = { GH_REPO: REPO, RUN_ID: "5" };
    expect(() => findShots({ env, gh: gh([]) })).toThrow(Skip);
    expect(() => findShots({ env, gh: gh([{ name: "preview-shots", expired: true }]) })).toThrow(
      Skip,
    );
  });

  it("GivenABadRunId_WhenFound_ThenRefused", () => {
    expect(() => findShots({ env: { GH_REPO: REPO, RUN_ID: "5;x" }, gh: () => null })).toThrow(
      ReportError,
    );
  });
});

describe("publishShots", () => {
  const env = (dir) => ({ GH_REPO: REPO, IMAGES_DIR: dir });

  it("GivenAnOpenPrAtTheCheckedHead_WhenPublished_ThenOnThatCommitWithFlatStagedImages", () => {
    const artifacts = fakeArtifacts();
    const result = publishShots({ env: env(shotsDir()), gh: () => pull(), artifacts });
    expect(result).toEqual({ pr: 7, shots: 2, artifact: 12 });
    const [call] = artifacts.calls;
    expect(call).toMatchObject({
      repo: REPO,
      pr: 7,
      commit: HEAD,
      file: "report.md",
      name: ARTIFACT_NAME,
      attach: ["01-a.png", "02-b.png"],
    });
    expect(call.files).toEqual(["01-a.png", "02-b.png", "report.md"]);
    expect(call.body).toContain("Home &lt;b&gt;page&lt;/b&gt; @\u200bx");
    expect(call.body).not.toContain("https://evil.test");
  });

  it("GivenThePrMovedOn_WhenPublished_ThenNothingIsPublished", () => {
    const artifacts = fakeArtifacts();
    const moved = pull({ head: { sha: "b".repeat(40), repo: { full_name: REPO } } });
    expect(() => publishShots({ env: env(shotsDir()), gh: () => moved, artifacts })).toThrow(Skip);
    expect(artifacts.calls).toHaveLength(0);
  });

  it("GivenAForkOrClosedPr_WhenPublished_ThenNothingIsPublished", () => {
    const artifacts = fakeArtifacts();
    const fork = pull({ head: { sha: HEAD, repo: { full_name: "x/r" } } });
    expect(() => publishShots({ env: env(shotsDir()), gh: () => fork, artifacts })).toThrow(Skip);
    expect(() =>
      publishShots({ env: env(shotsDir()), gh: () => pull({ state: "closed" }), artifacts }),
    ).toThrow(Skip);
    expect(artifacts.calls).toHaveLength(0);
  });

  it("GivenAFileThatIsNotAPng_WhenPublished_ThenRefusedBeforeAnyCall", () => {
    let asked = false;
    const dir = shotsDir({ files: { "a.png": Buffer.from("nope"), "sub/b.png": PNG } });
    expect(() =>
      publishShots({ env: env(dir), gh: () => (asked = true), artifacts: fakeArtifacts() }),
    ).toThrow("not a PNG");
    expect(asked).toBe(false);
  });

  it("GivenAMissingScreenshot_WhenPublished_ThenRefused", () => {
    const dir = shotsDir({ files: { "a.png": PNG } });
    expect(() =>
      publishShots({ env: env(dir), gh: () => pull(), artifacts: fakeArtifacts() }),
    ).toThrow("missing");
  });

  it("GivenGitHubRefuses_WhenPublished_ThenAWarningNotAFailure", () => {
    const result = publishShots({
      env: env(shotsDir()),
      gh: () => pull(),
      artifacts: fakeArtifacts({ fail: true }),
    });
    expect(result).toEqual({ pr: 7, shots: 2, artifact: null, warning: "HTTP 503 unavailable" });
  });
});

describe("the extension pin", () => {
  it("GivenBothReports_ThenTheyInstallTheSameCheckedBinary", () => {
    const pin = (action) => {
      const text = readFileSync(
        new URL(`../platform/actions/${action}/action.yml`, import.meta.url),
        "utf8",
      );
      return [/VERSION: (\S+)/.exec(text)?.[1], /SHA256: (\S+)/.exec(text)?.[1]];
    };
    expect(pin("preview-shots-report")).toEqual(pin("screenshot-report"));
    expect(pin("preview-shots-report")[1]).toMatch(/^[0-9a-f]{64}$/);
  });
});
