import { readdirSync, readFileSync } from "node:fs";
import { InMemoryCodeHost, InMemoryWorkTracker, type Project } from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { renderFiles, type Manifest } from "../../../../platform/baseline/files.mjs";
import { pathsToRead } from "../../../../platform/baseline/plan.mjs";
import { BaselineDriftService, parseRecord } from "./baseline-drift";
import { BASELINE_SOURCE } from "./registration";

const ROOT = new URL("../../../../", import.meta.url);
const SOURCE_TIP = "e".repeat(40);
const OLD = "d".repeat(40);
const TARGET = "albernhagen/web";
const OWNER = "user:andy";

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});

/** The manifest and its sources as this checkout has them. */
function sourceFiles(): Map<string, string> {
  const read = (p: string) => readFileSync(new URL(p, ROOT), "utf8");
  const manifest = JSON.parse(read("platform/baseline/manifest.json")) as Record<
    string,
    { from: string }[] | string
  >;
  const files = new Map([
    ["platform/baseline/manifest.json", read("platform/baseline/manifest.json")],
  ]);
  for (const key of ["managed", "lines", "seed", "starter"]) {
    for (const f of manifest[key] as { from: string }[]) files.set(f.from, read(f.from));
  }
  return files;
}

/** A host that counts reads, so the caches can be checked. */
class CountingHost extends InMemoryCodeHost {
  reads = 0;
  override async readFile(fullName: string, path: string): Promise<string | null> {
    this.reads++;
    return super.readFile(fullName, path);
  }
}

describe("BaselineDriftService", () => {
  let host: CountingHost;
  let tracker: InMemoryWorkTracker;
  let service: BaselineDriftService;
  let project: Project;
  let target: Map<string, string>;
  let now: Date;

  beforeEach(async () => {
    host = new CountingHost([repo(BASELINE_SOURCE), repo(TARGET)]);
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, SOURCE_TIP);
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), sourceFiles());
    target = new Map([["package.json", "{}\n"]]);
    host.repoFiles.set(TARGET, target);
    tracker = new InMemoryWorkTracker();
    project = await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    now = new Date("2026-12-03T00:00:00Z");
    service = new BaselineDriftService(tracker, host, () => now);
  });

  /** Lands an update PR's files in the repo, as a merge would. */
  const merge = () => {
    for (const f of host.baselineProposals.at(-1)!.proposal.files) target.set(f.path, f.content);
  };
  const repoStatus = async (opts = {}) => {
    const s = (await service.read(project.id, opts)).repos[0]!;
    if (s.state !== "read") throw new Error(`not read: ${s.state}`);
    return s;
  };

  it("GivenARepoWithNoBaseline_WhenRead_ThenEveryFileIsDriftAndWorkflowsAreForTheCli", async () => {
    const s = await repoStatus();
    expect(s.upToDate).toBe(false);
    expect(s.record).toBeNull();
    expect(s.latest).toBe(SOURCE_TIP);
    const byPath = new Map(s.drift.map((d) => [d.path, d]));
    expect(byPath.get("lefthook.yml")).toMatchObject({ kind: "missing", fixer: "app" });
    expect(byPath.get(".gitignore")).toMatchObject({ kind: "lines", fixer: "app" });
    expect(byPath.get("AGENTS.md")).toMatchObject({ kind: "seed", fixer: "app" });
    expect(byPath.get(".andy/baseline.json")).toMatchObject({ kind: "record", fixer: "app" });
    expect(byPath.get(".github/workflows/ci.yml")).toMatchObject({ kind: "missing", fixer: "cli" });
    expect(byPath.get(".claude/settings.json")).toMatchObject({ fixer: "cli" });
    expect(s.appFixable).toBe(s.drift.filter((d) => d.fixer === "app").length);
  });

  it("GivenAnUpdateMerged_WhenRead_ThenOnlyTheCliFilesDriftAndTheRecordIsCurrent", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    const s = await repoStatus({ refresh: true });
    expect(s.record).toMatchObject({ version: SOURCE_TIP, updated: "2026-12-03" });
    expect(s.behind).toBe(false);
    expect(s.drift.every((d) => d.fixer === "cli")).toBe(true);
    expect(s.appFixable).toBe(0);
  });

  it("GivenAManagedFileEditedByHand_WhenUpdated_ThenThePrOverwritesItButNeverASeed", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    target.set("lefthook.yml", "# edited\n");
    target.set("AGENTS.md", "# the project's own rules\n");
    now = new Date("2026-12-03T00:10:00Z");
    const s = await repoStatus();
    expect(s.drift.find((d) => d.path === "lefthook.yml")).toMatchObject({
      kind: "differs",
      fixer: "app",
    });
    expect(s.drift.find((d) => d.path === "AGENTS.md")).toBeUndefined();

    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    const pr = await service.openUpdate(project.id, TARGET, OWNER);
    const { proposal } = host.baselineProposals.at(-1)!;
    expect(proposal.branch).toBe("baseline/update-fffffff");
    expect(pr.files).toContain("lefthook.yml");
    expect(pr.files).toContain(".andy/baseline.json");
    expect(pr.files).not.toContain("AGENTS.md");
    expect(pr.files.some((p) => p.startsWith(".github/workflows/"))).toBe(false);
    expect(pr.left).toContain(".github/workflows/ci.yml");
    expect(proposal.files.find((f) => f.path === "lefthook.yml")!.content).not.toBe("# edited\n");
    expect(proposal.body).toContain(`files ${TARGET} --ref ${"f".repeat(40)}`);
  });

  it("GivenOnlyTheRecordMissing_WhenUpdated_ThenThePrWritesTheRecordAlone", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    target.delete(".andy/baseline.json");
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    const s = await repoStatus();
    expect(s.drift.filter((d) => d.fixer === "app").map((d) => d.path)).toEqual([
      ".andy/baseline.json",
    ]);
    const pr = await service.openUpdate(project.id, TARGET, OWNER);
    expect(pr.files).toEqual([".andy/baseline.json"]);
  });

  it("GivenARecordOfAnOlderCommit_WhenFilesMatch_ThenItIsBehindButNotDrift", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    const record = JSON.parse(target.get(".andy/baseline.json")!) as Record<string, string>;
    target.set(".andy/baseline.json", JSON.stringify({ ...record, version: OLD }));
    const s = await repoStatus({ refresh: true });
    expect(s.behind).toBe(true);
    expect(s.drift.find((d) => d.path === ".andy/baseline.json")).toBeUndefined();
  });

  it("GivenACachedRead_WhenReadAgainSoon_ThenGitHubFilesAreNotReadAgain", async () => {
    await service.read(project.id);
    const after = host.reads;
    await service.read(project.id);
    expect(host.reads).toBe(after);
    // Past the cache, but nothing moved: the plan is reused with no file reads.
    now = new Date(now.getTime() + 10 * 60_000);
    await service.read(project.id);
    expect(host.reads).toBe(after);
  });

  it("GivenNothingTheAppMayWrite_WhenUpdated_ThenRefused", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    await expect(service.openUpdate(project.id, TARGET, OWNER)).rejects.toThrow(
      /nothing the App may write/,
    );
  });

  it("GivenAnUpdateOpenForThisVersion_WhenUpdatedAgain_ThenRefusedAsAlreadyOpen", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    await expect(service.openUpdate(project.id, TARGET, OWNER)).rejects.toThrow(
      /branch baseline\/update-eeeeeee already exists/,
    );
  });

  it("GivenANonOwnerOrAForeignRepo_WhenUpdated_ThenRefused", async () => {
    await expect(service.openUpdate(project.id, TARGET, "system")).rejects.toThrow(
      /only the owner/,
    );
    await expect(service.openUpdate(project.id, "someone/else", OWNER)).rejects.toThrow(
      /not one of this project's repos/,
    );
    expect(host.baselineProposals).toHaveLength(0);
  });

  it("GivenTheSourceRepoAndNoCodeHost_WhenRead_ThenNeitherIsRead", async () => {
    project = await tracker.createProject({
      name: "Two",
      key: "TWO",
      repos: [BASELINE_SOURCE, TARGET],
    });
    const s = await service.read(project.id);
    expect(s.repos[0]).toMatchObject({ repo: BASELINE_SOURCE, state: "source" });
    const off = new BaselineDriftService(tracker, null);
    expect(await off.read(project.id)).toMatchObject({ connected: false, repos: [] });
  });

  it("GivenAnUninstalledRepo_WhenRead_ThenItIsAnErrorNotAThrow", async () => {
    project = await tracker.createProject({
      name: "Gone",
      key: "GONE",
      repos: ["albernhagen/gone"],
    });
    const s = await service.read(project.id);
    expect(s.repos[0]).toMatchObject({ state: "error" });
  });
});

describe("parseRecord", () => {
  it("GivenMissingOrBrokenJson_WhenParsed_ThenNullOrNullFields", () => {
    expect(parseRecord(null)).toBeNull();
    expect(parseRecord("not json")).toEqual({ version: null, updated: null, deployKind: null });
    expect(parseRecord('{"version":"abc","updated":"2026-12-01","deployKind":"none"}')).toEqual({
      version: "abc",
      updated: "2026-12-01",
      deployKind: "none",
    });
  });
});

describe("read caps", () => {
  it("GivenTheManifestInThisCheckout_WhenCounted_ThenItFitsTheSourceReadCap", async () => {
    const { MAX_SOURCE_READS, MAX_TARGET_READS } = await import("./registration");
    const configs = readdirSync(new URL("platform/baseline/github/", ROOT)).filter((f) =>
      f.endsWith(".json"),
    ).length;
    // A manifest that outgrows a cap breaks every baseline PR: raise the cap in that PR.
    expect(sourceFiles().size + configs + 1).toBeLessThanOrEqual(MAX_SOURCE_READS);
    const files = sourceFiles();
    const manifest = JSON.parse(files.get("platform/baseline/manifest.json") ?? "{}") as Manifest;
    for (const deployKind of ["none", "cloud-run"] as const) {
      for (const environments of ["prod-only", "dev-and-prod"] as const) {
        const rendered = renderFiles(manifest, (from) => files.get(from) ?? "", {
          sha: SOURCE_TIP,
          ref: "main",
          deployKind,
          environments,
        });
        const reads = new Set(pathsToRead(rendered)).size;
        expect(reads, `${deployKind}/${environments}`).toBeLessThanOrEqual(MAX_TARGET_READS);
      }
    }
  });
});
