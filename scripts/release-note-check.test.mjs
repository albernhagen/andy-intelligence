import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { changedFiles, check, sourceContext } from "./release-note-check.mjs";

const event = (body, extra = {}) => ({
  repository: { default_branch: "main" },
  pull_request: {
    body,
    title: "AI-1: A page",
    base: { ref: "main" },
    user: { login: "albernhagen" },
    ...extra,
  },
});
const SECTIONS = "## Summary\n\nA page.\n\n## Risks\n\nNone.\n\n## How verified\n\nTests.";
const GOOD = `What changed: A page.\nHow it works: A route.\n\n${SECTIONS}`;

describe("check", () => {
  it("GivenAValidBlock_WhenChecked_ThenOk", () => {
    expect(check(event(GOOD))).toEqual({
      ok: true,
      lines: ["Release note and sections: OK."],
    });
  });

  it("GivenNoBlock_WhenChecked_ThenFailsNamingEachField", () => {
    const result = check(event("## Summary"));
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain('"What changed:" is missing or empty.');
    expect(result.lines.join("\n")).toContain('"How it works:" is missing or empty.');
  });

  // AI-666: one format for build, App and session PRs.
  it("GivenAMissingOrEmptySection_WhenChecked_ThenFailsNamingIt", () => {
    const result = check(
      event(
        "What changed: A page.\nHow it works: A route.\n\n## Summary\n\nx\n\n## Risks\n\n<!-- hint -->",
      ),
    );
    expect(result.ok).toBe(false);
    const text = result.lines.join("\n");
    expect(text).toContain('"## Risks" is empty');
    expect(text).toContain('"## How verified" is missing');
    expect(text).not.toContain("Release note (AI-159)");
  });

  it("GivenOlderHeadingAliases_WhenChecked_ThenTheyCount", () => {
    const body =
      "What changed: a.\nHow it works: b.\n\n### What\n\nx\n\n## Risks\n\nNone.\n\n## Verification\n\n- `pnpm test`: passed";
    expect(check(event(body)).ok).toBe(true);
  });

  it("GivenADependabotPr_WhenChecked_ThenSkipped", () => {
    expect(check(event("", { user: { login: "dependabot[bot]" } })).ok).toBe(true);
  });

  it("GivenAPrIntoAnotherBranch_WhenChecked_ThenSkipped", () => {
    expect(check(event("", { base: { ref: "epic/AI-84" } })).ok).toBe(true);
  });
});

describe("title (AI-1309)", () => {
  it.each(["AI-1309: Start titles with keys", "MEDI-42: Fix login", "A1-7: x"])(
    "GivenTitle%sWithAKey_WhenChecked_ThenOk",
    (title) => {
      expect(check(event(GOOD, { title })).ok).toBe(true);
    },
  );

  it.each([
    "Fix login",
    "AI-1309 Fix login",
    "ai-1: x",
    "[AI-1] x",
    "Fix login (AI-1)",
    "AI-1:",
    "",
  ])("GivenTitle%sWithoutAKeyFirst_WhenChecked_ThenFailsNamingTheFormat", (title) => {
    const result = check(event(GOOD, { title }));
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain("Title (AI-1309)");
    expect(result.lines.join("\n")).toContain('"KEY-123: What it does"');
  });

  it("GivenATitleWithANewline_WhenChecked_ThenItIsEchoedOnOneLine", () => {
    const result = check(event(GOOD, { title: "Fix\n::warning::x" }));
    expect(result.lines.some((l) => l.includes("Fix ::warning::x"))).toBe(true);
    expect(result.lines.every((l) => !l.includes("\n"))).toBe(true);
  });

  // AI-1310: the App files a ticket for each PR it opens, so bot authors are checked too.
  it.each([{ login: "andy-intelligence-control[bot]" }, { login: "x", type: "Bot" }])(
    "GivenABotAuthor%o_WhenTheTitleHasNoKey_ThenFails",
    (user) => {
      expect(check(event(GOOD, { title: "Platform files update", user })).ok).toBe(false);
      expect(check(event(GOOD, { title: "AI-9: Platform files update", user })).ok).toBe(true);
    },
  );
});

describe("code names (AI-1006)", () => {
  it("GivenACodeIdentifier_WhenChecked_ThenFailsNamingTheWord", () => {
    const result = check(event(GOOD.replace("A route.", "Sets epicRunsAtOnce.")));
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain("epicRunsAtOnce");
  });
});

describe("catch-up line (AI-522)", () => {
  const ctx = { source: "albernhagen/andy-intelligence", catchUpIds: ["vitest-isolate-false"] };
  const inSource = (body) => ({
    ...event(body),
    repository: { default_branch: "main", full_name: "albernhagen/andy-intelligence" },
  });

  it("GivenTheSourceRepoAndNoLine_WhenChecked_ThenReadAsNone", () => {
    expect(check(inSource(GOOD), ctx).ok).toBe(true);
  });

  it("GivenNone_WhenChecked_ThenOk", () => {
    expect(check(inSource(`${GOOD}\nCatch-up: none`), ctx).ok).toBe(true);
  });

  it("GivenAKnownId_WhenChecked_ThenOk", () => {
    expect(check(inSource(`${GOOD}\nCatch-up: \`vitest-isolate-false\``), ctx).ok).toBe(true);
  });

  it("GivenAnUnknownId_WhenChecked_ThenFailsNamingIt", () => {
    const result = check(inSource(`${GOOD}\nCatch-up: nope`), ctx);
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain("names nope");
  });

  it("GivenOnlyTheTemplateComment_WhenChecked_ThenReadAsNone", () => {
    expect(check(inSource(`${GOOD}\nCatch-up: <!-- an id or none -->`), ctx).ok).toBe(true);
  });

  it("GivenAnIdBeforeATemplateComment_WhenChecked_ThenOnlyTheIdCounts", () => {
    const body = `${GOOD}\nCatch-up: nope <!-- an id\nor none -->`;
    expect(check(inSource(body), ctx).ok).toBe(false);
  });

  it("GivenAManagedRepo_WhenChecked_ThenTheLineIsNotNeeded", () => {
    const managed = { ...event(GOOD), repository: { default_branch: "main", full_name: "a/b" } };
    expect(check(managed, ctx).ok).toBe(true);
  });

  it("GivenThisCheckout_WhenContextRead_ThenItHasTheSourceAndIds", () => {
    expect(sourceContext()).toMatchObject({
      source: "albernhagen/andy-intelligence",
      catchUpIds: expect.arrayContaining(["vitest-isolate-false"]),
    });
  });
});

describe("agent rules template (AI-1219)", () => {
  const base = { source: "albernhagen/andy-intelligence", catchUpIds: ["agent-rules-ticket-flow"] };
  const touched = { ...base, changed: ["template/AGENTS.md.template", "README.md"] };
  const inSource = (body) => ({
    ...event(body),
    repository: { default_branch: "main", full_name: "albernhagen/andy-intelligence" },
  });

  it.each([
    ["no line", GOOD],
    ["a bare none", `${GOOD}\nCatch-up: none`],
    ["none with only punctuation", `${GOOD}\nCatch-up: none: .`],
    ["only the template comment", `${GOOD}\nCatch-up: <!-- an id or none -->`],
  ])("GivenTheTemplateChangedAnd%s_WhenChecked_ThenFailsSayingWhatToAdd", (_, body) => {
    const result = check(inSource(body), touched);
    expect(result.ok).toBe(false);
    const text = result.lines.join("\n");
    expect(text).toContain("template/AGENTS.md.template");
    expect(text).toContain("Catch-up: none: wording only");
  });

  it.each([
    ["a known id", `${GOOD}\nCatch-up: agent-rules-ticket-flow`],
    ["none with a reason", `${GOOD}\nCatch-up: none: wording only`],
    ["none with a dashed reason", `${GOOD}\nCatch-up: none - typo fix`],
  ])("GivenTheTemplateChangedAnd%s_WhenChecked_ThenOk", (_, body) => {
    expect(check(inSource(body), touched).ok).toBe(true);
  });

  it("GivenTheTemplateChangedAndAnUnknownId_WhenChecked_ThenFailsOnTheIdOnly", () => {
    const result = check(inSource(`${GOOD}\nCatch-up: nope`), touched);
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain("names nope");
    expect(result.lines.join("\n")).not.toContain("wording only");
  });

  it.each([
    ["other files changed", { ...base, changed: ["README.md"] }],
    ["the changed files are unknown", { ...base, changed: null }],
    ["no changed files given", base],
  ])("GivenNoLineAnd%s_WhenChecked_ThenOkAsBefore", (_, ctx) => {
    expect(check(inSource(GOOD), ctx).ok).toBe(true);
  });

  it("GivenAManagedRepoChangingItsTemplatePath_WhenChecked_ThenNotChecked", () => {
    const managed = { ...event(GOOD), repository: { default_branch: "main", full_name: "a/b" } };
    expect(check(managed, touched).ok).toBe(true);
  });

  it("GivenARepoWithTwoCommits_WhenChangedFilesRead_ThenListsTheLastCommitsFiles", () => {
    const dir = mkdtempSync(join(tmpdir(), "changed-"));
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
    git("init", "-q");
    writeFileSync(join(dir, "a.txt"), "a");
    git("add", ".");
    git("commit", "-qm", "one");
    writeFileSync(join(dir, "b.txt"), "b");
    git("add", ".");
    git("commit", "-qm", "two");
    expect(changedFiles(dir)).toEqual(["b.txt"]);
  });

  it("GivenADirWithoutGitHistory_WhenChangedFilesRead_ThenNull", () => {
    expect(changedFiles(mkdtempSync(join(tmpdir(), "nogit-")))).toBeNull();
  });
});

describe("cli", () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "release-note-check.mjs");
  const run = (body) => {
    const dir = mkdtempSync(join(tmpdir(), "release-note-"));
    const path = join(dir, "event.json");
    writeFileSync(path, JSON.stringify(event(body)));
    try {
      return {
        code: 0,
        out: execFileSync("node", [script], {
          env: { ...process.env, GITHUB_EVENT_PATH: path },
        }).toString(),
      };
    } catch (err) {
      return { code: err.status, out: err.stdout.toString() };
    }
  };

  it("GivenAValidEventFile_WhenRun_ThenExitsZero", () => {
    expect(run(GOOD)).toEqual({ code: 0, out: "Release note and sections: OK.\n" });
  });

  it("GivenAFieldOverItsCap_WhenRun_ThenExitsOneWithAnAnnotation", () => {
    const long = Array.from({ length: 30 }, () => "w").join(" ");
    const { code, out } = run(`What changed: ${long}\nHow it works: x\n\n${SECTIONS}`);
    expect(code).toBe(1);
    expect(out).toContain('::error::- "What changed:" is 30 words; the cap is 25 (5 over).');
  });
});
