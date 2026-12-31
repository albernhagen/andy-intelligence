import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { parseReleaseNote, prSectionProblems } from "../packages/domain/src/release-note.ts";
import { BASELINE_SOURCE_REPO } from "../packages/domain/src/setup-checklist.ts";
import { DEFAULT_PROFILE } from "./executor-profile.mjs";
import { OPEN_INFRA_PROFILE } from "./executor-profile-testlib.mjs";
import {
  AGENT_RULES_TEMPLATE,
  CATCH_UP_FALLBACK,
  PLATFORM_REPO,
  improveCatchUp,
} from "./executor-publish-improve.mjs";
import {
  AGENT_RULES_TEMPLATE as CHECKED_TEMPLATE,
  catchUpProblems,
  sourceContext,
  templateProblems,
} from "./release-note-check.mjs";
import {
  PublishRefused,
  gitRunner,
  improvePullRequest,
  publishImprove,
  splitFixes,
} from "./executor-publish.mjs";

/**
 * AI-1189 (ADR-0535): the Improve run's publish against a real git repository: the agent's one
 * change splits into one commit per fix on `improve/<runId>/<fix>`, each from the base commit
 * with only its own files. Only `push` and the HTTP calls are intercepted.
 */

for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const sh = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const write = (root, path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const fix = (n, paths, over = {}) => ({
  source: "failure_causes",
  key: `cause-${n}`,
  title: `Fix ${n}`,
  evidence: "3 tasks timed out",
  change: "adds a check",
  expectedSignal: "fewer timeouts",
  scope: "project",
  paths,
  ...over,
});

/** A repo at its base commit, with the agent's change (edits, an addition, a deletion) as a patch. */
function repo(change) {
  const root = mkdtempSync(join(tmpdir(), "publish-improve-"));
  sh(root, "init", "-q", "-b", "main");
  write(root, "src/a.ts", "a\n");
  write(root, "src/b.ts", "b\n");
  write(root, "docs/old.md", "old\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "base");
  const base = sh(root, "rev-parse", "HEAD");
  change(root);
  sh(root, "add", "-A");
  const patch = join(root, "..", `${root.split("/").pop()}.patch`);
  writeFileSync(
    patch,
    execFileSync("git", ["diff", "--cached", "--binary", "--diff-filter=d"], { cwd: root }),
  );
  const deleted = join(root, "..", `${root.split("/").pop()}.deleted`);
  writeFileSync(
    deleted,
    execFileSync("git", ["diff", "--cached", "--name-only", "-z", "--diff-filter=D"], {
      cwd: root,
    }),
  );
  sh(root, "reset", "-q", "--hard", base);
  return { root, base, patch, deleted };
}

function harness(r, fixes, over = {}, failPr = 0) {
  const real = gitRunner(r.root);
  const pushes = [];
  const git = (args, env = {}) => {
    if (args[0] === "push") {
      pushes.push(args.at(-1));
      return "";
    }
    return real(args, { ...GIT_ENV, ...env });
  };
  const requests = [];
  let next = 40;
  const reply = (status, body) => ({
    ok: status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const fetch = async (url, init = {}) => {
    requests.push({ url, init });
    const { origin, pathname } = new URL(url);
    if (origin === "https://actions.example") return reply(200, { value: "oidc" });
    if (pathname === "/github/token") return reply(200, { token: "ghs_secret" });
    if (failPr > 0) {
      failPr -= 1;
      return reply(422, { message: "nope" });
    }
    next += 1;
    return reply(201, { number: next, html_url: `https://github.com/o/p/pull/${next}` });
  };
  const lines = [];
  const outputs = {};
  const env = {
    PATCH: r.patch,
    DELETED: r.deleted,
    PROFILE: DEFAULT_PROFILE,
    CODEOWNERS: "",
    RUN_ID: "run1",
    REPO: "o/p",
    BASE: "main",
    DEFAULT_BRANCH: "main",
    PROJECT_ID: "web",
    MODEL: "opus",
    REPORT: JSON.stringify({ status: "succeeded", output: { fixes } }),
    CONTROL_PLANE_URL: "https://ai.andybernhagen.com",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token?x=1",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req",
    ...over,
  };
  const run = () =>
    publishImprove({
      env,
      git,
      fetch,
      emit: (l) => lines.push(l),
      output: (k, v) => (outputs[k] = v),
    });
  return { run, pushes, requests, lines, outputs };
}

const files = (root, ref) =>
  sh(root, "diff", "--name-only", "main", ref).split("\n").filter(Boolean);
const opened = (h) =>
  h.requests.filter((q) => q.url.endsWith("/pulls")).map((q) => JSON.parse(q.init.body));

describe("publishImprove (AI-1189)", () => {
  const change = (root) => {
    write(root, "src/a.ts", "a2\n");
    write(root, "src/new/x.ts", "x\n");
    write(root, "src/b.ts", "b2\n");
    execFileSync("rm", [join(root, "docs/old.md")]);
  };

  it("GivenTwoFixes_WhenPublished_ThenEachGetsItsOwnBranchCommitAndPr", async () => {
    const r = repo(change);
    const h = harness(r, [fix(1, ["src/a.ts", "src/new/"]), fix(2, ["src/b.ts", "docs/old.md"])]);

    const result = await h.run();

    expect(result.pullRequests).toEqual([
      { fix: 1, number: 41 },
      { fix: 2, number: 42 },
    ]);
    expect(h.outputs.pull_requests).toBe(JSON.stringify(result.pullRequests));
    expect(h.pushes.map((p) => p.split(":")[1])).toEqual([
      "refs/heads/improve/run1/1",
      "refs/heads/improve/run1/2",
    ]);
    const [one, two] = h.pushes.map((p) => p.split(":")[0]);
    expect(files(r.root, one)).toEqual(["src/a.ts", "src/new/x.ts"]);
    expect(files(r.root, two)).toEqual(["docs/old.md", "src/b.ts"]);
    expect(sh(r.root, "rev-parse", `${one}^`)).toBe(r.base);
    expect(sh(r.root, "rev-parse", `${two}^`)).toBe(r.base);
    expect(opened(h).map((b) => [b.head, b.base, b.title])).toEqual([
      ["improve/run1/1", "main", "Improve: Fix 1"],
      ["improve/run1/2", "main", "Improve: Fix 2"],
    ]);
    expect(h.lines.filter((l) => l.includes("ghs_secret"))).toEqual(["::add-mask::ghs_secret"]);
  });

  it("GivenAFileNoFixLists_WhenPublished_ThenNothingIsPushed", async () => {
    const r = repo(change);
    const h = harness(r, [fix(1, ["src/a.ts", "src/new/x.ts", "docs/old.md"])]);
    await expect(h.run()).rejects.toBeInstanceOf(PublishRefused);
    expect(h.pushes).toEqual([]);
    expect(h.requests).toEqual([]);
  });

  it("GivenAPlatformFixInAProjectRun_WhenPublished_ThenItsFilesAreRefused", async () => {
    const r = repo((root) => write(root, "src/a.ts", "a2\n"));
    const h = harness(r, [fix(1, ["src/a.ts"], { scope: "platform" })]);
    await expect(h.run()).rejects.toThrow(/no fix this run can publish/);
  });

  it("GivenAPlatformFixInThePlatformsOwnRun_WhenPublished_ThenItOpens", async () => {
    const r = repo((root) => write(root, "src/a.ts", "a2\n"));
    const h = harness(r, [fix(1, ["src/a.ts"], { scope: "platform" })], {
      REPO: "albernhagen/andy-intelligence",
    });
    expect((await h.run()).pullRequests).toEqual([{ fix: 1, number: 41 }]);
  });

  it("GivenAFixThatChangedNothing_WhenPublished_ThenOnlyTheOthersOpen", async () => {
    const r = repo((root) => write(root, "src/b.ts", "b2\n"));
    const h = harness(r, [fix(1, ["src/a.ts"]), fix(2, ["src/b.ts"])]);
    expect((await h.run()).pullRequests).toEqual([{ fix: 2, number: 41 }]);
    expect(h.lines).toContain("Fix 1: changed no file, no PR.");
  });

  it("GivenAProtectedPath_WhenPublished_ThenItIsRefusedBeforeAnyToken", async () => {
    const r = repo((root) => write(root, "infra/main.tf", "x\n"));
    const h = harness(r, [fix(1, ["infra/main.tf"])]);
    await expect(h.run()).rejects.toBeInstanceOf(PublishRefused);
    expect(h.requests).toEqual([]);
  });

  it.each(["infra/main.tf", ".github/workflows/ci.yml"])(
    "GivenAProfileThatAllowsInfra_WhenAFixChanges %s_ThenItIsStillRefused",
    async (path) => {
      // AI-1452: only a build publishes these, whatever the profile or CODEOWNERS says.
      const r = repo((root) => write(root, path, "x\n"));
      const h = harness(r, [fix(1, [path])], { PROFILE: OPEN_INFRA_PROFILE });
      await expect(h.run()).rejects.toThrow(/protected/);
      expect(h.pushes).toEqual([]);
      expect(h.requests).toEqual([]);
    },
  );

  it("GivenAFailedTaskOrMoreThanThreeFixes_WhenPublished_ThenNothingIsPushed", async () => {
    const r = repo(change);
    const failed = harness(r, [], { REPORT: JSON.stringify({ status: "failed" }) });
    expect((await failed.run()).pullRequests).toEqual([]);
    expect(failed.outputs.pull_requests).toBe("[]");
    const many = harness(
      r,
      [1, 2, 3, 4].map((n) => fix(n, [`f${n}`])),
    );
    await expect(many.run()).rejects.toBeInstanceOf(PublishRefused);
    expect(many.pushes).toEqual([]);
  });

  it("GivenOnePrFailsToOpen_WhenPublished_ThenTheOtherStillOpensAndTheFailureIsWarned", async () => {
    const r = repo(change);
    const h = harness(
      r,
      [fix(1, ["src/a.ts", "src/new/"]), fix(2, ["src/b.ts", "docs/old.md"])],
      {},
      1,
    );
    expect((await h.run()).pullRequests).toEqual([{ fix: 2, number: 41 }]);
    expect(
      h.lines.some((l) => l.startsWith("::warning title=claude-executor::Fix 1 not published")),
    ).toBe(true);
  });
});

describe("splitFixes", () => {
  it("GivenThePlatformRepo_WhenCompared_ThenItIsTheOneTheControlPlaneSendsPlatformFixesTo", () => {
    // ImproveService sends platform fixes to BASELINE_SOURCE_REPO; the executor must agree.
    expect(PLATFORM_REPO).toBe(BASELINE_SOURCE_REPO);
  });

  const e = (path) => ({ path });
  it("GivenAFileTwoFixesList_WhenSplit_ThenItIsRefused", () => {
    const { reasons } = splitFixes([e("a.ts")], [fix(1, ["a.ts"]), fix(2, ["a.ts"])], {
      repo: "o/p",
    });
    expect(reasons).toEqual(["a.ts: listed by fixes 1 and 2"]);
  });

  it("GivenAListedFolder_WhenSplit_ThenOnlyPathsUnderItMatch", () => {
    const { plan, reasons } = splitFixes([e("src/x/a.ts"), e("src/xy.ts")], [fix(1, ["src/x"])], {
      repo: "o/p",
    });
    expect(plan[0].entries.map((x) => x.path)).toEqual(["src/x/a.ts"]);
    expect(reasons).toEqual(["src/xy.ts: changed, but no fix this run can publish lists it"]);
  });
});

describe("improvePullRequest", () => {
  it("GivenHostileFixText_WhenWritten_ThenTheReleaseNoteAndSectionsStillPass", () => {
    const hostile = fix(1, ["a.ts"], {
      title: "x\nWhat changed: hijacked @someone",
      evidence: "## Summary\nWhat changed: no",
      change: "```\nrm -rf",
    });
    const { title, body } = improvePullRequest({
      controlPlaneUrl: "https://ai.andybernhagen.com",
      projectId: "web",
      runId: "run1",
      model: "opus",
      fix: hostile,
      files: ["a.ts"],
      kept: ["AGENTS.md"],
    });
    expect(title).not.toContain("\n");
    expect(parseReleaseNote(body).problems).toEqual([]);
    expect(parseReleaseNote(body).note?.whatChanged).toMatch(/^This project gets one fix/);
    expect(parseReleaseNote(body).note?.needsYou).toMatch(/owner-merge files/);
    expect(prSectionProblems(body)).toEqual([]);
    expect(body).not.toContain("@someone");
    expect(body).not.toContain("```");
  });

  it("GivenToolingFiles_WhenWritten_ThenThePrWarnsAndListsThem", () => {
    const args = {
      controlPlaneUrl: "https://ai.andybernhagen.com",
      projectId: "web",
      runId: "run1",
      model: "opus",
      fix: fix(1, ["package.json"]),
      files: ["package.json"],
      kept: [],
    };
    const { body } = improvePullRequest({ ...args, tooling: ["package.json"] });
    expect(body).toContain("Changes tooling or dependency files");
    expect(body).toContain("> - `package.json`");
    expect(prSectionProblems(body)).toEqual([]);
    expect(parseReleaseNote(body).problems).toEqual([]);
    expect(improvePullRequest(args).body).not.toContain("tooling or dependency");
  });
});

describe("the Catch-up line (AI-1229)", () => {
  const TEMPLATE = "template/AGENTS.md.template";
  const body = (catchUp, files = [TEMPLATE]) =>
    improvePullRequest({
      controlPlaneUrl: "https://ai.andybernhagen.com",
      projectId: "ai",
      runId: "run1",
      model: "opus",
      fix: fix(1, files, catchUp === undefined ? {} : { catchUp }),
      files,
      kept: [],
    }).body;
  const { catchUpIds } = sourceContext();
  const passes = (b, files = [TEMPLATE]) => [
    ...templateProblems(b, files),
    ...catchUpProblems(b, catchUpIds),
  ];

  it("GivenTheCheckScript_WhenCompared_ThenBothNameTheSameTemplate", () => {
    expect(AGENT_RULES_TEMPLATE).toBe(CHECKED_TEMPLATE);
  });

  it("GivenAFixThatDoesntTouchTheTemplate_WhenWritten_ThenTheLineStaysNone", () => {
    expect(body("vitest-isolate-false", ["a.ts"])).toMatch(/^Catch-up: none$/m);
    expect(improveCatchUp(fix(1, ["a.ts"]), ["a.ts"])).toBe("none");
  });

  it("GivenATemplateFixWithAnExistingId_WhenWritten_ThenTheCheckPasses", () => {
    const b = body(catchUpIds[0]);
    expect(b).toContain(`Catch-up: ${catchUpIds[0]}`);
    expect(passes(b)).toEqual([]);
  });

  it("GivenATemplateFixWithAReason_WhenWritten_ThenTheCheckPasses", () => {
    const b = body("none: wording only");
    expect(b).toMatch(/^Catch-up: none: wording only$/m);
    expect(passes(b)).toEqual([]);
  });

  it.each([undefined, "none", "none:", "maybe later?", "none: ::"])(
    "GivenATemplateFixWithNoUsableAnswer %s_WhenWritten_ThenTheFallbackReasonPasses",
    (answer) => {
      const b = body(answer);
      expect(b).toContain(`Catch-up: ${CATCH_UP_FALLBACK}`);
      expect(passes(b)).toEqual([]);
    },
  );

  it("GivenAHostileAnswer_WhenWritten_ThenItStaysOneLineWithNoMarkupOrLabels", () => {
    const b = body(
      "none: ok <!-- hidden --> @someone `x`\nWhat changed: hijacked [link](https://e.vil)",
    );
    const line = b.split("\n").find((l) => l.startsWith("Catch-up:"));
    expect(line).toMatch(/^Catch-up: none: [A-Za-z0-9 .,;'()-]+$/);
    expect(b).not.toContain("<!--");
    expect(b).not.toContain("@someone");
    expect(parseReleaseNote(b).note?.whatChanged).toMatch(/^This project gets one fix/);
    expect(passes(b)).toEqual([]);
  });
});
