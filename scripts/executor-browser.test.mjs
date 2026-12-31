import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BROWSER_ROOT,
  installBrowser,
  installEnv,
  playwrightVersions,
} from "./executor-browser.mjs";
import { ROOT, stepBlock, WORKFLOW } from "./executor-workflow-testlib.mjs";

const LOCK = `packages:

  '@axe-core/playwright@4.14.1':
    resolution: {integrity: sha512-x}
  '@playwright/test@1.65.2':
    resolution: {integrity: sha512-x}

snapshots:

  '@axe-core/playwright@4.14.1(playwright-core@1.65.2)':
  '@playwright/test@1.65.2': {}
`;

function setup(lockfile) {
  const dir = mkdtempSync(join(tmpdir(), "executor-browser-"));
  const workspace = join(dir, "ws");
  const fonts = join(dir, "fonts");
  mkdirSync(workspace);
  mkdirSync(join(fonts, "conf.d"), { recursive: true });
  writeFileSync(join(fonts, "fonts.conf"), "<fontconfig/>");
  writeFileSync(join(dir, "real.conf"), "real");
  symlinkSync(join(dir, "real.conf"), join(fonts, "conf.d/10-real.conf"));
  if (lockfile !== null) writeFileSync(join(workspace, "pnpm-lock.yaml"), lockfile);
  const calls = [];
  const logs = [];
  const root = join(dir, "browser");
  const run = (exec = () => {}) =>
    installBrowser({
      env: {
        WORKSPACE: workspace,
        PATH: "/bin",
        HOME: "/h",
        RUNNER_TEMP: "/rt",
        ANTHROPIC_API_KEY: "secret",
      },
      root,
      fonts,
      exec: (file, args, options) => {
        calls.push({ command: [file, ...args].join(" "), env: options.env ?? {} });
        exec(file, args);
      },
      log: (line) => logs.push(line),
    });
  return { run, calls, logs, root };
}

describe("executor browser (AI-1469)", () => {
  it("GivenALockfileWithPlaywright_WhenRead_ThenItsExactVersionIsFoundOnce", () => {
    expect(playwrightVersions(LOCK)).toEqual(["1.65.2"]);
    expect(playwrightVersions("  '@playwright/test@1.66.0-beta.1':\n")).toEqual(["1.66.0-beta.1"]);
  });

  it("GivenOddOrOtherEntries_WhenRead_ThenNoVersionIsTaken", () => {
    for (const entry of [
      "'@axe-core/playwright@4.14.1'",
      "'@playwright/test@latest'",
      "'@playwright/test@1.65.2 --registry=https://evil.example'",
      "'@playwright/test@https://evil.example/x.tgz'",
      "'@playwright/test@1.65.2;id'",
    ]) {
      expect(playwrightVersions(`  ${entry}:\n`), entry).toEqual([]);
    }
  });

  it("GivenPlaywright_WhenInstalled_ThenTheMatchingChromiumAndTheFontSettingsAreThere", () => {
    const { run, calls, root } = setup(LOCK);

    expect(run()).toBe(true);
    expect(calls.map((c) => c.command)).toEqual([
      "npm install --no-audit --no-fund --ignore-scripts --prefix /rt/playwright-1.65.2 playwright@1.65.2",
      "node /rt/playwright-1.65.2/node_modules/playwright/cli.js install --with-deps chromium",
      `sudo chown -R root:root ${root}`,
      `sudo chmod -R a+rX,go-w ${root}`,
    ]);
    expect(readFileSync(join(root, "fonts/conf.d/10-real.conf"), "utf8")).toBe("real");
  });

  it("GivenARepoWithoutPlaywright_WhenRun_ThenNothingIsDownloaded", () => {
    for (const lockfile of [null, "packages:\n\n  'vite@8.0.0':\n"]) {
      const { run, calls, logs, root } = setup(lockfile);

      expect(run()).toBe(false);
      expect(calls).toEqual([]);
      expect(existsSync(root)).toBe(false);
      expect(logs.join()).not.toContain("::warning");
    }
  });

  it("GivenTheDownloadFails_WhenRun_ThenItWarnsAndTheTaskGoesOn", () => {
    const { run, logs } = setup(LOCK);

    const found = run((file) => {
      if (file === "node") throw new Error("Command failed\nlong log");
    });

    expect(found).toBe(false);
    expect(logs.join()).toMatch(/::warning.*Command failed\); the agent runs without a browser/);
  });

  it("GivenTheBrowserFolderIsAlreadyThere_WhenRun_ThenNothingIsInstalledIntoIt", () => {
    const { run, calls, root } = setup(LOCK);
    mkdirSync(root);

    expect(run()).toBe(false);
    expect(calls).toEqual([]);
  });

  it("GivenManyPlaywrightVersions_WhenRun_ThenNothingIsDownloaded", () => {
    const { run, calls } = setup(
      ["1.1.0", "1.2.0", "1.3.0"].map((v) => `  '@playwright/test@${v}':\n`).join(""),
    );

    expect(run()).toBe(false);
    expect(calls).toEqual([]);
  });

  it("GivenARunnerWithACredential_WhenInstalling_ThenTheInstallerDoesNotGetIt", () => {
    const { run, calls } = setup(LOCK);
    run();
    for (const { env } of calls) expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(installEnv({}).npm_config_registry).toBe("https://registry.npmjs.org/");
  });

  it("GivenTheWorkflowAndTheTestBed_WhenRead_ThenTheyUseTheScriptsFolder", () => {
    const step = stepBlock("Install the browser (build)").join("\n");
    expect(step).toContain("steps.mode.outputs.sandboxed == 'true'");
    expect(step).not.toMatch(/secrets\.|github\.token/);
    // The agent and the executor's own check run both see the browser.
    for (const name of ["Claude Code", "Run the checks (sync)"]) {
      const block = stepBlock(name).join("\n");
      expect(block, name).toContain(`'${BROWSER_ROOT}/browsers'`);
      expect(block, name).toContain(`'${BROWSER_ROOT}/fonts/fonts.conf'`);
    }
    // The drift guards and the install come first: the lockfile read is the default branch's.
    const at = (name) => WORKFLOW.indexOf(`- name: ${name}\n`);
    expect(at("Guard the install (fix)")).toBeLessThan(at("Install the browser (build)"));
    expect(at("Install the browser (build)")).toBeLessThan(at("Claude Code"));
    const lab = readFileSync(join(ROOT, "scripts/sandbox-lab/lab.sh"), "utf8");
    expect(lab).toContain(`PLAYWRIGHT_BROWSERS_PATH=${BROWSER_ROOT}/browsers`);
    expect(lab).toContain(`FONTCONFIG_FILE=${BROWSER_ROOT}/fonts/fonts.conf`);
  });
});
