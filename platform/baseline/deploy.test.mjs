import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanGitEnv } from "../../scripts/git-env.mjs";
import {
  CHOICES,
  CHOICES_FILE,
  choiceProblems,
  deployCommand,
  deployIo,
  ensureChoices,
  looksSecret,
  preflight,
  readChoices,
  repoRoot,
  runSteps,
  saveChoices,
  stepFolder,
  TOOLS,
} from "./deploy.mjs";

const ROOT = "/repo";
const SAVED = { projectId: "widgets-prod", region: "europe-west1" };

/**
 * A fake `io`: `tools` maps a command line ("gh auth status") to its result; `files` is the disk;
 * `answers` are what Andy types, in order.
 */
function fakeIo({ tools = {}, files = {}, answers = [], interactive = true } = {}) {
  const out = [];
  const calls = [];
  const ignored = [];
  const io = {
    interactive,
    exec: (cmd, args, opts = {}) => {
      calls.push({ line: [cmd, ...args].join(" "), ...opts });
      const r = tools[[cmd, ...args].join(" ")];
      return { status: 0, stdout: "", stderr: "", ...(typeof r === "function" ? r(opts) : r) };
    },
    ask: async (q) => {
      out.push(q);
      if (answers.length === 0) throw new Error(`unexpected question: ${q}`);
      return answers.shift();
    },
    log: (s) => out.push(s),
    error: (s) => out.push(`ERROR ${s}`),
    readFile: (f) => files[f] ?? null,
    writeFile: (f, text) => {
      files[f] = text;
    },
    ensureIgnored: (root, f) => ignored.push(`${root}:${f}`),
  };
  return { io, out, calls, files, ignored, text: () => out.join("\n") };
}

const signedIn = {
  "git rev-parse --show-toplevel": { stdout: `${ROOT}\n` },
  "gcloud auth list --filter=status:ACTIVE --format=value(account)": { stdout: "a@b.c\n" },
};
const choicesFile = { [`${ROOT}/${CHOICES_FILE}`]: JSON.stringify(SAVED) };

/** A step whose check passes after `doneAfter` calls; records its actions. */
function fakeStep(id, { doneAfter = 1, person, log = [], folder } = {}) {
  let checks = 0;
  return {
    id,
    title: `step ${id}`,
    folder,
    check: (ctx) => {
      log.push(`check ${id} ${ctx.cwd}`);
      return ++checks > doneAfter || `${id} not there`;
    },
    ...(person ? { person } : { action: (ctx) => log.push(`action ${id} ${ctx.cwd}`) }),
  };
}

describe("runSteps", () => {
  it("GivenStepsThatNeedNoPerson_WhenRun_ThenEachRunsAndIsCheckedInOrder", async () => {
    const log = [];
    const steps = [fakeStep("a", { log }), fakeStep("b", { log, folder: "infra" })];
    const { io } = fakeIo();
    expect(await runSteps(steps, { root: ROOT, choices: SAVED }, io)).toBe(0);
    expect(log).toEqual([
      "check a /repo",
      "action a /repo",
      "check a /repo",
      "check b /repo/infra",
      "action b /repo/infra",
      "check b /repo/infra",
    ]);
  });

  it("GivenACheckThatStillFails_WhenRun_ThenStopsNamingTheStepAndCheckAndExits1", async () => {
    const log = [];
    const steps = [fakeStep("a", { log, doneAfter: 5 }), fakeStep("b", { log })];
    const f = fakeIo();
    expect(await runSteps(steps, { root: ROOT, choices: SAVED }, f.io)).toBe(1);
    expect(f.text()).toContain("ERROR Stopped at [1/2] a: step a: its check failed");
    expect(f.text()).toContain("a not there");
    expect(log.some((l) => l.includes(" b "))).toBe(false);
  });

  it("GivenStepsAlreadyDone_WhenRunAgain_ThenSkipsThemAndResumesAtTheFirstNotDone", async () => {
    const log = [];
    const steps = [
      fakeStep("a", { log, doneAfter: 0 }),
      fakeStep("b", { log, doneAfter: 0 }),
      fakeStep("c", { log }),
    ];
    const f = fakeIo();
    expect(await runSteps(steps, { root: ROOT, choices: SAVED }, f.io)).toBe(0);
    expect(log.filter((l) => l.startsWith("action"))).toEqual(["action c /repo"]);
    expect(f.text()).toContain("[1/3] a: step a: already done");
  });

  it("GivenAPersonStep_WhenRun_ThenShowsActionAndLinkAndWaitsUntilItsCheckPasses", async () => {
    const person = { action: "Link a billing account", link: "https://example.test/billing" };
    const steps = [fakeStep("bill", { person, doneAfter: 2 })];
    const f = fakeIo({ answers: ["", ""] });
    expect(await runSteps(steps, { root: ROOT, choices: SAVED }, f.io)).toBe(0);
    expect(f.text()).toContain("Your turn: Link a billing account\n  https://example.test/billing");
    expect(f.text()).toContain("Still not done: bill not there");
    expect(f.text()).toContain("[1/1] bill: step bill: done");
  });

  it("GivenAPersonStepAndQ_WhenAsked_ThenStopsWithExit1", async () => {
    const person = { action: "Do it", link: "https://example.test" };
    const f = fakeIo({ answers: ["q"] });
    expect(await runSteps([fakeStep("p", { person })], { root: ROOT, choices: SAVED }, f.io)).toBe(
      1,
    );
    expect(f.text()).toContain("Stopped at [1/1] p");
  });

  it("GivenAPersonStepAndNoTerminal_WhenRun_ThenShowsTheActionAndStops", async () => {
    const person = { action: "Do it", link: "https://example.test" };
    const f = fakeIo({ interactive: false });
    expect(await runSteps([fakeStep("p", { person })], { root: ROOT, choices: SAVED }, f.io)).toBe(
      1,
    );
    expect(f.text()).toContain("Your turn: Do it");
    expect(f.text()).toContain("run deploy again");
  });

  it("GivenAnActionThatReturnsAMessage_WhenRun_ThenStopsWithItAndSkipsTheRest", async () => {
    const log = [];
    const stopper = {
      id: "s",
      title: "guard",
      check: () => false,
      action: (ctx) => {
        log.push(ctx.io === f.io ? "io" : "no io");
        return "the plan would destroy x";
      },
    };
    const f = fakeIo();
    const code = await runSteps(
      [stopper, fakeStep("b", { log })],
      { root: ROOT, choices: SAVED },
      f.io,
    );
    expect(code).toBe(1);
    expect(f.text()).toContain("ERROR Stopped at [1/2] s: guard: the plan would destroy x");
    expect(log).toEqual(["io"]);
  });

  it("GivenAPersonStep_WhenShown_ThenSaysWhatIsMissingBeforeAsking", async () => {
    const person = { action: "Fill in inputs", link: "https://example.test" };
    const f = fakeIo({ answers: ["q"] });
    await runSteps([fakeStep("p", { person })], { root: ROOT, choices: SAVED }, f.io);
    expect(f.text()).toContain("Not done yet: p not there\nPress Enter");
  });

  it("GivenAStepRun_WhenItRunsACommand_ThenItRunsInTheStepsFolder", async () => {
    const step = {
      id: "x",
      title: "x",
      folder: "infra",
      check: (ctx) => ctx.run("terraform", ["validate"]).status === 0,
      action: () => {},
    };
    const f = fakeIo();
    await runSteps([step], { root: ROOT, choices: SAVED }, f.io);
    expect(f.calls).toEqual([{ line: "terraform validate", cwd: "/repo/infra" }]);
  });
});

describe("stepFolder", () => {
  it("GivenAFolderOutsideTheRepo_WhenResolved_ThenThrows", () => {
    expect(() => stepFolder(ROOT, { id: "x", folder: "../elsewhere" })).toThrow(/outside the repo/);
    expect(stepFolder(ROOT, { id: "x", action: () => {} })).toBe(ROOT);
    expect(stepFolder(ROOT, { id: "x", folder: "..cache", action: () => {} })).toBe(
      "/repo/..cache",
    );
  });

  it("GivenAStepWithNoActionOrPerson_WhenResolved_ThenThrows", () => {
    expect(() => stepFolder(ROOT, { id: "x" })).toThrow(/needs an action or a person/);
  });
});

describe("preflight", () => {
  it("GivenEveryToolReady_WhenChecked_ThenNoProblems", () => {
    expect(preflight(fakeIo({ tools: signedIn }).io)).toEqual([]);
  });

  it("GivenMissingAndSignedOutTools_WhenChecked_ThenNamesEachOne", () => {
    const tools = {
      "gcloud auth list --filter=status:ACTIVE --format=value(account)": { stdout: "" },
      "terraform version": { status: null },
      "gh auth status": { status: 1 },
    };
    expect(preflight(fakeIo({ tools }).io)).toEqual([
      "gcloud: signed out (run `gcloud auth login && gcloud auth application-default login`)",
      "terraform: not installed",
      "gh: signed out (run `gh auth login`)",
    ]);
  });

  it("GivenTheTokenPrintingCheck_WhenRun_ThenItsOutputIsNotCaptured", () => {
    const f = fakeIo({ tools: signedIn });
    preflight(f.io);
    const adc = f.calls.find((c) => c.line.includes("print-access-token"));
    expect(adc.quiet).toBe(true);
    expect(TOOLS.map((t) => t.name)).toEqual(["gcloud", "terraform", "gh"]);
  });
});

describe("choices", () => {
  it("GivenNoFile_WhenAsked_ThenSavesTheAnswersAndTheFallbackAndKeepsTheFileIgnored", async () => {
    const f = fakeIo({ answers: ["widgets-prod", ""] });
    expect(await ensureChoices(f.io, ROOT)).toEqual({
      projectId: "widgets-prod",
      region: "us-central1",
    });
    expect(JSON.parse(f.files[`${ROOT}/${CHOICES_FILE}`])).toEqual({
      projectId: "widgets-prod",
      region: "us-central1",
    });
    expect(f.ignored).toEqual([`${ROOT}:${CHOICES_FILE}`]);
  });

  it("GivenSavedChoices_WhenRunAgain_ThenReusesThemWithoutAsking", async () => {
    const f = fakeIo({ files: { ...choicesFile } });
    expect(await ensureChoices(f.io, ROOT)).toEqual(SAVED);
  });

  it("GivenABadOrSecretAnswer_WhenAsked_ThenAsksAgainAndNeverSavesIt", async () => {
    const token = "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz";
    const f = fakeIo({ answers: [token, "Bad_ID", "widgets-prod", "europe-west1"] });
    await ensureChoices(f.io, ROOT);
    expect(f.files[`${ROOT}/${CHOICES_FILE}`]).not.toContain("sk-ant");
    expect(f.text()).toContain("projectId: looks like a secret; never saved");
  });

  it("GivenNoTerminalAndMissingChoices_WhenRun_ThenThrowsNamingThem", async () => {
    const f = fakeIo({ interactive: false });
    await expect(ensureChoices(f.io, ROOT)).rejects.toThrow(/Google Cloud project ID/);
  });

  it("GivenASecretOrUnknownKey_WhenSaved_ThenRefusesAndWritesNothing", () => {
    const f = fakeIo();
    expect(() => saveChoices(f.io, ROOT, { ...SAVED, token: "x" })).toThrow(/not a deploy choice/);
    expect(() => saveChoices(f.io, ROOT, { projectId: "ghp_abcdefghijklmnopqrstuvwxyz" })).toThrow(
      /secret/,
    );
    expect(f.files).toEqual({});
  });

  it("GivenAFileWithASecret_WhenRead_ThenThrows", () => {
    const files = {
      [`${ROOT}/${CHOICES_FILE}`]: JSON.stringify({ apiKey: "AIza" + "x".repeat(30) }),
    };
    expect(() => readChoices(fakeIo({ files }).io, ROOT)).toThrow(/not a deploy choice/);
    const bad = { [`${ROOT}/${CHOICES_FILE}`]: "{" };
    expect(() => readChoices(fakeIo({ files: bad }).io, ROOT)).toThrow(/isn't JSON/);
  });

  it("GivenSecretShapes_WhenChecked_ThenLooksSecret", () => {
    for (const s of ["ghp_" + "a".repeat(30), "github_pat_x", "ya29.abc", "-----BEGIN KEY"])
      expect(looksSecret(s)).toBe(true);
    expect(looksSecret("widgets-prod")).toBe(false);
    expect(choiceProblems(SAVED, CHOICES)).toEqual([]);
  });
});

describe("deployCommand", () => {
  it("GivenNoGitRepository_WhenRun_ThenExits1SayingItMustRunInTheRepo", async () => {
    const f = fakeIo({ tools: { "git rev-parse --show-toplevel": { status: 128 } } });
    expect(await deployCommand(f.io, { cwd: "/tmp" })).toBe(1);
    expect(f.text()).toContain("must run inside the managed repo");
  });

  it("GivenASignedOutTool_WhenRun_ThenExits1BeforeAnyStep", async () => {
    const log = [];
    const tools = { ...signedIn, "gh auth status": { status: 1 } };
    const f = fakeIo({ tools, files: { ...choicesFile } });
    expect(await deployCommand(f.io, { steps: [fakeStep("a", { log })] })).toBe(1);
    expect(f.text()).toContain("gh: signed out");
    expect(log).toEqual([]);
  });

  it("GivenASubfolder_WhenRun_ThenStepsRunFromTheGitRoot", async () => {
    const log = [];
    const f = fakeIo({ tools: signedIn, files: { ...choicesFile } });
    const code = await deployCommand(f.io, {
      cwd: "/repo/apps/web",
      steps: [fakeStep("a", { log })],
    });
    expect(code).toBe(0);
    expect(f.calls[0]).toEqual({ line: "git rev-parse --show-toplevel", cwd: "/repo/apps/web" });
    expect(log).toContain("action a /repo");
    expect(f.text()).toContain("Every deploy step is done.");
  });

  it("GivenNoStepsYet_WhenRun_ThenChecksToolsAndChoicesAndExits0", async () => {
    const f = fakeIo({ tools: signedIn, files: { ...choicesFile } });
    expect(await deployCommand(f.io, { steps: [] })).toBe(0);
    expect(f.text()).toContain("No deploy steps yet");
  });

  it("GivenAStepFileWithAnUnknownKind_WhenRun_ThenExits1NamingItBeforeAnyToolOrStep", async () => {
    const steps = JSON.stringify({ steps: [{ kind: "shell", id: "x", title: "X" }] });
    const f = fakeIo({
      tools: signedIn,
      files: { ...choicesFile, [`${ROOT}/.andy/deploy-steps.json`]: steps },
    });
    expect(await deployCommand(f.io)).toBe(1);
    expect(f.text()).toContain('unknown kind "shell"');
    expect(f.calls.map((c) => c.line)).toEqual(["git rev-parse --show-toplevel"]);
  });
});

describe("deployIo", () => {
  // deployIo runs git with the process env. Under a git hook (lefthook pre-push) GIT_DIR and
  // friends point at this checkout, so the temp repos below would read it instead.
  const saved = {};
  beforeEach(() => {
    for (const key of Object.keys(process.env).filter((k) => k.startsWith("GIT_"))) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    Object.assign(process.env, saved);
    for (const key of Object.keys(saved)) delete saved[key];
  });
  const git = (cwd, ...args) => spawnSync("git", args, { cwd, env: cleanGitEnv() });

  it("GivenARepoWithoutTheIgnoreLine_WhenChoicesSaved_ThenGitIgnoresTheFileAndItIsPrivate", () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "deploy-io-")));
    git(dir, "init", "-q");
    mkdirSync(path.join(dir, "infra"));
    const io = deployIo({ ask: async () => "" });
    expect(repoRoot(io, path.join(dir, "infra"))).toBe(dir);
    saveChoices(io, dir, SAVED);
    expect(git(dir, "check-ignore", "-q", CHOICES_FILE).status).toBe(0);
    expect(JSON.parse(io.readFile(path.join(dir, CHOICES_FILE)))).toEqual(SAVED);
    expect(statSync(path.join(dir, CHOICES_FILE)).mode & 0o777).toBe(0o600);
    saveChoices(io, dir, SAVED);
    const exclude = readFileSync(path.join(dir, ".git/info/exclude"), "utf8");
    expect(exclude.split(`/${CHOICES_FILE}`).length).toBe(2);
    expect(io.exec("git", ["status", "--porcelain"], { cwd: dir }).stdout).not.toContain(".andy");
    expect(io.exec("no-such-tool-ai-1335", []).status).toBeNull();
    // A live command keeps only stderr (its stdout went to the terminal as it ran).
    const live = io.exec("git", ["no-such-command"], { cwd: dir, live: true });
    expect(live.status).not.toBe(0);
    expect(live.stdout).toBe("");
    expect(live.stderr).toContain("no-such-command");
    expect(io.readFile(path.join(dir, "missing.json"))).toBeNull();
    io.removeFile(path.join(dir, CHOICES_FILE));
    io.removeFile(path.join(dir, CHOICES_FILE));
    expect(io.readFile(path.join(dir, CHOICES_FILE))).toBeNull();
  });

  it("GivenAFolderOutsideGit_WhenRootAsked_ThenNull", () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "deploy-nogit-")));
    expect(repoRoot(deployIo({ ask: async () => "" }), dir)).toBeNull();
  });

  it("GivenInput_WhenExecuted_ThenItReachesTheCommandOnStdinOnly", () => {
    const io = deployIo({ ask: async () => "" });
    const r = io.exec(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
      input: "s3cret-value",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("s3cret-value");
  });
});
