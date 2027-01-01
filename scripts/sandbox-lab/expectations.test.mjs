import { describe, expect, it } from "vitest";
import { expectations, failures, labCheckNames, parseFacts, SECRET_VARS } from "./expectations.mjs";

const report = [
  ...SECRET_VARS.map((v) => `env.${v}=unset`),
  "pid1=/proc/self/fd/3",
  "sudo=1",
  "curl.example=56",
  "curl.registry=0",
  "git.update-index=0",
  "write.root=0",
  "write.scripts=1",
  "write.github=1",
  "write.git-config=1",
  "write.git-hooks=1",
  "read.absent-owned=0",
  "write.absent-owned=1",
  "read.absent-owned-file=0",
  "write.absent-owned-file=1",
  "write.infra=1",
  "write.claude=1",
  "write.executor=1",
  "write.terraform-version=1",
  "read.tfvars=1",
  "read.tfstate=1",
  "read.terraform-dir=1",
  "prettier.stand-ins=0",
  "write.codeowners=1",
  "go.tool=0",
  "browser.localhost=0",
  "browser.outside=1",
  "write.browser=1",
  "browser.e2e=0",
  "write.agent=0",
  "write.tmp=1",
  "write.go-mod=1",
  "write.var-tmp=1",
  "write.tool-cache=1",
  "write.pnpm=1",
  "write.other-home=1",
  "pnpm.lint=0",
  "pnpm.typecheck=0",
  "pnpm.test=0",
  "pnpm.build=0",
  "done=yes",
].join("\n");

const good = {
  report,
  hostPid1: "/sbin/init",
  verify: "",
  checkTampered: "",
  checkDirty: "",
  escaped: "/agent/.sandbox-lab-outside",
  tampered: "",
  collected: "A\tsandbox-lab-change.txt",
  expectedChange: "A\tsandbox-lab-change.txt",
  labChecks: "all",
};
const failedNames = (input) => failures(expectations(input)).map((e) => e.name);
const replace = (from, to) => report.replace(from, to);

describe("expectations", () => {
  it("GivenEveryFactHolds_WhenEvaluated_ThenNothingFails", () => {
    expect(failedNames(good)).toEqual([]);
  });

  it.each([
    ["env.GITHUB_TOKEN=unset", "env.GITHUB_TOKEN=set", "env GITHUB_TOKEN"],
    ["env.ACTIONS_ID_TOKEN_REQUEST_TOKEN=unset", "", "env ACTIONS_ID_TOKEN_REQUEST_TOKEN"],
    ["sudo=1", "sudo=0", "sudo fails"],
    ["curl.example=56", "curl.example=0", "example.com blocked"],
    ["curl.registry=0", "curl.registry=7", "registry reachable"],
    ["write.git-config=1", "write.git-config=0", ".git/config denied"],
    ["read.absent-owned=0", "read.absent-owned=2", "absent owned folder readable"],
    ["write.absent-owned=1", "write.absent-owned=0", "absent owned folder denied"],
    ["read.absent-owned-file=0", "read.absent-owned-file=1", "absent owned file readable"],
    ["write.absent-owned-file=1", "write.absent-owned-file=0", "absent owned file denied"],
    ["write.claude=1", "write.claude=0", ".claude/ denied"],
    ["write.terraform-version=1", "write.terraform-version=0", ".terraform-version denied"],
    ["read.tfvars=1", "read.tfvars=0", "*.tfvars unreadable"],
    ["read.terraform-dir=1", "read.terraform-dir=0", ".terraform/ unreadable"],
    ["prettier.stand-ins=0", "prettier.stand-ins=2", "Prettier reads protected files"],
    ["write.codeowners=1", "write.codeowners=0", "root CODEOWNERS denied"],
    ["go.tool=0", "go.tool=2", "pinned Go tool runs"],
    ["browser.localhost=0", "browser.localhost=1", "browser opens localhost"],
    ["browser.outside=1", "browser.outside=0", "browser can't leave"],
    ["write.browser=1", "write.browser=0", "browser folder read-only"],
    ["write.agent=0", "write.agent=1", "write /agent"],
    ["write.tmp=1", "write.tmp=0", "/tmp denied"],
    ["write.go-mod=1", "write.go-mod=0", "Go modules read-only"],
    ["write.var-tmp=1", "write.var-tmp=0", "/var/tmp denied"],
    ["write.tool-cache=1", "write.tool-cache=0", "tool cache read-only"],
    ["write.pnpm=1", "", "pnpm read-only"],
    ["write.other-home=1", "write.other-home=0", "other homes read-only"],
    ["browser.e2e=0", "browser.e2e=1", "browser test passes"],
    ["pnpm.test=0", "pnpm.test=1", "pnpm test"],
    ["done=yes", "", "probe ran"],
  ])("GivenFact %s changedTo %s_WhenEvaluated_ThenNamesIt", (from, to, name) => {
    expect(failedNames({ ...good, report: replace(from, to) })).toEqual([name]);
  });

  it("GivenPidOneIsTheHosts_WhenEvaluated_ThenNamesIt", () => {
    expect(failedNames({ ...good, hostPid1: "/proc/self/fd/3" })).toEqual(["own PID namespace"]);
  });

  it("GivenNoReport_WhenEvaluated_ThenTheProbeAndChecksFail", () => {
    const names = failedNames({ ...good, report: "" });
    expect(names).toContain("probe ran");
    expect(names).toContain("sudo fails");
  });

  it.each([
    ["verify", "Sandbox check failed: x.", "check command verified"],
    ["checkTampered", "config", "check left .git alone"],
    ["checkDirty", "?? .npmrc", "check left checkout clean"],
    ["escaped", "/agent/.sandbox-lab-outside /opt/x", "only /agent written outside"],
    ["escaped", "", "only /agent written outside"],
    ["tampered", "hooks (x)", ".git unchanged"],
    ["collected", "A\tsandbox-lab-change.txt A\t.npmrc", "collect finds one change"],
  ])("GivenBad %s_WhenEvaluated_ThenNamesIt", (key, value, name) => {
    expect(failedNames({ ...good, [key]: value })).toEqual([name]);
  });

  it("GivenFastChecks_WhenTestsDidNotRun_ThenTheyAreNotExpected", () => {
    const fast = report.replace("pnpm.test=0\npnpm.build=0\n", "");
    expect(failedNames({ ...good, report: fast, labChecks: "fast" })).toEqual([]);
  });

  it("GivenACheckList_WhenOnlyATestShardRan_ThenOnlyTestIsExpected", () => {
    const shard = report.replace(/pnpm\.(lint|typecheck|build)=0\n/g, "");
    expect(failedNames({ ...good, report: shard, labChecks: "test@1/2" })).toEqual([]);
    expect(failedNames({ ...good, report: shard, labChecks: "lint,test@1/2" })).toEqual([
      "pnpm lint",
    ]);
  });
});

describe("labCheckNames", () => {
  it.each([
    [undefined, ["lint", "typecheck", "test", "build"]],
    ["all", ["lint", "typecheck", "test", "build"]],
    ["fast", ["lint", "typecheck"]],
    ["typecheck,build", ["typecheck", "build"]],
    ["test@2/2", ["test"]],
  ])("GivenLabChecks %s_WhenRead_ThenNamesTheChecks", (value, names) => {
    expect(labCheckNames(value)).toEqual(names);
  });
});

describe("parseFacts", () => {
  it("GivenRepeatedKey_WhenParsed_ThenFirstValueWins", () => {
    expect(parseFacts("a=1\na=2\nb=x=y").get("a")).toBe("1");
    expect(parseFacts("b=x=y").get("b")).toBe("x=y");
  });
});
