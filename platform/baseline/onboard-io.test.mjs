// realIo: the real terminal, `claude`, `gh` and Keychain calls, with child_process and readline
// faked, so the token's path (stdin, never argv) is checked too.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawned = [];
let status = 0;
let stdout = "";
vi.mock("node:child_process", () => ({
  spawnSync: (cmd, args, opts) => {
    spawned.push({ cmd, args, input: opts?.input });
    return { status, stdout, stderr: "" };
  },
}));

const written = [];
vi.mock("node:readline", () => ({
  createInterface: () => {
    const rl = {
      _writeToOutput: (s) => written.push(s),
      question: (q, done) => {
        rl._writeToOutput(q);
        // Typing comes later, as in a terminal.
        void Promise.resolve().then(() => {
          rl._writeToOutput("typed secret");
          done("answer");
        });
      },
      close: () => {},
    };
    return rl;
  },
}));

const { KEYCHAIN, realIo } = await import("./onboard.mjs");
const TOKEN = "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123";

beforeEach(() => {
  spawned.length = 0;
  written.length = 0;
  status = 0;
  stdout = "";
});

describe("realIo", () => {
  const io = realIo();

  it("GivenASecret_WhenSet_ThenTheValueGoesOnStdinNotArgv", () => {
    io.setSecret("a/b", "CLAUDE_CODE_OAUTH_TOKEN", TOKEN, "agent");
    expect(spawned[0]).toEqual({
      cmd: "gh",
      args: ["secret", "set", "CLAUDE_CODE_OAUTH_TOKEN", "--repo", "a/b", "--env", "agent"],
      input: TOKEN,
    });
    io.setSecret("a/b", "X", TOKEN);
    expect(spawned[1].args).not.toContain("--env");
  });

  it("GivenGhFails_WhenSet_ThenThrows", () => {
    status = 1;
    expect(() => io.setSecret("a/b", "X", TOKEN)).toThrow("gh secret set X failed");
  });

  it("GivenTheKeychain_WhenWritten_ThenThroughSecurityStdin", () => {
    io.keychainWrite(TOKEN);
    expect(spawned[0].cmd).toBe("security");
    expect(spawned[0].args).toEqual(["-i"]);
    expect(spawned[0].input).toContain(`-s ${KEYCHAIN.service}`);
    expect(() => io.keychainWrite('x" ; rm')).toThrow("unknown shape");
  });

  it("GivenAKeychainItem_WhenRead_ThenItsValueElseNull", () => {
    stdout = `${TOKEN}\n`;
    expect(io.keychainRead()).toBe(TOKEN);
    status = 44;
    expect(io.keychainRead()).toBeNull();
  });

  it("GivenSetupToken_WhenRun_ThenTrueOnExit0", () => {
    expect(io.setupToken()).toBe(true);
    expect(spawned[0]).toMatchObject({ cmd: "claude", args: ["setup-token"] });
    status = 1;
    expect(io.setupToken()).toBe(false);
  });

  it("GivenAHiddenPrompt_WhenTyped_ThenOnlyTheQuestionIsEchoed", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    expect(await io.askHidden("Token: ")).toBe("answer");
    out.mockRestore();
    expect(written).toEqual(["Token: "]);
  });

  it("GivenAQuestion_WhenAsked_ThenTheAnswer", async () => {
    expect(await io.ask("Merge? ")).toBe("answer");
  });

  it("GivenTheClock_WhenUsed_ThenRealTime", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    io.log("hi");
    expect(log).toHaveBeenCalledWith("hi");
    log.mockRestore();
    const t = io.now();
    await io.sleep(1);
    expect(io.now()).toBeGreaterThanOrEqual(t);
  });
});

describe("readiness in a clone", () => {
  it("GivenAnExistingPackage_WhenReadied_ThenRewrittenInPlaceAndNvmrcWritten", async () => {
    const fs = await vi.importActual("node:fs");
    const os = await vi.importActual("node:os");
    const { readiness } = await import("./baseline.mjs");
    const dir = fs.mkdtempSync(`${os.tmpdir()}/readiness-`);
    fs.writeFileSync(
      `${dir}/package.json`,
      '{\n  "name": "x",\n  "devDependencies": { "vitest": "^5" }\n}\n',
    );
    const starter = [
      {
        path: "package.json",
        content: JSON.stringify({
          packageManager: "pnpm@10.28.0",
          scripts: { prepare: "lefthook install" },
          devDependencies: { lefthook: "^2" },
        }),
      },
      { path: ".nvmrc", content: "24\n" },
    ];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const missing = readiness(dir, starter);
    log.mockRestore();
    const pkg = JSON.parse(fs.readFileSync(`${dir}/package.json`, "utf8"));
    expect(pkg.scripts.test).toBe("vitest run");
    expect(fs.readFileSync(`${dir}/.nvmrc`, "utf8")).toBe("24\n");
    expect(missing).toContain("CI needs script build: CI runs `pnpm build`");
    expect(readiness(`${dir}/none`, starter)).toEqual([]);
  });
});
