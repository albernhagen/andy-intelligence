import {
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  type FileProposal,
} from "@andy/contracts";
import { parseReleaseNote, prSectionProblems } from "@andy/domain";
import { describe, expect, it } from "vitest";
import {
  MAX_FORMAT_CHARS,
  formatMarkdown,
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

  it("GivenYamlOrBrokenText_WhenRead_ThenNull", () => {
    expect(prettierOptions(".prettierrc", "printWidth: 100\n")).toBeNull();
    expect(prettierOptions(".prettierrc", "[1]")).toBeNull();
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
      ".prettierrc": "semi: false\n",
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
    return { host, code: new ConnectedCodeHost(new GitHubConnection(store, () => host)) };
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
});
