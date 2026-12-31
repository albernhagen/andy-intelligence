import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import { loadDeclaredSteps } from "./deploy-declared.mjs";
import { TERRAFORM_STEPS } from "./deploy-terraform.mjs";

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
    isSymlink: () => false,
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
    expect(f.calls.filter((c) => !c.line.startsWith("git ")).map((c) => c.line)).toEqual([]);
  });
});

// deployIo runs git with the process env. Under a git hook (lefthook pre-push) GIT_DIR and
// friends point at this checkout, so the temp repos below would read it instead.
function withoutGitEnv() {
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
}
const git = (cwd, ...args) => spawnSync("git", args, { cwd, env: cleanGitEnv() });

describe("deployIo", () => {
  withoutGitEnv();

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

describe("the deploy's local files (AI-1462)", () => {
  withoutGitEnv();
  const TFVARS_PATH = "infra/terraform.tfvars";
  const DONE_PATH = ".andy/deploy-done.json";
  const FILES = [
    CHOICES_FILE,
    DONE_PATH,
    TFVARS_PATH,
    ".andy/state-bucket-lifecycle.json",
    "infra/deploy.tfplan",
  ];

  const tempDir = (name) => realpathSync(mkdtempSync(path.join(tmpdir(), name)));
  const put = (root, file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const repo = () => {
    const dir = tempDir("deploy-files-");
    git(dir, "init", "-q");
    return dir;
  };

  // Valid answers, so a choices file the deploy can't see doesn't make it ask forever.
  const validAnswer = async (q) => (q.includes("region") ? SAVED.region : SAVED.projectId);

  /** Real git and files; every other tool is ready, and the terminal is recorded. */
  function realIo({ answer = validAnswer } = {}) {
    const real = deployIo({ ask: async () => "" });
    const out = [];
    const io = {
      ...real,
      interactive: true,
      ask: answer,
      exec: (cmd, args, opts) =>
        cmd === "git" ? real.exec(cmd, args, opts) : { status: 0, stdout: "x", stderr: "" },
      log: (s) => out.push(s),
      error: (s) => out.push(s),
    };
    return { io, text: () => out.join("\n") };
  }

  async function deploy(root) {
    const log = [];
    const f = realIo();
    const code = await deployCommand(f.io, { cwd: root, steps: [fakeStep("a", { log })] });
    return { code, log, text: f.text() };
  }

  it("GivenPlainIgnoredFiles_WhenRun_ThenTheStepsRunAsBefore", async () => {
    const root = repo();
    put(root, ".gitignore", ".andy/\n*.tfvars\n*.tfplan\n");
    for (const file of FILES) put(root, file, "[]");
    put(root, CHOICES_FILE, JSON.stringify(SAVED));
    const r = await deploy(root);
    expect(r.code).toBe(0);
    expect(r.log).toContain(`action a ${root}`);
  });

  it.each(FILES)(
    "GivenASymlinkAt_%s_WhenRun_ThenStopsNamingItAndLeavesTheTargetAlone",
    async (file) => {
      const root = repo();
      const outside = path.join(tempDir("deploy-outside-"), "target");
      put(root, CHOICES_FILE, JSON.stringify(SAVED));
      rmSync(path.join(root, file), { force: true });
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      // Dangling: a plain exists check says "no file", and a write would create the target.
      symlinkSync(outside, path.join(root, file));
      const r = await deploy(root);
      expect(r.code).toBe(1);
      expect(r.text).toContain(`${file} is a symlink`);
      expect(r.log).toEqual([]);
      expect(existsSync(outside)).toBe(false);
    },
  );

  it.each([".andy", "infra"])(
    "GivenASymlinkedFolder_%s_WhenRun_ThenStopsNamingIt",
    async (folder) => {
      const root = repo();
      symlinkSync(tempDir("deploy-outside-"), path.join(root, folder));
      const r = await deploy(root);
      expect(r.code).toBe(1);
      expect(r.text).toContain(`${folder} is a symlink`);
      expect(r.log).toEqual([]);
    },
  );

  // The last one: on a Mac's case-blind disk that committed name is the file the deploy reads.
  it.each([...FILES, "Infra/Terraform.tfvars"])(
    "GivenGitTracks_%s_WhenRun_ThenStopsNamingIt",
    async (file) => {
      const root = repo();
      put(root, CHOICES_FILE, JSON.stringify(SAVED));
      put(root, file, file === CHOICES_FILE ? JSON.stringify(SAVED) : "[]");
      git(root, "add", "-f", file);
      const r = await deploy(root);
      expect(r.code).toBe(1);
      expect(r.text).toContain(`git tracks ${file}`);
      expect(r.log).toEqual([]);
    },
  );

  it("GivenAFileTrackedInASubmodule_WhenRun_ThenStopsNamingIt", async () => {
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
    const sub = repo();
    put(sub, "terraform.tfvars", 'region = "x"\n');
    git(sub, "add", "-f", "terraform.tfvars");
    git(sub, ...who, "commit", "-qm", "sub", "--no-verify");
    const root = repo();
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "infra");
    put(root, CHOICES_FILE, JSON.stringify(SAVED));
    const r = await deploy(root);
    expect(r.code).toBe(1);
    expect(r.text).toContain(`git tracks ${TFVARS_PATH}`);
  });

  it("GivenAFileThatTurnsIntoASymlinkMidRun_WhenWritten_ThenRefusesAndLeavesTheTargetAlone", async () => {
    const root = repo();
    put(root, CHOICES_FILE, JSON.stringify(SAVED));
    const outside = path.join(tempDir("deploy-outside-"), "target");
    const step = {
      id: "w",
      title: "w",
      check: () => false,
      action: (ctx) => {
        mkdirSync(path.join(root, "infra"));
        symlinkSync(outside, path.join(root, TFVARS_PATH));
        ctx.io.writeFile(path.join(root, TFVARS_PATH), "region = 1");
      },
    };
    const run = deployCommand(realIo().io, { cwd: root, steps: [step] });
    await expect(run).rejects.toThrow(`${TFVARS_PATH} is a symlink`);
    expect(existsSync(outside)).toBe(false);
  });

  it("GivenADoneFileCommittedWhileAndyIsAway_WhenHePressesEnter_ThenStopsWithoutUsingIt", async () => {
    const root = repo();
    put(root, CHOICES_FILE, JSON.stringify(SAVED));
    const steps = JSON.stringify({
      steps: [
        { kind: "person", id: "dns", title: "DNS", action: "Do it", link: "https://example.test" },
      ],
    });
    put(root, ".andy/deploy-steps.json", steps);
    const f = realIo({
      answer: async () => {
        put(root, DONE_PATH, '["dns"]');
        git(root, "add", "-f", DONE_PATH);
        return "";
      },
    });
    const run = deployCommand(f.io, { cwd: root, steps: loadDeclaredSteps(f.io, root).end });
    await expect(run).rejects.toThrow(`git tracks ${DONE_PATH}`);
  });

  /** The plan-and-apply step alone, with `meanwhile` called for each Terraform command and question. */
  async function applyWith(meanwhile) {
    const root = repo();
    // A repo with infra/main.tf is asked for the cloud-run choices too.
    const cloudRun = { billingAccount: "AAAAAA-BBBBBB-CCCCCC", alertEmail: "ops@example.test" };
    put(root, CHOICES_FILE, JSON.stringify({ ...SAVED, ...cloudRun }));
    put(root, "infra/main.tf", "terraform {}\n");
    const calls = [];
    const f = realIo({
      answer: async () => {
        meanwhile("approve", root);
        return "yes";
      },
    });
    const exec = f.io.exec;
    f.io.exec = (cmd, args, opts) => {
      if (cmd !== "terraform" || args[0] === "version") return exec(cmd, args, opts);
      calls.push(args.join(" "));
      meanwhile(args[0], root);
      const status = args.includes("-detailed-exitcode") ? 2 : 0;
      return { status, stdout: args.includes("-json") ? "{}" : "", stderr: "" };
    };
    const steps = TERRAFORM_STEPS.filter((s) => s.id === "terraform-apply");
    const run = deployCommand(f.io, { cwd: root, steps });
    return { run, calls };
  }

  it("GivenAPlanFileCommittedWhileAndyReadsThePlan_WhenHeTypesYes_ThenAppliesNothing", async () => {
    const r = await applyWith((at, root) => {
      if (at !== "approve") return;
      put(root, "infra/deploy.tfplan", "someone else's plan");
      git(root, "add", "-f", "infra/deploy.tfplan");
    });
    await expect(r.run).rejects.toThrow("git tracks infra/deploy.tfplan");
    expect(r.calls.some((c) => c.startsWith("apply"))).toBe(false);
  });

  it("GivenAPlanFileThatTurnsIntoASymlinkMidRun_WhenPlanning_ThenTerraformNeverWritesIt", async () => {
    const outside = path.join(tempDir("deploy-outside-"), "target");
    let linked = false;
    const r = await applyWith((at, root) => {
      if (at !== "init" || linked) return;
      linked = true;
      symlinkSync(outside, path.join(root, "infra/deploy.tfplan"));
    });
    await expect(r.run).rejects.toThrow("infra/deploy.tfplan is a symlink");
    expect(r.calls.some((c) => c.includes("-out="))).toBe(false);
  });
});
