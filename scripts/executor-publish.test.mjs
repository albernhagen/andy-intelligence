import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROFILE } from "./executor-profile.mjs";
import { OPEN_INFRA_PROFILE } from "./executor-profile-testlib.mjs";
import {
  GitError,
  MAX_BODY,
  PublishRefused,
  gitRunner,
  oneLine,
  publish,
  toolingFiles,
  MAX_CHANGED_FILES,
  applyChange,
  checkChange,
  deletedPaths,
  dropSandboxPlaceholders,
  sandboxPlaceholders,
  SANDBOX_PLACEHOLDERS,
  globToRegExp,
  neutralize,
  demoteHeadings,
  parseRaw,
  protectedGlobs,
  deniedGlobs,
  keptChanges,
  MAX_KEPT_LISTED,
  pullRequest,
  PR_SECTION_HEADINGS,
  selfReview,
  RELEASE_NOTE_CAPS,
  releaseNoteBlock,
  defuseNoteLabels,
  codeNames,
  plainWords,
} from "./executor-publish.mjs";
import {
  RELEASE_NOTE_CAPS as DOMAIN_CAPS,
  codeIdentifiers,
  parseReleaseNote,
  PR_SECTIONS,
  prSectionProblems,
} from "../packages/domain/src/release-note.ts";
import { cleanGitEnv } from "./git-env.mjs";

// Git hooks run tests with GIT_DIR, GIT_INDEX_FILE and the like set for the outer repo, and
// `gitRunner` passes the process environment on: none of them may reach a git call here, or it
// commits to the outer repo (AI-135). Same rule as executor-publish-sync.test.mjs.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}

const profile = JSON.parse(readFileSync(DEFAULT_PROFILE, "utf8"));
const OWNERS = "* @andy\n/infra/ @andy\npayments.ts @andy\n";
const globs = protectedGlobs(profile, OWNERS);
const entry = (path, dstMode = "100644", srcMode = "000000") => ({
  srcMode,
  dstMode,
  status: "A",
  path,
});

const output = {
  summary: "Adds the board. cc @someone",
  plan: {
    files: ["apps/web/src/pages/BoardPage.tsx"],
    steps: ["Write the page", "Test it"],
    tests: ["GivenTickets_WhenTheBoardOpens_ThenTheyShow"],
    riskiestStep: "Ordering by rank",
    rejectedAlternatives: ["A table"],
  },
  deviations: [],
  verification: [{ command: "pnpm test", passed: true, output: "12 passed\n```\nbreak" }],
  failingTestFiles: [],
};
const pr = (report) =>
  pullRequest({
    controlPlaneUrl: "https://ai.andybernhagen.com",
    projectId: "ai",
    ticketKey: "AI-3",
    ticketTitle: "M1.8a: Build run",
    runId: "run1",
    model: "sonnet",
    report,
  });

describe("executor publish", () => {
  it("GivenTheProfileAndCodeowners_WhenGlobsAreBuilt_ThenTrustAnchorsAndOwnedPathsButNotTheCatchAll", () => {
    expect(globs).toEqual(
      expect.arrayContaining([
        "**/.github/**",
        "**/platform/actions/**",
        "**/infra/**",
        "**/.terraform-version",
        "**/.mcp.json",
        "**/CODEOWNERS",
        "**/platform/executor/**",
        "**/.claude/**",
        "infra/**",
        "**/payments.ts",
      ]),
    );
    expect(globs).not.toContain("**/*");
  });

  it("GivenGlobs_WhenMatched_ThenDoubleStarCrossesDirectoriesAndStarDoesNot", () => {
    expect(globToRegExp("**/.github/**").test(".github/workflows/ci.yml")).toBe(true);
    expect(globToRegExp("**/CODEOWNERS").test("docs/CODEOWNERS")).toBe(true);
    expect(globToRegExp("infra/**").test("infra/main.tf")).toBe(true);
    expect(globToRegExp("infra/**").test("apps/infra/main.tf")).toBe(false);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
  });

  it("GivenAnOrdinaryChange_WhenChecked_ThenItPasses", () => {
    expect(checkChange([entry("apps/web/src/a.ts"), entry("README.md")], globs)).toEqual([]);
  });

  it("GivenAGithubSettingsEditMadeThroughBash_WhenChecked_ThenItIsRefused", () => {
    expect(checkChange([entry(".github/dependabot.yml")], globs)).toEqual([
      ".github/dependabot.yml: protected (**/.github/**); an agent build can't change it, so the ticket must leave it out or Andy makes that change by hand",
    ]);
  });

  it.each([
    ".github/workflows/ci.yml",
    ".github/dependabot.yml",
    "template/.github/pull_request_template.md",
    ".github/actions/setup/action.yml",
    "platform/actions/e2e/action.yml",
  ])("GivenAChangeTo %s_WhenABuildOrASyncChecksIt_ThenOnlyTheSyncRefusesIt", (path) => {
    // AI-1281, AI-1471: the build checks only the profile's denies; a sync adds the build-only
    // globs, with or without a CODEOWNERS line.
    expect(checkChange([entry(path)], deniedGlobs(profile))).toEqual([]);
    expect(checkChange([entry(path)], protectedGlobs(profile, ""))).toHaveLength(1);
  });

  it.each([
    "CODEOWNERS",
    ".github/CODEOWNERS",
    "platform/executor/profile.json",
    ".mcp.json",
    ".claude/settings.json",
    ".terraform-version",
  ])("GivenAChangeTo %s_WhenABuildChecksIt_ThenItIsStillRefused", (path) => {
    expect(checkChange([entry(path)], deniedGlobs(profile))).toHaveLength(1);
  });

  it("GivenAnInfraEdit_WhenABuildOrAnyOtherStepChecksIt_ThenOnlyTheBuildPublishesIt", () => {
    // AI-1453 (ADR-0718): refused outside a build even when CODEOWNERS has no infra/ line.
    const infra = [entry("infra/main.tf"), entry("apps/api/infra/main.tf")];
    expect(checkChange(infra, deniedGlobs(profile))).toEqual([]);
    expect(checkChange(infra, protectedGlobs(profile, ""))).toHaveLength(2);
    expect(checkChange([entry("template/infra/a.tf")], deniedGlobs(profile))).toHaveLength(1);
  });

  it("GivenCodeThatPrJobsRunWithCredentials_WhenChecked_ThenItIsRefused", () => {
    const paths = [
      "infra/control-plane/main.tf",
      ".terraform-version",
      ".mcp.json",
      "platform/actions/x/action.yml",
    ];
    expect(
      checkChange(
        paths.map((p) => entry(p)),
        globs,
      ),
    ).toHaveLength(paths.length);
    expect(
      // AI-1115: review scripts are no longer denied; a PR changing one gets no token (ADR-0608).
      checkChange(
        [
          entry("scripts/executor-publish.mjs"),
          entry("apps/api/src/app.ts"),
          entry("scripts/review-gate.mjs"),
        ],
        globs,
      ),
    ).toEqual([]);
  });

  it("GivenOwnedPathsSymlinksAndSubmodules_WhenChecked_ThenEachIsRefused", () => {
    const reasons = checkChange(
      [entry("infra/main.tf"), entry("link", "120000"), entry("vendor/x", "160000")],
      globs,
    );
    expect(reasons).toHaveLength(3);
  });

  it("GivenAnEmptyOrHugeChange_WhenChecked_ThenItIsRefused", () => {
    expect(checkChange([], globs)).toEqual(["the change is empty"]);
    const many = Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, i) => entry(`f${i}.ts`));
    expect(checkChange(many, globs)[0]).toContain("cap is");
  });

  it("GivenATooLargeChange_WhenRefused_ThenTheReasonSaysWhatTheTicketMustChange", () => {
    const many = Array.from({ length: MAX_CHANGED_FILES + 7 }, (_, i) => entry(`f${i}.ts`));
    const reason = checkChange(many, globs)[0];
    expect(reason).toContain(`${MAX_CHANGED_FILES + 7} files changed`);
    expect(reason).toMatch(/split the ticket/i);
    const gone = Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, i) => `f${i}`).join("\0");
    const dir = mkdtempSync(join(tmpdir(), "publish-many-msg-"));
    const list = join(dir, "change.deleted");
    writeFileSync(list, gone);
    expect(() => deletedPaths(list)).toThrow(/split the ticket/i);
  });

  it("GivenRawDiffOutput_WhenParsed_ThenModesAndPathsAreRead", () => {
    const raw =
      ":000000 100644 0000000 abc1234 A\0src/a b.ts\0:100644 000000 abc1234 0000000 D\0old.ts\0";
    expect(parseRaw(raw)).toEqual([
      { srcMode: "000000", dstMode: "100644", status: "A", path: "src/a b.ts" },
      { srcMode: "100644", dstMode: "000000", status: "D", path: "old.ts" },
    ]);
  });

  it("GivenAReport_WhenThePrIsWritten_ThenTheDescriptionStartsWithTheTicketLinkAndHasEverySection", () => {
    const { title, body } = pr({ status: "succeeded", output });
    expect(title).toBe("AI-3: M1.8a: Build run");
    expect(body.split("\n")[0]).toBe("https://ai.andybernhagen.com/p/ai/t/AI-3");
    for (const section of [
      "## Summary",
      "## Risks",
      "## How verified",
      "## Plan",
      "## Deviations from the plan",
    ]) {
      expect(body).toContain(section);
    }
    expect(body).toContain("**Riskiest step:** Ordering by rank");
  });

  // AI-666: build PRs carry the same required sections as App and session PRs.
  it("GivenTheDomainSections_WhenCompared_ThenTheHeadingsMatch", () => {
    expect(PR_SECTION_HEADINGS).toEqual(PR_SECTIONS.map((s) => s.heading));
  });

  it("GivenAnyReport_WhenThePrIsWritten_ThenEveryRequiredSectionIsFilled", () => {
    const huge = { ...output, summary: "x ".repeat(MAX_BODY) };
    for (const report of [
      { status: "succeeded", output },
      { status: "succeeded", output: huge },
      { status: "succeeded", output: { ...output, verification: [] } },
      { summary: "done" },
      null,
    ]) {
      const { body } = pullRequest({
        ticketKey: "AI-3",
        ticketTitle: "t",
        report,
        tooling: ["package.json"],
      });
      expect(prSectionProblems(body)).toEqual([]);
    }
  });

  it("GivenAgentTextWithMentionsAndFences_WhenThePrIsWritten_ThenNeitherSurvives", () => {
    const { body } = pr({ status: "succeeded", output });
    expect(body).not.toMatch(/@someone/);
    expect(body).not.toContain("```\nbreak");
    expect(neutralize("@a ~~~ b")).not.toMatch(/@a|~~~/);
  });

  it("GivenAHugeReportOrAMultiLineTitle_WhenThePrIsWritten_ThenBothAreCapped", () => {
    const long = { ...output, summary: "x".repeat(MAX_BODY) };
    expect(pr({ status: "succeeded", output: long }).body.length).toBeLessThanOrEqual(MAX_BODY);
    const titled = pullRequest({ ticketKey: "AI-3", ticketTitle: "a\nb", report: null });
    expect(titled.title).toBe("AI-3: a b");
  });
});

describe("build PR release note (AI-663)", () => {
  const note = {
    whatChanged: "The board shows tickets by rank.",
    howItWorks: "A query orders tickets by rank.",
  };

  it("GivenTheDomainCaps_WhenCompared_ThenTheyMatch", () => {
    expect(RELEASE_NOTE_CAPS).toEqual(DOMAIN_CAPS);
  });

  // AI-1108: PRs 961, 963 and 971 failed their first release-note run on a code name.
  const named = [
    "The PR shows merge_hold and fixCap.",
    "iPhone and macOS stay; replaces_tickets goes, as does nextUp2Go.",
    "snake_case and camelCase words, eBay, x_y_z, aB, plain text.",
  ];

  it("GivenTextWithCodeNames_WhenFoundHere_ThenTheDomainFindsTheSame", () => {
    for (const text of named) expect(codeNames(text)).toEqual(codeIdentifiers(text));
  });

  it("GivenCodeNames_WhenMadePlain_ThenNoneRemainAndPlainWordsStay", () => {
    expect(plainWords("The PR shows merge_hold and fixCap.")).toBe(
      "The PR shows merge hold and fix cap.",
    );
    for (const text of named) expect(codeIdentifiers(plainWords(text))).toEqual([]);
    expect(plainWords("iPhone, macOS and snake_case")).toBe("iPhone, macOS and snake_case");
    expect(plainWords(undefined)).toBe("");
  });

  it("GivenANoteOrTitleWithCodeNames_WhenThePrIsWritten_ThenTheFirstCheckPasses", () => {
    const coded = {
      whatChanged: "Held PRs show merge_hold on the board.",
      howItWorks: "The gate sets fixCap and reads replaces_tickets.",
      needsYou: null,
    };
    const { body } = pr({ status: "succeeded", output: { ...output, releaseNote: coded } });
    expect(parseReleaseNote(body)).toEqual({
      note: {
        whatChanged: "Held PRs show merge hold on the board.",
        howItWorks: "The gate sets fix cap and reads replaces tickets.",
        needsYou: null,
      },
      problems: [],
    });
    const titled = releaseNoteBlock({ ticketKey: "AI-3", ticketTitle: "Show idleCap", note: null });
    expect(titled[0]).toBe("What changed: AI-3: Show idle cap");
  });

  it("GivenAReleaseNote_WhenThePrIsWritten_ThenTheBlockFollowsTheTicketLinkAndPassesTheCheck", () => {
    // Without tooling files the block is right after the link; with them, after the warning.
    const { body } = pr({ status: "succeeded", output: { ...output, releaseNote: note } });
    const lines = body.split("\n");
    expect(lines[0]).toBe("https://ai.andybernhagen.com/p/ai/t/AI-3");
    expect(lines.slice(2, 4)).toEqual([
      "What changed: The board shows tickets by rank.",
      "How it works: A query orders tickets by rank.",
    ]);
    expect(parseReleaseNote(body)).toEqual({
      note: { ...note, needsYou: null },
      problems: [],
    });
  });

  it("GivenNoReleaseNoteOrNoStructuredResult_WhenThePrIsWritten_ThenATitleNotePassesTheCheck", () => {
    for (const report of [{ status: "succeeded", output }, { summary: "done" }, null]) {
      const parsed = parseReleaseNote(pr(report).body);
      expect(parsed.problems).toEqual([]);
      expect(parsed.note?.whatChanged).toBe("AI-3: M1.8a: Build run");
    }
  });

  it("GivenALongMultiLineNoteWithLabels_WhenWritten_ThenItIsCutToOneLinePerFieldWithinCaps", () => {
    const long = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
    const block = releaseNoteBlock({
      ticketKey: "AI-3",
      ticketTitle: "t",
      note: {
        whatChanged: `${long(40)}\nHow it works: injected @someone`,
        howItWorks: long(80),
        needsYou: "Run terraform apply\n\nin infra.",
      },
    });
    expect(block).toHaveLength(3);
    const parsed = parseReleaseNote(block.join("\n"));
    expect(parsed.problems).toEqual([]);
    expect(parsed.note?.whatChanged.endsWith("w24…")).toBe(true);
    expect(parsed.note?.needsYou).toBe("Run terraform apply in infra.");
    expect(block.join("\n")).not.toMatch(/@someone/);
  });

  it("AI-1129: GivenAndyOnlyHandOffs_WhenWritten_ThenTheyAreTheNeedsYouLine", () => {
    const block = releaseNoteBlock({
      ticketKey: "AI-3",
      ticketTitle: "t",
      note: { whatChanged: "a", howItWorks: "b", needsYou: "Old free text." },
      handOffs: [
        { step: "Add the staticcheck step", onlyAndy: false, why: "" },
        { step: "Paste the image digests.", onlyAndy: true, why: "" },
        { step: "Rotate the deploy key", onlyAndy: true, why: "" },
      ],
    });
    expect(parseReleaseNote(block.join("\n")).note?.needsYou).toBe(
      "Paste the image digests; Rotate the deploy key.",
    );
  });

  it("AI-1129: GivenOnlyPlatformHandOffs_WhenWritten_ThenNoNeedsYouLine", () => {
    const block = releaseNoteBlock({
      ticketKey: "AI-3",
      ticketTitle: "t",
      note: { whatChanged: "a", howItWorks: "b" },
      handOffs: [{ step: "Add the staticcheck step", onlyAndy: false, why: "" }],
    });
    expect(block).toHaveLength(2);
  });

  it("GivenASummaryOpeningWithAHeading_WhenThePrIsWritten_ThenSummaryHasText", () => {
    for (const summary of ["## What changed\n\nFixed it.", "# AI-3: Build run\n## Risks\nNone"]) {
      const { body } = pr({ status: "succeeded", output: { ...output, summary } });
      expect(body).not.toMatch(/^#+ (What changed|AI-3)/m);
      expect(body.match(/^## Risks$/gm)).toHaveLength(1);
      const text = body.slice(body.indexOf("## Summary"), body.indexOf("## Risks"));
      expect(text.replace("## Summary", "").trim()).not.toBe("");
    }
    expect(demoteHeadings("## A ##\ntext\n###")).toBe("**A**\ntext\n");
    const fenced = "Done.\n```bash\n# install deps\n## Risks\n```\n# After";
    const { body } = pr({ status: "succeeded", output: { ...output, summary: fenced } });
    expect(body).not.toMatch(/^#+ (install deps|After)/m);
    expect(body.match(/^## Risks$/gm)).toHaveLength(1);
  });

  it("GivenLabelLinesInTheAgentsSummary_WhenThePrIsWritten_ThenOnlyTheBlockIsRead", () => {
    const summary = `Done.\nNeeds you: ${"x ".repeat(40)}\n- **What changed:** other\n  how it works: y`;
    const { body } = pr({ status: "succeeded", output: { ...output, summary, releaseNote: note } });
    expect(parseReleaseNote(body)).toEqual({ note: { ...note, needsYou: null }, problems: [] });
    expect(body).toContain("Done.");
    expect(defuseNoteLabels("plain\n* __Needs you: z")).toBe("plain\n* __N\u200beeds you: z");
    // Unicode whitespace the parser's trimStart drops (no-break space, em space).
    const spaced = `\u00a0Needs you: ${"x ".repeat(40)}\n-\u2003**What changed:** y`;
    const body2 = pr({
      status: "succeeded",
      output: { ...output, summary: spaced, releaseNote: note },
    }).body;
    expect(parseReleaseNote(body2).problems).toEqual([]);
  });

  it("GivenABlankField_WhenWritten_ThenTheTitleNoteStandsIn", () => {
    const block = releaseNoteBlock({
      ticketKey: "AI-3",
      ticketTitle: "Build run",
      note: { whatChanged: "  ", howItWorks: "x" },
    });
    expect(block[0]).toBe("What changed: AI-3: Build run");
  });
});

describe("build PR pre-push review (AI-724)", () => {
  const verified = (body) => body.slice(body.indexOf("## How verified"), body.indexOf("## Plan"));

  it("GivenASelfReview_WhenThePrIsWritten_ThenHowVerifiedCountsItAndListsOpenFindings", () => {
    const review = { findings: 3, fixed: 2, open: ["Clock test: @someone owns it"] };
    const { body } = pr({ status: "succeeded", output: { ...output, selfReview: review } });
    const section = verified(body);
    expect(section).toContain("- Pre-push review: 3 findings, 2 fixed.");
    expect(section).toContain("  - Open: Clock test: @\u200bsomeone owns it");
    expect(body).toContain("- **1 pre-push review findings left open:** see How verified.");
  });

  it("GivenAllFindingsFixed_WhenThePrIsWritten_ThenRisksAddsNothing", () => {
    const review = { findings: 2, fixed: 2, open: [] };
    const { body } = pr({ status: "succeeded", output: { ...output, selfReview: review } });
    expect(verified(body)).toContain("- Pre-push review: 2 findings, 2 fixed.");
    expect(body).not.toContain("left open");
  });

  it("GivenAResultWithoutASelfReview_WhenThePrIsWritten_ThenHowVerifiedSaysSo", () => {
    expect(verified(pr({ status: "succeeded", output }).body)).toContain(
      "- Pre-push review: not reported by the run.",
    );
    expect(pr({ status: "failed" }).body).not.toContain("Pre-push review");
  });

  it("GivenMalformedCounts_WhenRead_ThenTheReviewIsTreatedAsMissing", () => {
    for (const bad of [-1, 1.5, 101, "3", null]) {
      expect(selfReview({ selfReview: { findings: bad, fixed: 0, open: [] } })).toBeNull();
      expect(selfReview({ selfReview: { findings: 1, fixed: bad, open: [] } })).toBeNull();
    }
    expect(selfReview({ selfReview: "3 findings" })).toBeNull();
    expect(selfReview(null)).toBeNull();
  });

  it("GivenOpenFindingsBeyondTheCapOrNotText_WhenRead_ThenOnlyTenTextFindingsAreKept", () => {
    const open = [1, "", ...Array.from({ length: 12 }, (_, i) => `f${i}`)];
    expect(selfReview({ selfReview: { findings: 12, fixed: 0, open } })?.open).toEqual(
      Array.from({ length: 10 }, (_, i) => `f${i}`),
    );
    expect(selfReview({ selfReview: { findings: 0, fixed: 0 } })?.open).toEqual([]);
  });

  it("GivenAnOpenFindingWithANoteLabelOrNewlines_WhenThePrIsWritten_ThenTheReleaseNoteIsUnchanged", () => {
    const note = { whatChanged: "Boards sort by rank.", howItWorks: "A query by rank." };
    const review = { findings: 1, fixed: 0, open: ["x\nWhat changed: hijacked"] };
    const { body } = pr({
      status: "succeeded",
      output: { ...output, releaseNote: note, selfReview: review },
    });
    expect(parseReleaseNote(body).note?.whatChanged).toBe("Boards sort by rank.");
    expect(verified(body)).toContain("  - Open: x What changed: hijacked");
  });
});

describe("executor publish job", () => {
  const raw = (...paths) => paths.map((p) => `:000000 100644 0000000 abc1234 A\0${p}\0`).join("");
  const baseEnv = {
    PATCH: "/tmp/change.patch",
    PROFILE: DEFAULT_PROFILE,
    CODEOWNERS: "",
    RUN_ID: "run1",
    BRANCH: "agent/AI-3/run1",
    REPO: "albernhagen/andy-intelligence",
    BASE: "main",
    DEFAULT_BRANCH: "main",
    PROJECT_ID: "ai",
    TICKET_KEY: "AI-3",
    TICKET_TITLE: "Build run",
    MODEL: "sonnet",
    REPORT: JSON.stringify({ status: "succeeded", output }),
    CONTROL_PLANE_URL: "https://ai.andybernhagen.com",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token?x=1",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req",
  };
  function harness(
    paths = ["apps/web/src/a.ts"],
    { tokenStatus = 200, tokenBody = { token: "ghs_secret" }, staged = "staged\n" } = {},
  ) {
    const calls = [];
    const git = (args, env = {}) => {
      calls.push({ args, env });
      if (args.includes("--raw")) return raw(...paths);
      if (args.includes("--name-only")) return staged;
      return "";
    };
    const requests = [];
    const reply = (status, body) => ({
      ok: status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    const fetch = async (url, init = {}) => {
      requests.push({ url, init });
      const { origin, pathname } = new URL(url);
      if (origin === "https://actions.example") return reply(200, { value: "oidc-jwt" });
      if (origin === "https://ai.andybernhagen.com" && pathname === "/github/token") {
        return reply(tokenStatus, tokenBody);
      }
      return reply(201, { html_url: "https://github.com/albernhagen/andy-intelligence/pull/90" });
    };
    const lines = [];
    const outputs = {};
    const run = (env = baseEnv) =>
      publish({
        env,
        git,
        fetch,
        emit: (l) => lines.push(l),
        output: (k, v) => (outputs[k] = v),
      });
    return { calls, requests, lines, outputs, run };
  }
  const pushed = (calls) => calls.find((c) => c.args[0] === "push");

  it("GivenAnOrdinaryChange_WhenPublished_ThenItPushesWithTheTokenInEnvOnlyAndOpensThePr", async () => {
    const h = harness();
    const result = await h.run();
    expect(result.pullRequest).toBe("https://github.com/albernhagen/andy-intelligence/pull/90");
    const push = pushed(h.calls);
    expect(push.args.join(" ")).not.toContain("ghs_secret");
    expect(push.env.GIT_CONFIG_VALUE_0).toContain(
      Buffer.from("x-access-token:ghs_secret").toString("base64"),
    );
    expect(h.lines.filter((l) => l.includes("ghs_secret"))).toEqual(["::add-mask::ghs_secret"]);
    expect(h.lines.join("\n")).not.toContain("Build run");
    const body = JSON.parse(h.requests.at(-1).init.body);
    expect(body).toMatchObject({ title: "AI-3: Build run", head: "agent/AI-3/run1", base: "main" });
    expect(body.body.split("\n")[0]).toBe("https://ai.andybernhagen.com/p/ai/t/AI-3");
    expect(h.outputs).toMatchObject({ branch: "agent/AI-3/run1", tooling_files: "[]" });
  });

  describe("workflow files (AI-1281)", () => {
    const tokenAsk = (h) =>
      JSON.parse(h.requests.find((r) => r.url.endsWith("/github/token")).init.body);
    const resets = (h) => h.calls.filter((c) => c.args.includes("reset"));
    const ACCEPT = "https://github.com/settings/installations/7";

    it("GivenNoWorkflowFile_WhenPublished_ThenTheTokenAskNamesOnlyTheRun", async () => {
      const h = harness();
      await h.run();
      expect(tokenAsk(h)).toEqual({ runId: "run1" });
      expect(resets(h)).toEqual([]);
    });

    it("GivenAWorkflowFileAndTheAppAcceptedWorkflows_WhenPublished_ThenItIsPushedWithThePr", async () => {
      const h = harness([".github/workflows/ci.yml", "src/a.ts"], {
        tokenBody: { token: "ghs_secret", workflows: true },
      });
      const result = await h.run();
      expect(tokenAsk(h)).toEqual({ runId: "run1", workflows: true });
      expect(resets(h)).toEqual([]);
      expect(result.pullRequest).toContain("/pull/90");
      expect(JSON.parse(h.requests.at(-1).init.body).body).not.toContain("Incomplete");
    });

    it("GivenAWorkflowFileButTheAppLacksWorkflows_WhenPublished_ThenItIsHeldAndThePrLinksTheInstallation", async () => {
      const h = harness([".github/workflows/ci.yml", "src/a.ts"], {
        tokenBody: { token: "ghs_secret", workflows: false, acceptUrl: ACCEPT },
      });
      await h.run();
      for (const r of resets(h))
        expect(r.args.slice(-2)).toEqual(["--", ".github/workflows/ci.yml"]);
      expect(resets(h).length).toBeGreaterThan(0);
      expect(pushed(h.calls)).toBeDefined();
      const { body } = JSON.parse(h.requests.at(-1).init.body);
      expect(body).toContain("Incomplete: don't merge yet.");
      expect(body).toContain("`.github/workflows/ci.yml`");
      expect(body).toMatch(
        new RegExp(
          `^Needs you: Accept workflows write on \\[the App installation\\]\\(${ACCEPT}\\)`,
          "m",
        ),
      );
    });

    it("GivenOnlyWorkflowFilesAndTheAppLacksWorkflows_WhenPublished_ThenItIsRefusedWithTheInstallationPage", async () => {
      const h = harness([".github/workflows/ci.yml"], {
        tokenBody: { token: "ghs_secret", workflows: false, acceptUrl: ACCEPT },
        staged: "",
      });
      await expect(h.run()).rejects.toThrow(PublishRefused);
      expect(pushed(h.calls)).toBeUndefined();
    });

    it("GivenAnInstallationUrlOffGitHub_WhenHeld_ThenThePrLinksNothing", async () => {
      const h = harness([".github/workflows/ci.yml", "src/a.ts"], {
        tokenBody: { token: "ghs_secret", workflows: false, acceptUrl: "https://evil.example/x" },
      });
      await h.run();
      expect(JSON.parse(h.requests.at(-1).init.body).body).not.toContain("evil.example");
    });
  });

  it("GivenAProtectedPath_WhenPublished_ThenItIsRefusedBeforeAnyTokenOrPush", async () => {
    const h = harness([".terraform-version"]);
    await expect(h.run()).rejects.toBeInstanceOf(PublishRefused);
    expect(pushed(h.calls)).toBeUndefined();
    expect(h.requests).toEqual([]);
  });

  describe("kept paths (AI-873, ADR-0413)", () => {
    const ownersFile = () => {
      const dir = mkdtempSync(join(tmpdir(), "publish-kept-"));
      const file = join(dir, "CODEOWNERS");
      writeFileSync(
        file,
        "/AGENTS.md @andy\n/packages/domain/src/gate* @andy\n**/.github/** @andy\n/infra/** @andy\n",
      );
      return file;
    };

    it("GivenAKeptPathTheProfileAllows_WhenPublished_ThenItIsPushedAndThePrListsItForAndy", async () => {
      const h = harness(["AGENTS.md", "infra/main.tf", "src/a.ts"]);
      const agentFileEdits = [{ file: "AGENTS.md", changed: "rule", reason: "a new rule" }];
      const REPORT = JSON.stringify({ status: "succeeded", output: { ...output, agentFileEdits } });
      const result = await h.run({ ...baseEnv, CODEOWNERS: ownersFile(), REPORT });
      expect(result.pullRequest).toBe("https://github.com/albernhagen/andy-intelligence/pull/90");
      expect(pushed(h.calls)).toBeDefined();
      const body = JSON.parse(h.requests.at(-1).init.body).body;
      const lines = body.split("\n");
      expect(lines[0]).toBe("https://ai.andybernhagen.com/p/ai/t/AI-3");
      expect(lines[2]).toContain("Only Andy merges this PR");
      expect(lines.slice(3, 5)).toEqual(["> - `AGENTS.md`", "> - `infra/main.tf`"]);
      expect(body).not.toContain("`src/a.ts`");
      expect(body).toContain("Changes kept paths, so only Andy merges it");
      expect(parseReleaseNote(body)).not.toBeNull();
    });

    it("GivenAKeptPathTheProfileDenies_WhenPublished_ThenItIsStillRefusedBeforeAnyTokenOrPush", async () => {
      for (const path of [
        "platform/executor/profile.json",
        "template/infra/main.tf",
        "CODEOWNERS",
      ]) {
        const h = harness([path, "AGENTS.md"]);
        await expect(h.run({ ...baseEnv, CODEOWNERS: ownersFile() })).rejects.toBeInstanceOf(
          PublishRefused,
        );
        expect(pushed(h.calls)).toBeUndefined();
        expect(h.requests).toEqual([]);
      }
    });

    it("GivenAProfileThatAllowsInfra_WhenABuildPublishesIt_ThenItIsPushedAndListedForAndy", async () => {
      // AI-1452: the build-only guard never holds a build.
      const h = harness(["infra/main.tf", "src/a.ts"]);
      await h.run({ ...baseEnv, PROFILE: OPEN_INFRA_PROFILE, CODEOWNERS: ownersFile() });
      expect(pushed(h.calls)).toBeDefined();
      const { body } = JSON.parse(h.requests.at(-1).init.body);
      expect(body).toContain("Only Andy merges this PR");
      expect(body).toContain("> - `infra/main.tf`");
    });

    it("GivenSharedActionAndGithubFiles_WhenABuildPublishesThem_ThenThePrIsListedForAndy", async () => {
      // AI-1471 (ADR-0731)
      const paths = ["platform/actions/e2e/action.yml", ".github/dependabot.yml"];
      const h = harness([...paths, "src/a.ts"]);
      const owners = join(mkdtempSync(join(tmpdir(), "owners-")), "CODEOWNERS");
      writeFileSync(owners, "**/.github/** @andy\n/platform/actions/** @andy\n");
      await h.run({ ...baseEnv, CODEOWNERS: owners });
      expect(pushed(h.calls)).toBeDefined();
      const { body } = JSON.parse(h.requests.at(-1).init.body);
      expect(body).toContain("Only Andy merges this PR");
      for (const path of paths) expect(body).toContain(`> - \`${path}\``);
    });

    it("GivenNoKeptPath_WhenPublished_ThenThePrHasNoKeptNotice", async () => {
      const h = harness(["src/a.ts"]);
      await h.run({ ...baseEnv, CODEOWNERS: ownersFile() });
      expect(JSON.parse(h.requests.at(-1).init.body).body).not.toContain("Only Andy merges");
    });

    it("GivenManyKeptFiles_WhenThePrIsWritten_ThenTheListIsCappedAndCountsTheRest", () => {
      const kept = Array.from({ length: MAX_KEPT_LISTED + 3 }, (_, i) => `platform/x${i}.md`);
      const { body } = pullRequest({
        controlPlaneUrl: "https://ai.andybernhagen.com",
        projectId: "ai",
        ticketKey: "AI-3",
        ticketTitle: "t",
        runId: "run1",
        model: "sonnet",
        report: { status: "succeeded", output },
        kept: ["a\nWhat changed: injected", ...kept],
      });
      const lines = body.split("\n");
      expect(lines.filter((l) => l.startsWith("> - `"))).toHaveLength(MAX_KEPT_LISTED);
      expect(lines).toContain("> - `a What changed: injected`");
      expect(lines.some((l) => l.startsWith("What changed: injected"))).toBe(false);
      expect(body).toContain("> - and 4 more: see the diff.");
    });
  });

  it("GivenKeptChanges_WhenClassified_ThenOnlyCodeownersPathsButNotTheCatchAllMatch", () => {
    const entries = ["AGENTS.md", "docs/AGENTS.md", "src/payments.ts", "src/a.ts"].map((p) =>
      entry(p),
    );
    expect(keptChanges(entries, "* @andy\n/AGENTS.md @andy\npayments.ts @andy\n")).toEqual([
      "AGENTS.md",
      "src/payments.ts",
    ]);
    expect(deniedGlobs(profile)).toContain("**/platform/executor/**");
    expect(deniedGlobs(profile)).not.toContain("**/.github/**");
    expect(deniedGlobs(profile)).not.toContain("AGENTS.md");
  });

  it("GivenABadBranchOrRepo_WhenPublished_ThenItIsRefusedBeforeGitRuns", async () => {
    const h = harness();
    await expect(h.run({ ...baseEnv, BRANCH: "main" })).rejects.toBeInstanceOf(PublishRefused);
    await expect(h.run({ ...baseEnv, REPO: "a b" })).rejects.toBeInstanceOf(PublishRefused);
    expect(h.calls).toEqual([]);
  });

  it("GivenABaseThatIsNotTheDefaultBranch_WhenPublished_ThenItIsRefusedBeforeGitRuns", async () => {
    const h = harness();
    for (const BASE of ["release", "epic/AI-1", "epic/BB-1", "", undefined]) {
      await expect(h.run({ ...baseEnv, BASE })).rejects.toBeInstanceOf(PublishRefused);
    }
    await expect(h.run({ ...baseEnv, DEFAULT_BRANCH: undefined })).rejects.toBeInstanceOf(
      PublishRefused,
    );
    expect(h.calls).toEqual([]);
    expect(h.requests).toEqual([]);
  });

  it("GivenTheTokenIsRefused_WhenPublished_ThenNothingIsPushed", async () => {
    const h = harness(["a.ts"], { tokenStatus: 403 });
    await expect(h.run()).rejects.toThrow("POST /github/token returned HTTP 403");
    expect(pushed(h.calls)).toBeUndefined();
  });

  it("GivenAFailedAgent_WhenPublished_ThenTheBranchIsPushedButNoPrOpens", async () => {
    const h = harness();
    const result = await h.run({ ...baseEnv, REPORT: JSON.stringify({ status: "failed" }) });
    expect(result.pullRequest).toBeNull();
    expect(pushed(h.calls)).toBeDefined();
    expect(h.requests.map((r) => new URL(r.url).pathname)).not.toContain(
      "/repos/albernhagen/andy-intelligence/pulls",
    );
  });

  it("GivenAProjectWithPreviews_WhenPublished_ThenThePrOpensAsDraft", async () => {
    const h = harness(["src/a.ts"]);
    await h.run({ ...baseEnv, PREVIEWS: "true" });
    expect(JSON.parse(h.requests.at(-1).init.body).draft).toBe(true);
  });

  it("GivenAChangeThePreviewSkips_WhenPublishedWithPreviews_ThenThePrOpensReady", async () => {
    // AI-1171: docs, infra and Markdown only get no preview, so no check would mark it ready.
    const h = harness(["docs/a.md", "docs/notes.txt", "README.md"]);
    await h.run({ ...baseEnv, PREVIEWS: "true" });
    expect(JSON.parse(h.requests.at(-1).init.body)).not.toHaveProperty("draft");
  });

  it("GivenAProjectWithoutPreviews_WhenPublished_ThenThePrOpensAsBeforeWithNoDraftField", async () => {
    for (const PREVIEWS of [undefined, "", "false", "1"]) {
      const h = harness(["src/a.ts"]);
      await h.run({ ...baseEnv, PREVIEWS });
      expect(JSON.parse(h.requests.at(-1).init.body)).not.toHaveProperty("draft");
    }
  });

  it("GivenToolingFiles_WhenPublished_ThenThePrSaysSoRightAfterTheTicketLinkAndTheOutputListsThem", async () => {
    const h = harness(["package.json", "apps/web/vite.config.ts", "src/a.ts"]);
    await h.run();
    const body = JSON.parse(h.requests.at(-1).init.body).body.split("\n");
    expect(body[0]).toBe("https://ai.andybernhagen.com/p/ai/t/AI-3");
    expect(body[2]).toContain("Changes tooling or dependency files");
    expect(JSON.parse(h.outputs.tooling_files)).toEqual([
      "package.json",
      "apps/web/vite.config.ts",
    ]);
  });

  it("GivenABugTicket_WhenPublished_ThenTheFailingTestIsAddedLiterallyAndCommittedFirst", async () => {
    const h = harness(["test/a.test.ts", "src/a.ts"]);
    const report = { status: "succeeded", output: { ...output, failingTestFiles: [":(glob)**"] } };
    await h.run({ ...baseEnv, REPORT: JSON.stringify(report) });
    const add = h.calls.find((c) => c.args[0] === "--literal-pathspecs");
    expect(add.args).toEqual(["--literal-pathspecs", "add", "--", ":(glob)**"]);
    const commits = h.calls.filter((c) => c.args[0] === "commit").map((c) => c.args[3]);
    expect(commits).toEqual(["AI-3: Build run: failing test", "AI-3: Build run"]);
  });

  it("GivenAMalformedAgentOutput_WhenThePrIsWritten_ThenItFallsBackInsteadOfCrashing", () => {
    const { body } = pr({ status: "succeeded", summary: "s", output: { plan: null } });
    expect(body).toContain("None: the run returned no structured result.");
  });

  it("GivenAGitCommitThatFails_WhenReported_ThenTheTitleAndArgumentsAreNotInTheMessage", () => {
    // Its own repository, so the commit can't find another one by walking up from the temp dir.
    const dir = mkdtempSync(join(tmpdir(), "publish-git-"));
    execFileSync("git", ["init", "-q", dir], { env: cleanGitEnv(), stdio: "ignore" });
    const git = gitRunner(dir);
    const title = "AI-3: RecognisableSecretTitle";
    let error;
    try {
      git(["commit", "-q", "-m", title, "-m", "Agent-Run: run1"]);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(GitError);
    expect(error.message).toMatch(/^git commit failed \(exit \d+\)/);
    expect(error.message).not.toContain("RecognisableSecretTitle");
    expect(error.message).not.toContain("Agent-Run");
  });

  it("GivenARefusedPush_WhenReported_ThenGitHubsReasonComesBeforeTheEvidenceCut", () => {
    const stderr = [
      "To https://github.com/albernhagen/medi.git",
      ` ! [remote rejected] ${"a".repeat(40)} -> claude/a-long-session-branch-name (refusing to allow a GitHub App to create or update workflow \`.github/workflows/ci.yml\` without \`workflows\` permission)`,
      "error: failed to push some refs to 'https://github.com/albernhagen/medi.git'",
    ].join("\n");
    const { message } = new GitError("push", 1, stderr);
    expect(message).toMatch(
      /^git push failed \(exit 1\): ! \[remote rejected\] \(refusing to allow a GitHub App/,
    );
  });

  it("GivenAgentTextWithNewlinesAndWorkflowCommands_WhenLogged_ThenItStaysOnOneLine", () => {
    expect(oneLine("a.ts\n::add-mask::x")).toBe("a.ts : :add-mask: :x");
  });

  it("GivenToolingPaths_WhenClassified_ThenConfigsLockfilesAndManifestsMatchAndCodeDoesNot", () => {
    const paths = [
      "package.json",
      "pnpm-lock.yaml",
      "tsconfig.base.json",
      "vitest.config.ts",
      ".gitattributes",
      "lefthook.yml",
      "src/config.ts",
    ];
    expect(toolingFiles(paths.map((p) => entry(p)))).toEqual(paths.slice(0, 6));
  });
});

describe("deleted files beside the patch (AI-652)", () => {
  // The collect step's two commands, run on a real repository: the patch without deletions and
  // the NUL-separated list of deleted paths.
  function collected() {
    const dir = mkdtempSync(join(tmpdir(), "publish-deleted-"));
    const git = gitRunner(dir);
    git(["init", "-q"]);
    git(["config", "user.email", "a@example.com"]);
    git(["config", "user.name", "a"]);
    writeFileSync(join(dir, "api"), randomBytes(512 * 1024));
    writeFileSync(join(dir, "keep.go"), "package main\n");
    writeFileSync(join(dir, "gone.txt"), "old\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "base"]);
    unlinkSync(join(dir, "api"));
    unlinkSync(join(dir, "gone.txt"));
    writeFileSync(join(dir, "keep.go"), "package main\n\nfunc main() {}\n");
    writeFileSync(join(dir, "new.md"), "# new\n");
    git(["add", "-A"]);
    const out = mkdtempSync(join(tmpdir(), "publish-change-"));
    const patch = join(out, "change.patch");
    const deleted = join(out, "change.deleted");
    writeFileSync(patch, git(["diff", "--cached", "--binary", "--no-renames", "--diff-filter=d"]));
    writeFileSync(
      deleted,
      git(["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=D"]),
    );
    git(["reset", "-q", "--hard"]);
    return { dir, git, patch, deleted };
  }

  it("GivenADeletedBinary_WhenCollected_ThenThePatchLeavesItsContentOutAndThePublishStepStillDeletesIt", () => {
    const { git, patch, deleted } = collected();
    expect(readFileSync(patch).length).toBeLessThan(2000);
    expect(deletedPaths(deleted).sort()).toEqual(["api", "gone.txt"]);
    applyChange({ env: { PATCH: patch, DELETED: deleted }, git, index: true });
    const staged = parseRaw(git(["diff", "--cached", "--raw", "-z", "--no-renames"]));
    expect(staged.map((e) => `${e.status} ${e.path}`).sort()).toEqual(
      ["D api", "D gone.txt", "M keep.go", "A new.md"].sort(),
    );
  });

  it("GivenAChangeThatOnlyDeletes_WhenApplied_ThenTheEmptyPatchIsSkipped", () => {
    const { dir, git, deleted } = collected();
    const empty = join(dir, "..", `${basename(dir)}-empty.patch`);
    writeFileSync(empty, "");
    applyChange({ env: { PATCH: empty, DELETED: deleted }, git, index: false });
    const staged = parseRaw(git(["diff", "--cached", "--raw", "-z", "--no-renames"]));
    expect(staged.map((e) => e.path).sort()).toEqual(["api", "gone.txt"]);
  });

  it("GivenAFileReplacedByADirectoryAndTheReverse_WhenApplied_ThenBothLand", () => {
    const dir = mkdtempSync(join(tmpdir(), "publish-swap-"));
    const git = gitRunner(dir);
    git(["init", "-q"]);
    git(["config", "user.email", "a@example.com"]);
    git(["config", "user.name", "a"]);
    writeFileSync(join(dir, "x"), "file\n");
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", "b"), "nested\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "base"]);
    unlinkSync(join(dir, "x"));
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "x", "y"), "now a dir\n");
    rmSync(join(dir, "a"), { recursive: true });
    writeFileSync(join(dir, "a"), "now a file\n");
    git(["add", "-A"]);
    const out = mkdtempSync(join(tmpdir(), "publish-swap-change-"));
    const patch = join(out, "change.patch");
    const deleted = join(out, "change.deleted");
    writeFileSync(patch, git(["diff", "--cached", "--binary", "--no-renames", "--diff-filter=d"]));
    writeFileSync(
      deleted,
      git(["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=D"]),
    );
    git(["reset", "-q", "--hard"]);
    for (const index of [false, true]) {
      if (!index) git(["read-tree", "HEAD"]);
      applyChange({ env: { PATCH: patch, DELETED: deleted }, git, index });
      const staged = parseRaw(git(["diff", "--cached", "--raw", "-z", "--no-renames"]));
      expect(staged.map((e) => `${e.status} ${e.path}`).sort()).toEqual([
        "A a",
        "A x/y",
        "D a/b",
        "D x",
      ]);
      git(["reset", "-q", "--hard"]);
    }
  });

  it("GivenAPathWithPathspecMagic_WhenDeleted_ThenItIsTakenLiterally", () => {
    const calls = [];
    const dir = mkdtempSync(join(tmpdir(), "publish-magic-"));
    const list = join(dir, "change.deleted");
    writeFileSync(list, ":(glob)**\0src/a.ts\0");
    applyChange({ env: { DELETED: list }, git: (args) => calls.push(args), index: true });
    expect(calls).toEqual([
      ["--literal-pathspecs", "rm", "-q", "-f", "--", ":(glob)**", "src/a.ts"],
    ]);
  });

  it("GivenNoListOrTooManyDeletions_WhenRead_ThenNoneOrRefused", () => {
    expect(deletedPaths("")).toEqual([]);
    expect(deletedPaths(join(tmpdir(), "no-such-change.deleted"))).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "publish-many-"));
    const list = join(dir, "change.deleted");
    writeFileSync(
      list,
      Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, i) => `f${i}`).join("\0"),
    );
    expect(() => deletedPaths(list)).toThrow(PublishRefused);
  });

  it("GivenADeletedGithubSettingsFile_WhenChecked_ThenItIsRefusedLikeAnEdit", () => {
    const gone = {
      srcMode: "100644",
      dstMode: "000000",
      status: "D",
      path: ".github/dependabot.yml",
    };
    expect(checkChange([gone], globs).join(" ")).toContain(".github/dependabot.yml: protected");
  });
});

describe("sandbox placeholders", () => {
  const sizes = (files) => (path) => (path in files ? { file: true, size: files[path] } : null);

  it("GivenZeroByteYarnLockAndNpmrcTheSandboxCreated_WhenCollected_ThenBothAreDropped", () => {
    const stat = sizes({ "yarn.lock": 0, ".npmrc": 0, "scripts/probe.mjs": 120 });
    expect(sandboxPlaceholders({ before: new Set(), stat })).toEqual([".npmrc", "yarn.lock"]);
  });

  it("GivenARealYarnLockTheAgentWrote_WhenCollected_ThenItIsKept", () => {
    const stat = sizes({ "yarn.lock": 2048 });
    expect(sandboxPlaceholders({ before: new Set(), stat })).toEqual([]);
  });

  it("GivenAnEmptyListedFileThatExistedBeforeTheAgent_WhenCollected_ThenItIsKept", () => {
    const stat = sizes({ ".npmrc": 0 });
    expect(sandboxPlaceholders({ before: new Set([".npmrc"]), stat })).toEqual([]);
  });

  it("GivenAnEmptyFileNotOnTheSandboxList_WhenCollected_ThenItIsKept", () => {
    const stat = sizes({ "src/empty.ts": 0, ".gitkeep": 0 });
    expect(sandboxPlaceholders({ before: new Set(), stat })).toEqual([]);
  });

  it("GivenTheSevenPlaceholdersOfTheFailedProof_WhenCollected_ThenAllAreDropped", () => {
    const seen = [
      ".gitmodules",
      ".npmrc",
      ".yarnrc",
      ".yarnrc.yml",
      "bunfig.toml",
      "package-lock.json",
      "yarn.lock",
    ];
    const stat = sizes(Object.fromEntries(seen.map((p) => [p, 0])));
    expect(sandboxPlaceholders({ before: new Set(), stat }).sort()).toEqual([...seen].sort());
  });

  it("GivenAWorkspace_WhenPlaceholdersAreDropped_ThenOnlyTheNewEmptyListedFilesAreDeletedAndLogged", () => {
    const root = mkdtempSync(join(tmpdir(), "placeholders-"));
    writeFileSync(join(root, "yarn.lock"), "");
    writeFileSync(join(root, ".npmrc"), "");
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
    writeFileSync(join(root, ".yarnrc"), "");
    symlinkSync("/etc/hostname", join(root, "bunfig.toml"));
    const manifest = join(root, "..", `${basename(root)}.manifest`);
    writeFileSync(manifest, ".yarnrc\0README.md\0");
    const lines = [];
    const dropped = dropSandboxPlaceholders({ root, manifest, emit: (l) => lines.push(l) });
    expect(dropped).toEqual([".npmrc", "yarn.lock"]);
    expect(existsSync(join(root, "yarn.lock"))).toBe(false);
    expect(existsSync(join(root, ".npmrc"))).toBe(false);
    expect(existsSync(join(root, "package-lock.json"))).toBe(true);
    expect(existsSync(join(root, ".yarnrc"))).toBe(true);
    expect(lstatSync(join(root, "bunfig.toml")).isSymbolicLink()).toBe(true);
    expect(lines).toEqual([
      "Dropped sandbox placeholder .npmrc (empty, not there before the agent).",
      "Dropped sandbox placeholder yarn.lock (empty, not there before the agent).",
    ]);
  });

  it("GivenDotClaudeIsASymlinkToAnOutsideDir_WhenPlaceholdersAreDropped_ThenTheFileThereSurvives", () => {
    const root = mkdtempSync(join(tmpdir(), "placeholders-"));
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(outside, "settings.json"), "");
    symlinkSync(outside, join(root, ".claude"));
    const manifest = join(root, "..", `${basename(root)}.manifest`);
    writeFileSync(manifest, "");
    expect(dropSandboxPlaceholders({ root, manifest, emit: () => {} })).toEqual([]);
    expect(existsSync(join(outside, "settings.json"))).toBe(true);
  });

  it("GivenNoManifest_WhenPlaceholdersAreDropped_ThenItRefuses", () => {
    const root = mkdtempSync(join(tmpdir(), "placeholders-"));
    expect(() =>
      dropSandboxPlaceholders({ root, manifest: join(root, "missing"), emit: () => {} }),
    ).toThrow(/manifest/);
  });
});

describe("sandbox placeholders and prettier", () => {
  it("GivenTheSandboxPlaceholderNames_WhenPrettierIgnoreIsRead_ThenEachOneThisRepoLacksIsIgnored", () => {
    // In the build sandbox they are empty, unreadable binds; prettier --check . fails on them
    // (AI-56). The .claude settings files are real here and stay formatted.
    const real = new Set([".claude/settings.json", ".claude/settings.local.json"]);
    // Both this repo's file and the starter managed projects get (platform/baseline/manifest.json).
    for (const file of [".prettierignore", "template/starter/.prettierignore"]) {
      const ignored = readFileSync(join(import.meta.dirname, "..", file), "utf8")
        .split("\n")
        .map((l) => l.trim());
      // Plus the protected directories it binds unreadable (prettier reads them, AI-58).
      for (const name of [
        ...SANDBOX_PLACEHOLDERS.filter((n) => !real.has(n)),
        ".vscode",
        ".idea",
      ]) {
        expect(ignored, file).toContain(`/${name}`);
      }
    }
  });
});
