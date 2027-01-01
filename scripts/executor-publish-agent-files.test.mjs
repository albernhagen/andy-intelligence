import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_FILE_LIMITS as CONTRACT_LIMITS } from "../packages/contracts/src/entities/agent-files.ts";
import { parseReleaseNote, prSectionProblems } from "../packages/domain/src/release-note.ts";
import { DEFAULT_PROFILE } from "./executor-profile.mjs";
import {
  AGENT_FILE_LIMITS,
  agentFilesNotice,
  isAgentFile,
  splitAgentFiles,
  statedReasons,
} from "./executor-publish-agent-files.mjs";
import {
  gitRunner,
  publish,
  publishFix,
  publishImprove,
  publishSync,
} from "./executor-publish.mjs";

/**
 * AI-1575 (ADR-0792): edits to CLAUDE.md and AGENTS.md files, published only with a stated rule or
 * command, against a real git repository. Only `push` and the HTTP calls are intercepted.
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
const exec = (cwd, args) =>
  execFileSync("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: "pipe" });
const sh = (cwd, ...args) => exec(cwd, args).toString().trim();
const commit = (root, message) => {
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", message);
  return sh(root, "rev-parse", "HEAD");
};
const write = (root, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    if (text === null) rmSync(join(root, path));
    else writeFileSync(join(root, path), text);
  }
};
const temp = (name) => mkdtempSync(join(tmpdir(), `agent-files-${name}-`));

const RULES = "Packages: domain, store.\nCheck every caller.\n";
const DESCRIBED = "Packages: domain, store and forecasts.\nCheck every caller.\n";

/** A repo on `main` with a nested rules file, linked as CLAUDE.md. */
function newRepo() {
  const root = temp("repo");
  sh(root, "init", "-q", "-b", "main");
  write(root, { "src/a.ts": "a\n", "apps/api/AGENTS.md": RULES, "AGENTS.md": "Root rule.\n" });
  symlinkSync("AGENTS.md", join(root, "apps/api/CLAUDE.md"));
  const base = commit(root, "base");
  sh(root, "update-ref", "refs/remotes/origin/main", base);
  return { root, base };
}

/** The agent's edit of the checkout as the collect step hands it over; the checkout is reset. */
function handOver(root, files, from = "HEAD") {
  write(root, files);
  sh(root, "add", "-A");
  const dir = temp("change");
  const collect = (name, ...args) =>
    writeFileSync(join(dir, name), exec(root, ["diff", "--cached", ...args, from]));
  collect("change.patch", "--binary", "--diff-filter=d");
  collect("change.deleted", "--name-only", "-z", "--diff-filter=D");
  sh(root, "reset", "-q", "--hard", "HEAD");
  return { PATCH: join(dir, "change.patch"), DELETED: join(dir, "change.deleted") };
}

const OWNERS = "**/AGENTS.md @andy\n**/CLAUDE.md @andy\n";
const plan = {
  files: ["src/a.ts"],
  steps: ["s"],
  tests: [],
  riskiestStep: "none",
  rejectedAlternatives: [],
};
const buildOutput = {
  summary: "s",
  plan,
  deviations: [],
  failingTestFiles: [],
  verification: [{ command: "pnpm test", passed: true, output: "ok" }],
};

/** One publish job over `root`; `posts` are the comments and pull requests it sends. */
function harness(job, root, env, output) {
  const real = gitRunner(root);
  const pushed = [];
  const git = (args, extra = {}) => {
    if (args[0] !== "push") return real(args, { ...GIT_ENV, ...extra });
    pushed.push(args.at(-1).split(":"));
    return "";
  };
  const posts = [];
  let number = 40;
  const reply = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
  const fetch = async (url, init = {}) => {
    if (url.startsWith("https://actions.example")) return reply({ value: "oidc" });
    if (url.endsWith("/github/token")) return reply({ token: "ghs_secret" });
    if (url.includes("/pulls?")) return reply([{ number: 12, head: { sha: env.HEAD_SHA } }]);
    posts.push({ url, ...JSON.parse(init.body) });
    number += 1;
    return reply({ number, html_url: `https://github.com/o/p/pull/${number}` });
  };
  const owners = join(temp("owners"), "CODEOWNERS");
  writeFileSync(owners, OWNERS);
  const outputs = {};
  const run = () =>
    job({
      env: {
        PROFILE: DEFAULT_PROFILE,
        CODEOWNERS: owners,
        RUN_ID: "run1",
        BRANCH: "agent/AI-3/run1",
        REPO: "o/p",
        BASE: "main",
        DEFAULT_BRANCH: "main",
        PROJECT_ID: "web",
        TICKET_KEY: "AI-3",
        TICKET_TITLE: "A ticket",
        MODEL: "opus",
        REPORT: JSON.stringify({ status: "succeeded", output }),
        CONTROL_PLANE_URL: "https://ai.andybernhagen.com",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token?x=1",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req",
        RUNNER_TEMP: temp("runner"),
        ...env,
      },
      git,
      fetch,
      emit: () => {},
      output: (k, v) => (outputs[k] = v),
    });
  const notes = () => JSON.parse(outputs.agent_file_notes);
  return { run, pushed, posts, outputs, notes };
}

const changedFiles = (root, from, to) =>
  sh(root, "diff", "--name-only", from, to).split("\n").filter(Boolean);
const rule = (file, over = {}) => ({
  file,
  changed: "rule",
  reason: "every route needs a sign-in",
  ...over,
});

describe("agent rules files", () => {
  it("GivenTheContract_WhenCompared_ThenTheCapsMatch", () => {
    expect(CONTRACT_LIMITS).toMatchObject(AGENT_FILE_LIMITS);
  });

  it.each([
    ["AGENTS.md", true],
    ["apps/api/CLAUDE.md", true],
    ["apps/api/claude.md", true],
    ["template/AGENTS.md.template", false],
    ["docs/MY-AGENTS.md", false],
  ])("GivenThePath %s_WhenAsked_ThenItIsARulesFile: %s", (path, expected) => {
    expect(isAgentFile(path)).toBe(expected);
  });

  it("GivenMalformedReasons_WhenRead_ThenOnlyAFullyStatedOneCounts", () => {
    const agentFileEdits = [
      rule("AGENTS.md"),
      rule("a/AGENTS.md", { reason: "  " }),
      rule("b/AGENTS.md", { changed: "description" }),
      { file: 3 },
      null,
    ];
    expect([...statedReasons({ agentFileEdits }).keys()]).toEqual(["AGENTS.md"]);
    expect(statedReasons({ agentFileEdits: "all" }).size).toBe(0);
    expect(statedReasons(null).size).toBe(0);
  });

  it("GivenAReasonWithMarkup_WhenTheNoticeIsWritten_ThenItStaysOnePlainLine", () => {
    const reason = "see <!-- hidden -->\n## Risks\n@andy `x`";
    const [, entry] = agentFilesNotice({ stated: [rule("AGENTS.md", { reason })] });
    expect(entry).toContain("&lt;!-- hidden -->");
    expect(entry).not.toMatch(/\n|@andy|`x`/);
  });
});

describe("a build's edits to agent rules files", () => {
  const change = { "src/a.ts": "b\n", "apps/api/AGENTS.md": DESCRIBED };

  it("GivenNoStatedReason_WhenPublished_ThenTheEditIsLeftOutNotedAndNamedOnThePr", async () => {
    const { root, base } = newRepo();
    const h = harness(publish, root, handOver(root, change), buildOutput);
    await h.run();

    expect(changedFiles(root, base, "HEAD")).toEqual(["src/a.ts"]);
    const [note] = h.notes();
    expect(note.file).toBe("apps/api/AGENTS.md");
    expect(note.edit).toContain("forecasts");
    expect(note.edit).not.toContain("Check every caller");
    const { body } = h.posts[0];
    expect(body).toContain("**Left out: edits to rules files for agents.**");
    expect(body).toContain("> - `apps/api/AGENTS.md`");
    expect(body).not.toContain("Only Andy merges");
    expect(parseReleaseNote(body)).not.toBeNull();
    expect(prSectionProblems(body)).toEqual([]);
  });

  it("GivenAStatedRule_WhenPublished_ThenTheEditStaysWithItsReasonAndOnlyAndyMerges", async () => {
    const { root, base } = newRepo();
    const output = { ...buildOutput, agentFileEdits: [rule("apps/api/AGENTS.md")] };
    const h = harness(publish, root, handOver(root, change), output);
    await h.run();

    expect(changedFiles(root, base, "HEAD")).toEqual(["apps/api/AGENTS.md", "src/a.ts"]);
    expect(h.notes()).toEqual([]);
    const { body } = h.posts[0];
    expect(body).toContain("> - `apps/api/AGENTS.md` (rule): every route needs a sign-in");
    expect(body).toContain("Only Andy merges this PR");
    expect(body).not.toContain("Left out");
  });

  it("GivenTheReasonNamesTheLinkedClaudeFile_WhenPublished_ThenTheRuleIsNotLost", async () => {
    const { root, base } = newRepo();
    const output = { ...buildOutput, agentFileEdits: [rule("./apps/api/CLAUDE.md")] };
    const h = harness(publish, root, handOver(root, change), output);
    await h.run();

    expect(changedFiles(root, base, "HEAD")).toEqual(["apps/api/AGENTS.md", "src/a.ts"]);
    expect(h.posts[0].body).toContain("> - `apps/api/AGENTS.md` (rule): every route needs");
  });

  it("GivenAReasonForOneOfTwoFilesInAFolder_WhenBothAreEdited_ThenOnlyThatOneStays", () => {
    const entries = ["AGENTS.md", "CLAUDE.md"].map((path) => ({ path, status: "M" }));
    const split = splitAgentFiles(entries, { agentFileEdits: [rule("AGENTS.md")] });
    expect(split.stated.map((s) => s.file)).toEqual(["AGENTS.md"]);
    expect(split.dropped.map((e) => e.path)).toEqual(["CLAUDE.md"]);
  });

  it("GivenAReasonForOneFile_WhenTwoAreEdited_ThenOnlyTheOtherIsLeftOut", async () => {
    const { root, base } = newRepo();
    const output = { ...buildOutput, agentFileEdits: [rule("AGENTS.md", { changed: "command" })] };
    const files = { ...change, "AGENTS.md": "Root rule.\nRun `make check`.\n" };
    const h = harness(publish, root, handOver(root, files), output);
    await h.run();

    expect(changedFiles(root, base, "HEAD")).toEqual(["AGENTS.md", "src/a.ts"]);
    expect(h.notes().map((n) => n.file)).toEqual(["apps/api/AGENTS.md"]);
  });

  it("GivenAnAddedAndADeletedRulesFile_WhenLeftOut_ThenBothAreAsBefore", async () => {
    const { root, base } = newRepo();
    const files = { "src/a.ts": "b\n", "lib/CLAUDE.md": "New lib.\n", "AGENTS.md": null };
    const h = harness(publish, root, handOver(root, files), buildOutput);
    await h.run();

    expect(changedFiles(root, base, "HEAD")).toEqual(["src/a.ts"]);
    expect(h.notes()).toEqual([
      { file: "AGENTS.md", edit: "- Root rule." },
      { file: "lib/CLAUDE.md", edit: "+ New lib." },
    ]);
  });

  it("GivenABugsFailingTest_WhenTheEditIsLeftOut_ThenNeitherCommitHasIt", async () => {
    const { root, base } = newRepo();
    const output = { ...buildOutput, failingTestFiles: ["src/a.test.ts"] };
    const h = harness(publish, root, handOver(root, { ...change, "src/a.test.ts": "t\n" }), output);
    await h.run();

    expect(sh(root, "rev-list", "--count", `${base}..HEAD`)).toBe("2");
    expect(changedFiles(root, base, "HEAD")).toEqual(["src/a.test.ts", "src/a.ts"]);
  });

  it("GivenOnlyUnstatedEdits_WhenPublished_ThenItIsRefusedAndSaysWhatToName", async () => {
    const { root } = newRepo();
    const h = harness(publish, root, handOver(root, { "AGENTS.md": "x\n" }), buildOutput);
    await expect(h.run()).rejects.toThrow(/names no changed rule or command/);
    expect(h.pushed).toEqual([]);
  });
});

describe("a fix's edits to agent rules files", () => {
  /** A PR that changed `src/a.ts` and, with `prRules`, the nested rules file. */
  function pr(prRules = null) {
    const { root, base } = newRepo();
    write(root, { "src/a.ts": "pr\n", ...(prRules ? { "apps/api/AGENTS.md": prRules } : {}) });
    return { root, base, head: commit(root, "pr") };
  }
  const fix = (p, files, output = {}) =>
    harness(publishFix, p.root, { HEAD_SHA: p.head, ...handOver(p.root, files) }, output);

  it("GivenNoStatedReason_WhenPublished_ThenTheRestIsPushedAndThePrCommentSaysSo", async () => {
    const p = pr();
    const h = fix(p, { "src/a.ts": "fixed\n", "apps/api/AGENTS.md": DESCRIBED });
    const { headSha } = await h.run();

    expect(changedFiles(p.root, p.head, headSha)).toEqual(["src/a.ts"]);
    expect(h.notes().map((n) => n.file)).toEqual(["apps/api/AGENTS.md"]);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].url).toContain("/issues/12/comments");
    expect(h.posts[0].body).toContain("Left out");
  });

  it("GivenAStatedRuleInAFileThePrChanges_WhenPublished_ThenItIsPushedWithItsReason", async () => {
    const p = pr(DESCRIBED);
    const agentFileEdits = [rule("apps/api/AGENTS.md")];
    const h = fix(p, { "apps/api/AGENTS.md": `${RULES}Sign in.\n` }, { agentFileEdits });
    const { headSha } = await h.run();

    expect(changedFiles(p.root, p.head, headSha)).toEqual(["apps/api/AGENTS.md"]);
    expect(h.notes()).toEqual([]);
    expect(h.posts[0].body).toContain("(rule): every route needs a sign-in");
  });

  it("GivenAFixThatTakesThePrsEditBackOut_WhenPublished_ThenItNeedsNoReason", async () => {
    const p = pr(DESCRIBED);
    const h = fix(p, { "apps/api/AGENTS.md": RULES });
    const { headSha } = await h.run();

    expect(changedFiles(p.root, p.base, headSha)).toEqual(["src/a.ts"]);
    expect(h.notes()).toEqual([]);
    expect(h.posts).toEqual([]);
  });

  it("GivenOnlyAnUnstatedEdit_WhenPublished_ThenItIsRefused", async () => {
    const h = fix(pr(), { "AGENTS.md": "x\n" });
    await expect(h.run()).rejects.toThrow(/names no changed rule or command/);
    expect(h.pushed).toEqual([]);
  });
});

describe("an update from main's edits to agent rules files", () => {
  /** A PR and main that both changed `src/a.ts` and, with `rules`, the nested rules file. */
  function conflict({ rules = false } = {}) {
    const { root, base } = newRepo();
    const side = (name) => ({
      "src/a.ts": `${name}\n`,
      ...(rules ? { "apps/api/AGENTS.md": `Packages: ${name}.\nCheck every caller.\n` } : {}),
    });
    write(root, side("main"));
    const main = commit(root, "main");
    sh(root, "update-ref", "refs/remotes/origin/main", main);
    sh(root, "checkout", "-q", "-b", "pr", base);
    write(root, side("pr"));
    const head = commit(root, "pr");
    return { root, head, main };
  }
  /** The agent's edits over the executor's merge, and the run's publish. */
  function sync({ root, head, main }, files) {
    try {
      sh(root, "merge", "--no-ff", "--no-commit", main);
    } catch {
      // conflicts
    }
    sh(root, "add", "-A");
    const tree = sh(root, "write-tree");
    const change = handOver(root, files, tree);
    const env = { HEAD_SHA: head, MAIN_SHA: main, MERGE_TREE: tree, ...change };
    return harness(publishSync, root, env, {});
  }

  it("GivenAnEditToACleanlyMergedFile_WhenPublished_ThenItIsLeftOutAndThePrCommentSaysSo", async () => {
    const c = conflict();
    const h = sync(c, { "src/a.ts": "both\n", "apps/api/AGENTS.md": DESCRIBED });
    const { headSha } = await h.run();

    expect(sh(c.root, "show", `${headSha}:src/a.ts`)).toBe("both");
    expect(sh(c.root, "show", `${headSha}:apps/api/AGENTS.md`)).toBe(RULES.trim());
    expect(h.notes().map((n) => n.file)).toEqual(["apps/api/AGENTS.md"]);
    expect(h.posts[0].body).toContain("Left out");
  });

  it("GivenARulesFileInConflict_WhenTheAgentResolvesIt_ThenItStillStopsForAndy", async () => {
    const files = { "src/a.ts": "both\n", "apps/api/AGENTS.md": DESCRIBED };
    const h = sync(conflict({ rules: true }), files);
    await expect(h.run()).rejects.toThrow(/apps\/api\/AGENTS\.md: protected/);
    expect(h.pushed).toEqual([]);
  });
});

describe("the weekly catch-up of agent rules files", () => {
  const files = { "apps/api/AGENTS.md": "Check every caller.\n", "docs/features/f.md": "f\n" };
  const agentFiles = {
    notes: ["n1"],
    paths: Object.keys(files),
    summary: "Moved the package list.",
  };
  const fixes = [{ title: "Fix", scope: "project", paths: ["src/a.ts"] }];
  const improve = (change, output) => {
    const { root, base } = newRepo();
    return { root, base, h: harness(publishImprove, root, handOver(root, change), output) };
  };

  it("GivenACatchUpAndAFix_WhenPublished_ThenTheCatchUpGetsOnePrOfItsOwn", async () => {
    const { root, base, h } = improve({ ...files, "src/a.ts": "b\n" }, { fixes, agentFiles });
    await h.run();

    expect(h.pushed.map((p) => p[1])).toEqual([
      "refs/heads/improve/run1/1",
      "refs/heads/improve/run1/agent-files",
    ]);
    expect(changedFiles(root, base, h.pushed[1][0])).toEqual(Object.keys(files));
    expect(h.outputs.pull_requests).toBe(JSON.stringify([{ fix: 1, number: 41 }]));
    expect(h.outputs.agent_files_pull_request).toBe("42");
    const { title, body } = h.posts[1];
    expect(title).toBe("Bring CLAUDE.md and AGENTS.md up to date");
    expect(body).toContain("only Andy merges it");
    expect(body).toContain("Moved the package list.");
    expect(body).toMatch(/^Catch-up: none$/m);
    expect(parseReleaseNote(body)).not.toBeNull();
    expect(prSectionProblems(body)).toEqual([]);
  });

  it("GivenACatchUpThatChangesCode_WhenPublished_ThenEverythingIsRefused", async () => {
    const paths = [...agentFiles.paths, "src/a.ts"];
    const output = { fixes: [], agentFiles: { ...agentFiles, paths } };
    const { h } = improve({ ...files, "src/a.ts": "b\n" }, output);
    await expect(h.run()).rejects.toThrow(/src\/a\.ts: .* only Markdown files/);
    expect(h.pushed).toEqual([]);
  });
});

describe("the executor workflow", () => {
  it("GivenTheReportStep_WhenRead_ThenTheNotesAndTheCatchUpPrGoWithTheReport", () => {
    const file = new URL("../.github/workflows/claude-executor.yml", import.meta.url);
    const workflow = readFileSync(file, "utf8");
    for (const step of ["push", "sync", "fix"]) {
      expect(workflow).toContain(`steps.${step}.outputs.agent_file_notes`);
    }
    expect(workflow).toContain("AGENT_FILE_NOTES: ${{ needs.publish.outputs.agent_file_notes }}");
    expect(workflow).toContain(
      "AGENT_FILES_PULL_REQUEST: ${{ needs.publish.outputs.agent_files_pull_request }}",
    );
    const jq = /jq -c '(\. \+ \{agentFileNotes:.*?)' "\$body"/.exec(workflow)?.[1];
    const script = `jq -cn '{} | ${jq}'`;
    const report = (env) =>
      JSON.parse(execFileSync("bash", ["-c", script], { env: { ...process.env, ...env } }));
    expect(report({ AGENT_FILE_NOTES: "", AGENT_FILES_PULL_REQUEST: "" })).toEqual({
      agentFileNotes: [],
    });
    const note = { file: "AGENTS.md", edit: "+ x" };
    expect(
      report({ AGENT_FILE_NOTES: JSON.stringify([note]), AGENT_FILES_PULL_REQUEST: "42" }),
    ).toEqual({ agentFileNotes: [note], agentFilesPullRequest: 42 });
  });
});
