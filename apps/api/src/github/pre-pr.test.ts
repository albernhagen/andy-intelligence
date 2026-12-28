import {
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  type FileProposal,
  type ProposedPullRequest,
} from "@andy/contracts";
import { parseReleaseNote, prSectionProblems, type AppProposal } from "@andy/domain";
import { check } from "prettier";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_FORMAT_CHARS,
  formatMarkdown,
  optionsFor,
  prepareBaselineProposal,
  prepareFileProposal,
  prettierOptions,
  proposeFileChecked,
  repoPrettierOptions,
} from "./pre-pr";
import { ConnectedCodeHost, GitHubConnection } from "./connection";

// AI-529: the App's non-build PRs pass the managed repo's own Prettier and release-note checks.
const UNFORMATTED = "# Title\n* one\n* two\n\n\n\nSome   text with a [link]( https://x.y )\n";

const REPO = {
  fullName: "o/medi",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/o/medi",
};

const proposal = (over: Partial<FileProposal> = {}): FileProposal => ({
  branch: "brief/medi-20261204120000-ab12",
  path: "docs/product/brief.md",
  content: UNFORMATTED,
  message: "MEDI: add the project brief",
  title: "MEDI: Project brief",
  body: "Rendered from the onboarding answers.",
  ...over,
});

describe("prettierOptions", () => {
  it("GivenJsonConfig_WhenRead_ThenOnlyAllowedPlainOptionsAreKept", () => {
    const text = JSON.stringify({
      printWidth: 80,
      proseWrap: "always",
      plugins: ["evil-plugin"],
      overrides: [{ files: "*.md", options: { printWidth: 10 } }],
      tabWidth: "4",
    });
    expect(prettierOptions(".prettierrc.json", text)).toEqual({
      printWidth: 80,
      proseWrap: "always",
    });
  });

  it("GivenPackageJson_WhenRead_ThenItsPrettierKeyIsUsed", () => {
    expect(prettierOptions("package.json", '{"prettier":{"useTabs":true}}')).toEqual({
      useTabs: true,
    });
    expect(prettierOptions("package.json", '{"prettier":"@acme/prettier-config"}')).toBeNull();
    expect(prettierOptions("package.json", '{"name":"x"}')).toBeNull();
  });

  it("GivenBrokenTextOrASharedConfigName_WhenRead_ThenNull", () => {
    expect(prettierOptions(".prettierrc", "[1]")).toBeNull();
    expect(prettierOptions(".prettierrc", '"@acme/prettier-config"')).toBeNull();
    expect(prettierOptions(".prettierrc", "@acme/prettier-config\n")).toBeNull();
    expect(prettierOptions(".prettierrc.yaml", "- printWidth: 100\n")).toBeNull();
    expect(prettierOptions(".prettierrc", `printWidth: 100\n#${" ".repeat(20_000)}\n`)).toBeNull();
  });
});

// AI-425: the brief PR passes the repo's `prettier --check .` whatever form its config takes.
describe("prettierOptions reads YAML configs", () => {
  it("GivenAYamlPrettierrc_WhenRead_ThenItsAllowedOptionsAreKept", () => {
    const text = [
      "# house style",
      "printWidth: 100",
      'proseWrap: "always"',
      "useTabs: false # spaces",
      "semi: false",
      "plugins:",
      "  - evil-plugin",
      "",
    ].join("\n");
    for (const file of [".prettierrc", ".prettierrc.yaml", ".prettierrc.yml"]) {
      expect(prettierOptions(file, text)).toEqual({
        printWidth: 100,
        proseWrap: "always",
        useTabs: false,
      });
    }
  });

  it("GivenOnlyAYamlConfig_WhenTheRepoOptionsAreRead_ThenTheyAreUsed", async () => {
    const files: Record<string, string> = {
      ".prettierrc.yml": "proseWrap: always\nprintWidth: 40\n",
    };
    expect(await repoPrettierOptions((p) => Promise.resolve(files[p] ?? null))).toEqual({
      proseWrap: "always",
      printWidth: 40,
    });
  });

  it("GivenAYamlConfigWithAnOverridesBlock_WhenRead_ThenTheNextFileIsTried", async () => {
    const yaml = [
      "printWidth: 100",
      "overrides:",
      '  - files: "*.md"',
      "    options:",
      "      proseWrap: always",
      "",
    ].join("\n");
    expect(prettierOptions(".prettierrc.yaml", yaml)).toBeNull();
    const files: Record<string, string> = {
      ".prettierrc.yaml": yaml,
      "package.json": JSON.stringify({
        prettier: {
          printWidth: 100,
          overrides: [{ files: "*.md", options: { proseWrap: "always" } }],
        },
      }),
    };
    expect(await repoPrettierOptions((p) => Promise.resolve(files[p] ?? null))).toEqual({
      printWidth: 100,
      overrides: [{ files: ["*.md"], excludeFiles: [], options: { proseWrap: "always" } }],
    });
  });

  it("GivenAYamlConfigWithInlineOverridesOrOptions_WhenRead_ThenItIsUnreadable", () => {
    const inline = 'printWidth: 100\noverrides: [{files: "*.md", options: {proseWrap: always}}]\n';
    expect(prettierOptions(".prettierrc.yaml", inline)).toBeNull();
    expect(prettierOptions(".prettierrc.yaml", "proseWrap: &wrap always\n")).toBeNull();
    expect(prettierOptions(".prettierrc.yaml", "proseWrap: |\n  always\n")).toBeNull();
    expect(prettierOptions(".prettierrc.yaml", "name: [a, b]\nprintWidth: 90\n")).toEqual({
      printWidth: 90,
    });
  });
});

describe("prettierOptions reads Markdown overrides", () => {
  const config = JSON.stringify({
    printWidth: 100,
    overrides: [
      { files: "*.md", options: { proseWrap: "always", plugins: ["evil"] } },
      {
        files: ["docs/product/**/*.md"],
        excludeFiles: "docs/product/brief.md",
        options: { printWidth: 40 },
      },
      { files: "*.ts", options: { printWidth: 30 } },
    ],
  });

  it("GivenOverridesForMarkdown_WhenAFileIsFormatted_ThenTheMatchingOnesApply", () => {
    const repo = prettierOptions(".prettierrc.json", config)!;
    expect(optionsFor(repo, "docs/product/research.md")).toEqual({
      printWidth: 40,
      proseWrap: "always",
    });
    expect(optionsFor(repo, "docs/product/brief.md")).toEqual({
      printWidth: 100,
      proseWrap: "always",
    });
  });

  it("GivenAProseWrapOverride_WhenProposed_ThenTheCommittedFilePassesTheRepoCheck", async () => {
    const host = new InMemoryCodeHost([REPO]);
    host.files.set(".prettierrc.json", config);
    const long = `${"word ".repeat(30).trim()}\n`;
    await proposeFileChecked(
      host,
      "o/medi",
      proposal({ extraFiles: [{ path: "docs/product/research.md", content: long }] }),
    );
    const research = host.proposals[0]!.proposal.extraFiles![0]!.content;
    expect(research.split("\n").every((l) => l.length <= 40)).toBe(true);
    expect(await check(research, { parser: "markdown", printWidth: 40, proseWrap: "always" })).toBe(
      true,
    );
  });

  it("GivenRangesExtglobsOrSeveralBraceLists_WhenRead_ThenTheyAreIgnoredQuickly", () => {
    const text = JSON.stringify({
      overrides: [
        {
          files: ["{1..9999999}.md", "+(a|b).md", "[ab].md", "{a,b}{c,d}.md"],
          options: { printWidth: 30 },
        },
        { files: "*.{md,markdown}", options: { printWidth: 50 } },
      ],
    });
    const started = Date.now();
    expect(optionsFor(prettierOptions(".prettierrc", text)!, "docs/a.md")).toEqual({
      printWidth: 50,
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("GivenALongRunOfSpacesInAYamlValue_WhenRead_ThenItIsReadQuickly", () => {
    const started = Date.now();
    const config = prettierOptions(".prettierrc.yaml", `proseWrap: a${" ".repeat(19_000)}b\n`);
    expect(config).toEqual({});
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("GivenTooManyOrOverlongPatterns_WhenRead_ThenTheyAreIgnored", () => {
    const text = JSON.stringify({
      overrides: [
        { files: `${"*".repeat(300)}.md`, options: { printWidth: 30 } },
        ...Array.from({ length: 60 }, () => ({ files: "x.txt", options: { printWidth: 30 } })),
      ],
    });
    expect(optionsFor(prettierOptions(".prettierrc", text)!, "a.md")).toEqual({});
  });
});

describe("prettierOptions bounds (security review)", () => {
  it("GivenOutOfRangeOrUnknownValues_WhenRead_ThenTheyAreDropped", () => {
    const text = JSON.stringify({
      printWidth: 1e9,
      tabWidth: 0,
      proseWrap: "sometimes",
      endOfLine: "lf",
      embeddedLanguageFormatting: "off",
    });
    expect(prettierOptions(".prettierrc", text)).toEqual({
      endOfLine: "lf",
      embeddedLanguageFormatting: "off",
    });
    expect(prettierOptions(".prettierrc", '{"printWidth":80.5,"tabWidth":4}')).toEqual({
      tabWidth: 4,
    });
  });

  it("GivenContentOverTheCap_WhenFormatted_ThenItIsLeftAsIs", async () => {
    const big = `* a\n${"x".repeat(MAX_FORMAT_CHARS)}`;
    expect(await formatMarkdown(big, {})).toBe(big);
  });
});

describe("repoPrettierOptions", () => {
  it("GivenSeveralConfigs_WhenRead_ThenTheFirstReadableWins", async () => {
    const files: Record<string, string> = {
      ".prettierrc": "@acme/prettier-config\n",
      ".prettierrc.json": '{"printWidth":100}',
      "package.json": '{"prettier":{"printWidth":60}}',
    };
    expect(await repoPrettierOptions((p) => Promise.resolve(files[p] ?? null))).toEqual({
      printWidth: 100,
    });
  });

  it("GivenNoConfigOrFailedReads_WhenRead_ThenPrettierDefaults", async () => {
    expect(await repoPrettierOptions(() => Promise.resolve(null))).toEqual({});
    expect(await repoPrettierOptions(() => Promise.reject(new Error("403")))).toEqual({});
  });
});

describe("formatMarkdown", () => {
  it("GivenUnformattedMarkdown_WhenFormatted_ThenItMatchesPrettier", async () => {
    expect(await formatMarkdown(UNFORMATTED, {})).toBe(
      "# Title\n\n- one\n- two\n\nSome text with a [link](https://x.y)\n",
    );
  });

  it("GivenTheRepoPrintWidth_WhenFormattedWithProseWrap_ThenItIsUsed", async () => {
    const text = `${"word ".repeat(30).trim()}\n`;
    const out = await formatMarkdown(text, { printWidth: 40, proseWrap: "always" });
    expect(out.split("\n").every((l) => l.length <= 40)).toBe(true);
  });
});

describe("prepareFileProposal", () => {
  it("GivenMarkdownFilesAndNoNote_WhenPrepared_ThenAllAreFormattedAndTheNotePasses", async () => {
    const out = await prepareFileProposal(
      proposal({ extraFiles: [{ path: "docs/product/research.md", content: UNFORMATTED }] }),
      {},
    );
    expect(out.content).toContain("- one\n- two");
    expect(out.extraFiles?.[0]?.content).toContain("- one\n- two");
    expect(parseReleaseNote(out.body).problems).toEqual([]);
    // AI-666: and the required sections, added after the App's own text.
    expect(prSectionProblems(out.body)).toEqual([]);
    expect(out.body).toContain("Rendered from the onboarding answers.\n\n## Summary");
  });

  it("GivenAJavaScriptFile_WhenPrepared_ThenItIsFormattedWithTheRepoOptions", async () => {
    // AI-828: the layers PR writes eslint.config.js; the repo's `prettier --check` must pass.
    const js = 'export default [{ layers: ["src/a/**", "src/b/**"], message: "m" }];\n';
    const out = await prepareFileProposal(proposal({ path: "eslint.config.js", content: js }), {
      printWidth: 40,
    });
    expect(out.content).toBe(
      'export default [\n  {\n    layers: ["src/a/**", "src/b/**"],\n    message: "m",\n  },\n];\n',
    );
  });

  it("GivenAnyOtherJavaScriptFile_WhenPrepared_ThenItIsCopiedAsItIs", async () => {
    const js = 'export default [{ layers: ["src/a/**", "src/b/**"], message: "m" }];\n';
    for (const path of ["scripts/tool.mjs", "app.js", "pkg/eslint.config.js"]) {
      const out = await prepareFileProposal(proposal({ path, content: js }), { printWidth: 40 });
      expect(out.content).toBe(js);
    }
  });

  it("GivenANonMarkdownFileAndAValidDescription_WhenPrepared_ThenBothAreUnchanged", async () => {
    const body =
      "What changed: A.\nHow it works: B.\n\n## Summary\n\nx\n\n## Risks\n\nNone.\n\n## How verified\n\nTests.";
    const out = await prepareFileProposal(proposal({ path: "specs/x.txt", body }), {});
    expect(out.content).toBe(UNFORMATTED);
    expect(out.body).toBe(body);
    expect(out.extraFiles).toBeUndefined();
  });
});

describe("prepareBaselineProposal", () => {
  it("GivenABodyWithoutANote_WhenPrepared_ThenTheNoteIsAddedAndFilesAreLeftAsCopied", () => {
    const files = [{ path: "docs/x.md", content: UNFORMATTED }];
    const out = prepareBaselineProposal({
      branch: "baseline/update-abc1234",
      files,
      message: "m",
      title: "Project baseline update",
      body: "## Project baseline update",
    });
    expect(out.files).toBe(files);
    expect(parseReleaseNote(out.body).problems).toEqual([]);
    expect(prSectionProblems(out.body)).toEqual([]);
  });
});

describe("proposeFileChecked", () => {
  it("GivenARepoWithAPrettierConfig_WhenProposed_ThenTheHostGetsTheFormattedProposal", async () => {
    const host = new InMemoryCodeHost([REPO]);
    host.files.set(".prettierrc.json", '{"printWidth":100}');
    await proposeFileChecked(host, "o/medi", proposal());
    const sent = host.proposals[0]!.proposal;
    expect(sent.content).toBe("# Title\n\n- one\n- two\n\nSome text with a [link](https://x.y)\n");
    expect(parseReleaseNote(sent.body).problems).toEqual([]);
  });
});

// The pre-PR step reaches real PRs only through ConnectedCodeHost (adversarial review).
describe("ConnectedCodeHost runs the pre-PR step", () => {
  async function connected() {
    const host = new InMemoryCodeHost([REPO]);
    const store = new InMemoryCodeHostConnectionStore();
    await store.save({
      appId: "1",
      slug: "andy-intelligence-control",
      clientId: "c",
      owner: "o",
      privateKey: "k",
      webhookSecret: "s",
      connectedAt: "2026-12-05T00:00:00.000Z",
    });
    const connection = new GitHubConnection(store, () => host);
    return { host, code: new ConnectedCodeHost(connection), connection };
  }

  it("GivenUnformattedMarkdownAndNoNote_WhenProposeFile_ThenTheHostGetsItFormattedWithANote", async () => {
    const { host, code } = await connected();
    await code.proposeFile("o/medi", proposal());
    const sent = host.proposals[0]!.proposal;
    expect(sent.content).toBe("# Title\n\n- one\n- two\n\nSome text with a [link](https://x.y)\n");
    expect(parseReleaseNote(sent.body).problems).toEqual([]);
  });

  it("GivenABodyWithNoNote_WhenProposeFiles_ThenTheHostGetsANote", async () => {
    const { host, code } = await connected();
    await code.proposeFiles("o/medi", {
      branch: "baseline/update-abc1234",
      files: [{ path: "docs/x.md", content: UNFORMATTED }],
      message: "m",
      title: "Project baseline update",
      body: "## Project baseline update",
    });
    const sent = host.baselineProposals[0]!.proposal;
    expect(sent.files[0]!.content).toBe(UNFORMATTED);
    expect(parseReleaseNote(sent.body).problems).toEqual([]);
  });

  // AI-1310: the ticket's key goes on the title after the note is written from the plain title.
  it("GivenAppPrTicketsWired_WhenProposing_ThenTheTitleHasTheKeyAndTheNoteDoesNot", async () => {
    const { host, code, connection } = await connected();
    const open = vi.fn(
      async (_repo: string, p: AppProposal, go: (q: AppProposal) => Promise<unknown>) =>
        go({ ...p, title: `AI-9: ${p.title}` }) as Promise<ProposedPullRequest | null>,
    );
    connection.fileAppPrTicketsWith({ open } as never);
    await code.proposeFile("o/medi", proposal());
    await code.proposeFiles("o/medi", {
      branch: "baseline/update-abc1234",
      files: [{ path: "docs/x.md", content: UNFORMATTED }],
      message: "m",
      title: "Project baseline update",
      body: "## Project baseline update",
    });
    expect(open).toHaveBeenCalledTimes(2);
    const file = host.proposals[0]!.proposal;
    const files = host.baselineProposals[0]!.proposal;
    expect(files.title).toBe("AI-9: Project baseline update");
    expect(file.title.startsWith("AI-9: ")).toBe(true);
    for (const body of [file.body, files.body]) {
      expect(body.split("\n")[0]).not.toContain("AI-9");
      expect(parseReleaseNote(body).problems).toEqual([]);
    }
  });
});
