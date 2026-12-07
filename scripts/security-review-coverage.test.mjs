/* global URL */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MAX_CHANGED,
  MAX_ENTRY_POINTS,
  buildScope,
  byChurn,
  lastReviewCommit,
  numstat,
  coverage,
  parseLog,
  readPaths,
  renderReport,
  openRiskList,
  recordBlock,
  RECORD_START,
  RECORD_RISKS_MAX,
  renderScope,
  sessionEnd,
  stampFrontMatter,
  versionOf,
} from "./security-review-coverage.mjs";

const risk = (status) => `---\nid: R1\nseverity: high\nstatus: ${status}\nowner: Andy\n---\n`;
const contents = {
  "docs/security/threat-model.md": "",
  "docs/security/chat.md": "",
  "docs/security/review-coverage.md": "",
  "docs/security/risks/R1.md": risk("open"),
  "docs/security/risks/R2.md": risk("closed"),
  "docs/security/risks/README.md": "",
  ".github/workflows/ci.yml": "",
  "infra/control-plane/main.tf": 'resource "google_project_iam_member" "x" {}',
  "infra/control-plane/versions.tf": "terraform {}",
  "apps/api/src/app.ts": 'app.post("/api/x", h)',
  "apps/api/src/auth.ts": "",
  "apps/api/src/chat.ts": "export const x = 1",
  "apps/api/src/chat.test.ts": 'app.get("/y")',
  "apps/web/src/page.tsx": "",
  "packages/store/src/repo.ts": "",
  "README.md": "",
};
const files = Object.keys(contents);
const read = (f) => contents[f];

describe("buildScope", () => {
  const scope = buildScope({
    files,
    read,
    changed: [
      "apps/api/src/chat.ts",
      "apps/api/src/chat.test.ts",
      "apps/web/src/page.tsx",
      "packages/store/src/repo.ts",
      "README.md",
      "apps/api/src/gone.ts",
    ],
    base: "abc",
  });

  it("GivenSecurityDocs_WhenScoped_ThenEveryAreaFileButTheCoverageReport", () => {
    expect(scope.areas).toEqual(["docs/security/chat.md", "docs/security/threat-model.md"]);
  });

  it("GivenRiskFiles_WhenScoped_ThenOnlyRisksNotClosed", () => {
    expect(scope.openRisks).toEqual(["docs/security/risks/R1.md"]);
  });

  it("GivenServerCodeWorkflowsAndTerraform_WhenScoped_ThenRoutesAuthWorkflowsAndIamTerraform", () => {
    expect(scope.entryPoints).toEqual([
      ".github/workflows/ci.yml",
      "apps/api/src/app.ts",
      "apps/api/src/auth.ts",
      "infra/control-plane/main.tf",
    ]);
  });

  it("GivenChangedFiles_WhenScoped_ThenServerSourceOnlyNoTestsWebDocsOrDeleted", () => {
    expect(scope.changed).toEqual(["apps/api/src/chat.ts", "packages/store/src/repo.ts"]);
  });

  it("GivenAScope_WhenRendered_ThenListsEveryPathAndTheFloors", () => {
    const text = renderScope(scope);
    expect(text).toContain("- apps/api/src/app.ts");
    expect(text).toContain("changed 80%");
    expect(text).toContain("Changed since: abc");
  });
});

describe("buildScope, managed profile (AI-491)", () => {
  const managed = {
    "docs/security/threat-model.md": "",
    ".github/workflows/ci.yml": "",
    "src/server.ts": 'app.get("/health", h);',
    "src/lib/math.ts": "export const add = 1;",
    "src/auth.ts": "",
    "web/app/api/users/route.ts": "export async function GET() {}",
    "src/server.test.ts": 'app.get("/x", h);',
    "infra/main.tf": 'resource "google_project_iam_member" "x" {}',
    "terraform/dns.tf": 'resource "google_dns_record_set" "x" {}',
    Dockerfile: "",
    "README.md": "",
  };
  const names = Object.keys(managed);
  const scope = buildScope({
    files: names,
    read: (f) => managed[f],
    changed: [
      "src/lib/math.ts",
      "src/server.test.ts",
      "terraform/dns.tf",
      "Dockerfile",
      "README.md",
    ],
    base: null,
    profile: "managed",
  });

  it("GivenAnyLayout_WhenScoped_ThenRoutesAuthRouteHandlersWorkflowsAndIamTerraform", () => {
    expect(scope.entryPoints).toEqual([
      ".github/workflows/ci.yml",
      "infra/main.tf",
      "src/auth.ts",
      "src/server.ts",
      "web/app/api/users/route.ts",
    ]);
  });

  it("GivenChangedFiles_WhenScoped_ThenAnySourceTerraformAndDockerfileButNoTestsOrDocs", () => {
    expect(scope.changed).toEqual(["Dockerfile", "src/lib/math.ts", "terraform/dns.tf"]);
  });

  it("GivenManyRoutesAndGeneratedCode_WhenScoped_ThenCappedWithWorkflowsFirstAndNoGenerated", () => {
    const routes = Array.from({ length: MAX_ENTRY_POINTS + 5 }, (_, i) => `src/r${i}.ts`);
    const all = [...routes, ".github/workflows/ci.yml", "dist/server.js", "src/api.gen.ts"];
    const big = buildScope({
      files: all,
      read: () => 'app.get("/x", h);',
      changed: ["dist/server.js", "src/api.gen.ts"],
      base: null,
      profile: "managed",
    });
    expect(big.entryPoints).toHaveLength(MAX_ENTRY_POINTS);
    expect(big.entryPoints).toContain(".github/workflows/ci.yml");
    expect(big.entryOverflow).toHaveLength(6);
    expect([...big.entryPoints, ...big.entryOverflow]).not.toContain("dist/server.js");
    expect(big.changed).toEqual([]);
    expect(renderScope(big)).toContain(`over the ${MAX_ENTRY_POINTS}-file cap (6)`);
  });

  it("GivenAnUnknownProfile_WhenScoped_ThenThrows", () => {
    expect(() => buildScope({ files: [], read, changed: [], base: null, profile: "x" })).toThrow(
      /unknown profile/,
    );
  });
});

let nextId = 0;
// An assistant tool_use and the user tool_result answering it, as the SDK logs them.
const call = (name, input, { error = false, answered = true } = {}) => {
  const id = `toolu_${nextId++}`;
  return [
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "x" },
          { type: "tool_use", id, name, input },
        ],
      },
    },
    ...(answered
      ? [
          {
            type: "user",
            message: {
              content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: "..." }],
            },
          },
        ]
      : []),
  ];
};

describe("readPaths", () => {
  const root = "/home/runner/work/repo/repo";
  const messages = [
    { type: "system", subtype: "init" },
    ...call("Read", { file_path: `${root}/docs/security/chat.md` }),
    ...call("Read", { file_path: "./apps/api/src/app.ts", offset: 10, limit: 200 }),
    ...call("Grep", { pattern: "x", path: `${root}/apps/api/src/auth.ts` }),
    ...call("Read", { file_path: `${root}/apps/api/src/one-line.ts`, limit: 1 }),
    ...call("Read", { file_path: `${root}/apps/api/src/missing.ts` }, { error: true }),
    ...call("Read", { file_path: `${root}/apps/api/src/unanswered.ts` }, { answered: false }),
    { type: "result", subtype: "error_max_turns", num_turns: 250 },
  ];

  it("GivenReadGrepTinyFailedAndUnansweredCalls_WhenCollected_ThenOnlyRealReadsRelativeToRoot", () => {
    expect([...readPaths(messages, root)].sort()).toEqual([
      "apps/api/src/app.ts",
      "docs/security/chat.md",
    ]);
  });

  it("GivenAResultMessage_WhenEndRead_ThenSubtypeAndTurns", () => {
    expect(sessionEnd(messages)).toEqual({ subtype: "error_max_turns", turns: 250 });
    expect(sessionEnd([])).toEqual({ subtype: "", turns: null });
  });

  it("GivenJsonLinesOrArray_WhenParsed_ThenSameMessages", () => {
    const arr = parseLog(JSON.stringify(messages));
    const jsonl = parseLog(messages.map((m) => JSON.stringify(m)).join("\n"));
    expect(jsonl).toEqual(arr);
    expect(parseLog("  ")).toEqual([]);
  });
});

describe("byChurn and the changed-file cap", () => {
  it("GivenNumstatLines_WhenRanked_ThenMostChurnFirstSummedAcrossCommits", () => {
    const text = "1\t1\ta.ts\n10\t0\tb.ts\n-\t-\tlogo.png\n5\t5\ta.ts\n\n";
    expect(byChurn(text)).toEqual(["a.ts", "b.ts", "logo.png"]);
  });

  it("GivenARenamedFile_WhenScoped_ThenItsNewPathIsRequired", () => {
    const dir = mkdtempSync(join(tmpdir(), "churn-"));
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: dir,
        encoding: "utf8",
      });
    git("init", "-q");
    mkdirSync(join(dir, "apps/api/src"), { recursive: true });
    writeFileSync(join(dir, "apps/api/src/old.ts"), "a\n".repeat(40));
    git("add", "-A");
    git("commit", "-qm", "base");
    git("mv", "apps/api/src/old.ts", "apps/api/src/new.ts");
    git("commit", "-qm", "rename");
    const changed = byChurn(
      git(...numstat(["diff", "--name-only", "--diff-filter=AMR", "HEAD~1", "HEAD"])),
    );
    expect(changed).toEqual(["apps/api/src/new.ts"]);
  });

  it("GivenMoreChangedFilesThanTheCap_WhenScoped_ThenTopChurnRequiredRestOverflow", () => {
    const many = Array.from(
      { length: MAX_CHANGED + 3 },
      (_, i) => `apps/api/src/f${String(i).padStart(3, "0")}.ts`,
    );
    const scope = buildScope({ files: many, read: () => "", changed: many, base: null });
    expect(scope.changed).toHaveLength(MAX_CHANGED);
    expect(scope.overflow).toEqual(many.slice(MAX_CHANGED));
    expect(renderScope(scope)).toContain(`over the ${MAX_CHANGED}-file cap (3)`);
  });
});

describe("check (CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "coverage-"));
  const scopeFile = join(dir, "scope.json");
  const logFile = join(dir, "log.json");
  const report = join(dir, "report.md");
  const script = fileURLToPath(new URL("./security-review-coverage.mjs", import.meta.url));
  writeFileSync(
    scopeFile,
    JSON.stringify({
      base: null,
      areas: ["a.md"],
      openRisks: [],
      entryPoints: [],
      changed: [],
      overflow: [],
    }),
  );
  const run = (messages) => {
    writeFileSync(logFile, JSON.stringify(messages));
    return spawnSync(
      process.execPath,
      [
        script,
        "check",
        "--scope",
        scopeFile,
        "--log",
        logFile,
        "--root",
        "/w",
        "--report",
        report,
        "--date",
        "2026-12-07",
      ],
      { encoding: "utf8" },
    );
  };

  it("GivenEveryRequiredFileRead_WhenChecked_ThenExit0AndPassingReport", () => {
    const r = run([
      ...call("Read", { file_path: "/w/a.md" }),
      { type: "result", subtype: "success", num_turns: 3 },
    ]);
    expect(r.status).toBe(0);
    expect(readFileSync(report, "utf8")).toContain("result: pass");
    expect(readFileSync(report, "utf8")).toContain("Agent session: success, 3 turns");
  });

  it("GivenTheTurnCapHitBeforeReading_WhenChecked_ThenExit1NamingTheCap", () => {
    const r = run([{ type: "result", subtype: "error_max_turns", num_turns: 250 }]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Shallow review: areas 0% read");
    expect(r.stderr).toContain('ended with "error_max_turns"');
  });
});

describe("coverage", () => {
  const scope = {
    base: "abc1234567",
    areas: ["a.md"],
    openRisks: ["r.md"],
    entryPoints: ["e.ts"],
    changed: ["c1.ts", "c2.ts", "c3.ts", "c4.ts", "c5.ts"],
  };

  it("GivenEveryRequiredFileButOneChanged_WhenJudged_ThenPassesAt80Percent", () => {
    const cov = coverage(
      scope,
      new Set(["a.md", "r.md", "e.ts", "c1.ts", "c2.ts", "c3.ts", "c4.ts"]),
    );
    expect(Object.values(cov).every((c) => c.ok)).toBe(true);
    expect(cov.changed.missed).toEqual(["c5.ts"]);
  });

  it("GivenOneAreaFileUnread_WhenJudged_ThenFailsAndNamesIt", () => {
    const cov = coverage(
      scope,
      new Set(["r.md", "e.ts", "c1.ts", "c2.ts", "c3.ts", "c4.ts", "c5.ts"]),
    );
    expect(cov.areas.ok).toBe(false);
    expect(cov.areas.missed).toEqual(["a.md"]);
  });

  it("GivenTheDec1ShallowRun_WhenJudged_ThenFails", () => {
    const cov = coverage(scope, new Set(["a.md"]));
    expect(cov.openRisks.ok).toBe(false);
    expect(cov.entryPoints.ok).toBe(false);
    expect(cov.changed.ok).toBe(false);
  });

  it("GivenAnEmptyScope_WhenJudged_ThenPasses", () => {
    const cov = coverage(
      { base: null, areas: [], openRisks: [], entryPoints: [], changed: [] },
      new Set(),
    );
    expect(Object.values(cov).every((c) => c.ok)).toBe(true);
  });

  it("GivenCoverage_WhenReported_ThenTableResultAndMissedFiles", () => {
    const cov = coverage(scope, new Set(["a.md"]));
    const text = renderReport({
      cov,
      scope,
      date: "2026-12-07",
      runUrl: "https://x/run",
      totalReads: 1,
    });
    expect(text).toContain("result: shallow");
    expect(text).toContain("`abc12345` (last merged review)");
    expect(text).toContain("| 0% ✗ | 80% |");
    expect(text).toContain("- changed: c5.ts");
    expect(text).toContain("- Run: https://x/run");
    const passing = renderReport({
      cov: coverage({ ...scope, base: null, changed: [] }, new Set(["a.md", "r.md", "e.ts"])),
      scope: { ...scope, base: null },
      date: "d",
      totalReads: 3,
    });
    expect(passing).toContain("result: pass");
    expect(passing).not.toContain("Not read");
  });

  it("GivenManyMissed_WhenReported_ThenListsTheFirst25", () => {
    const many = {
      base: null,
      areas: [],
      openRisks: [],
      entryPoints: [],
      changed: Array.from({ length: 30 }, (_, i) => `f${i}`),
    };
    const text = renderReport({
      cov: coverage(many, new Set()),
      scope: many,
      date: "d",
      totalReads: 0,
    });
    expect(text).toContain("Not read (30, first 25)");
    expect(text).not.toContain("- changed: f25");
  });
});

describe("stampFrontMatter", () => {
  const doc =
    "---\nversion: 9\nlast_reviewed: 2026-11-09\nreviewed_by: Andy\n---\n\n# T\n\nversion: 1 in body\n";

  it("GivenMainAtVersion9_WhenStamped_ThenVersion10TodayAndReviewer", () => {
    const out = stampFrontMatter(doc, versionOf(doc), "2026-12-07");
    expect(out).toContain(
      "---\nversion: 10\nlast_reviewed: 2026-12-07\nreviewed_by: system security review\n---",
    );
    expect(out).toContain("version: 1 in body");
  });

  it("GivenNoVersionOnMain_WhenStamped_ThenAddsMissingKeys", () => {
    const out = stampFrontMatter("---\ntitle: x\n---\n# T\n", null, "2026-12-07");
    expect(out).toMatch(
      /^---\nreviewed_by: system security review\nlast_reviewed: 2026-12-07\nversion: 1\ntitle: x\n---/,
    );
    expect(versionOf("# no front matter")).toBe(null);
  });
});

describe("lastReviewCommit", () => {
  it("GivenSubjectsOnly_WhenSearched_ThenNewestMergedReviewNotLookalikes", () => {
    const log = [
      "aaa\tAI-1: Docs that mention Security: system review 2026-12-01",
      "bbb\tSecurity: system review of the gateway",
      "ccc\tSecurity: system review 2026-11-16 (#202)",
      "ddd\tSecurity: system review 2026-11-09",
    ].join("\n");
    expect(lastReviewCommit(log)).toBe("ccc");
    expect(lastReviewCommit("eee\tAI-2: x\n")).toBe(null);
  });
});

describe("record block (AI-583)", () => {
  const risk = (id, severity, status, text = "Something <b> --> bad.\n\nMore.") =>
    `---\nid: ${id}\nseverity: ${severity}\nstatus: ${status}\nowner: Andy\n---\n\n# ${id}\n\n**Risk:** ${text}\n\n**Mitigation / next step:** Fix.\n`;

  it("GivenRiskFiles_WhenListed_ThenOnlyOpenOnesWorstFirst", () => {
    const list = openRiskList([
      { name: "R2.md", text: risk("R2", "low", "open") },
      { name: "R10.md", text: risk("R10", "high", "open") },
      { name: "R3.md", text: risk("R3", "critical", "mitigated") },
      { name: "R4.md", text: "no frontmatter" },
      { name: "README.md", text: "# risks" },
    ]);
    expect(list.map((r) => r.id)).toEqual(["R10", "R2"]);
    expect(list[0].title).toBe("Something <b> --> bad. More.");
  });

  it("GivenALongRisk_WhenListed_ThenTitleCapped", () => {
    const [r] = openRiskList([{ name: "R1.md", text: risk("R1", "low", "open", "x".repeat(500)) }]);
    expect(r.title).toHaveLength(200);
  });

  it("GivenRisksWithMarkup_WhenBlockRendered_ThenTheCommentCannotBeClosedEarly", () => {
    const cov = coverage(
      { base: null, areas: ["a.md"], openRisks: [], entryPoints: [], changed: [] },
      new Set(["a.md"]),
    );
    const risks = Array.from({ length: 105 }, (_, i) => ({
      id: `R${i + 1}`,
      severity: "low",
      title: "a --> <x>",
    }));
    const block = recordBlock(cov, risks);
    expect(block.startsWith(`${RECORD_START}\n`)).toBe(true);
    expect(block.indexOf("-->")).toBe(block.length - 3);
    const record = JSON.parse(block.split("\n")[1]);
    expect(record.openRisks).toHaveLength(RECORD_RISKS_MAX);
    expect(record.openRisksTotal).toBe(105);
    expect(record.openRisksBySeverity).toEqual({ critical: 0, high: 0, medium: 0, low: 105 });
    expect(record.openRisks[0].title).toBe("a --> <x>");
    expect(record.coverage[0]).toMatchObject({ scope: "areas", required: 1, read: 1, floor: 1 });
  });

  it("GivenAReport_WhenRendered_ThenItEndsWithTheBlock", () => {
    const cov = coverage(
      { base: null, areas: [], openRisks: [], entryPoints: [], changed: [] },
      new Set(),
    );
    const text = renderReport({ cov, scope: { base: null }, date: "d", totalReads: 0 });
    expect(text.trimEnd().endsWith("-->")).toBe(true);
    expect(text).toContain(RECORD_START);
  });
});
