import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ProjectBaselineStatus, UpdateFailure } from "@andy/contracts";
import { systemReasonOf } from "@andy/domain";
import { ApiContext, createApi } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { makeQueryClient } from "@/lib/query-client";
import { renderApp } from "@/test/harness";
import { BaselineStatus } from "./BaselineStatus";

/** AI-496: project settings → Platform files: version, drift and Open update PR. */

const SOURCE = "albernhagen/andy-intelligence";
const TARGET = "albernhagen/web";
const ROOT = path.resolve(import.meta.dirname, "../../../..");

/** The manifest and its sources as this checkout has them. */
function sourceFiles(): Map<string, string> {
  const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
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

async function open() {
  const h = renderApp("/p/web/settings#baseline", { githubConnected: true });
  h.codeHost.install({
    fullName: TARGET,
    defaultBranch: "main",
    private: false,
    url: `https://github.com/${TARGET}`,
  });
  h.codeHost.repoFiles.set(SOURCE, sourceFiles());
  h.codeHost.repoFiles.set(TARGET, new Map([["package.json", "{}\n"]]));
  await h.tracker.createProject({ name: "Web", key: "WEB", repos: [SOURCE, TARGET] });
  await h.queryClient.invalidateQueries();
  return h;
}

describe("baseline settings", () => {
  it("GivenARepoWithoutTheBaseline_WhenOpened_ThenDriftIsListedAndTheUpdatePrOpens", async () => {
    const h = await open();
    const drift = within(
      await screen.findByRole(
        "list",
        { name: `${TARGET} out-of-date platform files` },
        { timeout: 5000 },
      ),
    );
    expect(drift.getByText("lefthook.yml")).toBeTruthy();
    expect(drift.getByText(".github/workflows/ci.yml")).toBeTruthy();
    expect(screen.getByText(/The platform source repo/)).toBeTruthy();
    expect(screen.getByText(/no \.andy\/baseline\.json/)).toBeTruthy();
    expect(screen.getByText(/Version none.*platform files at main/)).toBeTruthy();
    // AI-1538: the source repo's card has no cross-project rollouts table.
    expect(screen.queryByRole("list", { name: "Platform rollouts" })).toBeNull();
    // ADR-0202: the App writes workflows too, so no CLI command is shown.
    expect(screen.queryByText(new RegExp(`files ${TARGET} --ref `))).toBeNull();
    expect(screen.getByText(/opens this PR on its own/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open update PR" }));
    await waitFor(() => expect(screen.getByText(/PR #\d+ opened/)).toBeTruthy());
    const { proposal } = h.codeHost.baselineProposals[0]!;
    expect(proposal.files.map((f) => f.path)).toContain("lefthook.yml");
    expect(proposal.files.map((f) => f.path)).toContain(".github/workflows/ci.yml");
  });

  it("GivenTheRepoChanged_WhenCheckAgainPressed_ThenTheFreshDriftShows", async () => {
    const h = await open();
    const name = `${TARGET} out-of-date platform files`;
    const drift = within(await screen.findByRole("list", { name }, { timeout: 5000 }));
    expect(drift.queryByText("Differs")).toBeNull();
    // A new commit on main: the file and the branch tip both move.
    h.codeHost.repoFiles.get(TARGET)!.set("lefthook.yml", "x\n");
    h.codeHost.branches.set(`${TARGET}#main`, "b".repeat(40));
    // The API reads GitHub afresh only once its cached read is 10 s old.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11_000 });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await waitFor(() => expect(drift.getByText("Differs")).toBeTruthy(), { timeout: 5000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("GivenAnOlderUpdatePrOpen_WhenOpened_ThenItIsLinkedAndOpenUpdatePrStaysOffered", async () => {
    const h = await open();
    await h.codeHost.proposeFiles(TARGET, {
      branch: "baseline/update-aaaaaaa",
      message: "Platform files update",
      title: "Platform files update",
      body: "",
      files: [{ path: "lefthook.yml", content: "x\n" }],
    });
    const link = await screen.findByRole(
      "link",
      { name: /PR #\d+ is open but doesn't hold this version/ },
      { timeout: 5000 },
    );
    expect(link.getAttribute("href")).toMatch(/^https:\/\//);
    expect(screen.getByRole("button", { name: "Open update PR" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Review and merge/ })).toBeNull();
  });

  it("GivenAPlatformCatchUp_WhenOpened_ThenItsTicketIsLinkedAndStartOpensOneWhenOff", async () => {
    const h = await open();
    const files = sourceFiles();
    // The real manifest's vitest entry alone: other entries apply to every repo (AI-608).
    const manifest = JSON.parse(
      readFileSync(path.join(ROOT, "platform/baseline/catch-up.json"), "utf8"),
    ) as { entries: { id: string }[] };
    manifest.entries = manifest.entries.filter((e) => e.id === "vitest-isolate-false");
    files.set("platform/baseline/catch-up.json", JSON.stringify(manifest));
    h.codeHost.repoFiles.set(SOURCE, files);
    h.codeHost.repoFiles.set(
      TARGET,
      new Map([
        ["package.json", "{}\n"],
        ["vitest.config.ts", "export default {}"],
      ]),
    );
    await h.tracker.updateProject("web", { autoCatchUp: false });
    await h.queryClient.invalidateQueries();
    const list = within(
      await screen.findByRole("list", { name: "Platform manual updates" }, { timeout: 5000 }),
    );
    expect(list.getByText("Share one module graph per vitest worker")).toBeTruthy();
    expect(list.getByText(/Auto manual updates are off/)).toBeTruthy();
    fireEvent.click(list.getByRole("button", { name: "Start manual update" }));
    await waitFor(() => expect(screen.getByRole("link", { name: "WEB-1" })).toBeTruthy());
    const [t] = await h.tracker.listTickets("web");
    expect(t?.title).toBe("Manual update: Share one module graph per vitest worker");
  });

  it("GivenAKeptFileAndAnOffWorkflow_WhenOpened_ThenTheyShowAsDeviationsWithReasonsNotDrift", async () => {
    const h = await open();
    const at = "2026-12-06T00:00:00.000Z";
    const meta = { updatedAt: at, updatedBy: "user:andy" };
    await h.baselineConfigs.put(
      {
        projectId: "web",
        items: {
          "lefthook.yml": {
            state: "keep-local",
            reason: "Own **hooks**",
            keptAtVersion: null,
            ...meta,
          },
          ".github/workflows/e2e.yml": {
            state: "off",
            reason: "No UI yet",
            keptAtVersion: null,
            ...meta,
          },
        },
        rules: {},
        catchUpSkips: {},
        autoUpdatePausedUntil: null,
        requiredChecks: [],
        updatedAt: at,
      },
      null,
    );
    await h.queryClient.invalidateQueries();
    const kept = within(
      await screen.findByRole("list", { name: `${TARGET} deviations` }, { timeout: 5000 }),
    );
    expect(kept.getByText("lefthook.yml")).toBeTruthy();
    expect(kept.getByText("Kept local")).toBeTruthy();
    expect(kept.getByText("hooks").tagName).toBe("STRONG");
    expect(kept.getByText("No UI yet")).toBeTruthy();
    const drift = within(
      screen.getByRole("list", { name: `${TARGET} out-of-date platform files` }),
    );
    expect(drift.queryByText("lefthook.yml")).toBeNull();
  });

  it("GivenARecordedVersion_WhenApplySettingsPressed_ThenTheResultShowsAndSaysFilesNeedTheUpdatePr", async () => {
    const h = await open();
    const sha = "a".repeat(40);
    const files = h.codeHost.repoFiles.get(SOURCE)!;
    for (const f of readdirSync(path.join(ROOT, "platform/baseline/github"))) {
      const p = `platform/baseline/github/${f}`;
      files.set(p, readFileSync(path.join(ROOT, p), "utf8"));
    }
    h.codeHost.repoFiles.set(
      TARGET,
      new Map([
        ["package.json", "{}\n"],
        [".andy/baseline.json", JSON.stringify({ version: sha, updated: "2026-12-09" })],
      ]),
    );
    h.codeHost.commitRanges.set(`${sha}...main`, {
      status: "ahead",
      commits: { items: [], complete: true },
    });
    await h.queryClient.invalidateQueries();
    const button = await screen.findByRole("button", { name: "Apply settings" }, { timeout: 5000 });
    // AI-1408: Files and GitHub settings are two labelled parts, each saying what its action changes.
    const filesPart = within(screen.getByRole("region", { name: `${TARGET} files` }));
    expect(filesPart.getByText(/Merging an update PR changes this repo's files/)).toBeTruthy();
    const settings = within(screen.getByRole("region", { name: `${TARGET} GitHub settings` }));
    expect(settings.getByText(/Apply settings changes this repo's GitHub settings/)).toBeTruthy();
    expect(settings.getByRole("button", { name: "Apply settings" })).toBe(button);
    fireEvent.click(button);
    const result = within(
      await screen.findByRole(
        "status",
        { name: `${TARGET} Apply settings result` },
        { timeout: 5000 },
      ),
    );
    expect(result.getByText(/still differ: settings don't change files/)).toBeTruthy();
    expect(result.getByText(/Use Open update PR in this repo's Files part/)).toBeTruthy();
    expect(
      result.getByText(/(Settings applied|Some settings weren't applied|Not applied)/),
    ).toBeTruthy();
  });

  it("GivenAnOpenSettingsTicket_WhenOpened_ThenItLeadsWithTheReasonTheTicketAndApplySettings", async () => {
    // AI-1408: the panel comes before every card and the configuration table.
    const h = await open();
    const cli = /BASELINE_CLI = "([^"]+)"/.exec(
      readFileSync(path.join(ROOT, "platform/baseline/files.mjs"), "utf8"),
    )![1]!;
    const ticket = await h.tracker.createTicket(
      "web",
      {
        title: "Platform GitHub settings not applied",
        type: "chore",
        body: [
          `- ${TARGET}: not done within 3 s (applying platform files abc1234)`,
          "",
          "```bash",
          `${cli} apply ${TARGET}`,
          "```",
        ].join("\n"),
        needsAttention: true,
        needsYouReason: systemReasonOf("todo", "Settings not applied.", new Date()),
      },
      "system",
    );
    await h.queryClient.invalidateQueries();
    const panel = within(
      await screen.findByRole("region", { name: "GitHub settings not applied" }, { timeout: 5000 }),
    );
    expect(panel.getByText(/not done within 3 s/)).toBeTruthy();
    expect(panel.getByRole("link", { name: new RegExp(ticket.key) })).toBeTruthy();
    const button = panel.getByRole("button", { name: "Apply settings" });
    // The panel leads the section: nothing in a repo card comes before it.
    const section = screen.getByRole("region", { name: "Platform files" });
    expect(section.firstElementChild?.getAttribute("aria-label")).toBe(
      "GitHub settings not applied",
    );
    // The card points to the panel instead of a second button.
    const settings = within(screen.getByRole("region", { name: `${TARGET} GitHub settings` }));
    expect(settings.getByText("Not applied")).toBeTruthy();
    expect(settings.queryByRole("button", { name: "Apply settings" })).toBeNull();
    expect(settings.getByText(/at the top of this page/)).toBeTruthy();

    fireEvent.click(button);
    await screen.findByRole(
      "status",
      { name: `${TARGET} Apply settings result` },
      { timeout: 5000 },
    );
  });
});

/**
 * AI-1561: a repo card shows why its automatic update PR couldn't open. The API keeps the failure
 * in memory after a webhook run, so these serve the status itself.
 */
describe("a failed automatic update on the repo card", () => {
  const FAILED: UpdateFailure = {
    cause: "rate_limit",
    error: "API rate limit exceeded",
    // Still to come, whenever the test runs.
    retryAt: "2999-12-04T00:31:00.000Z",
    retried: false,
  };
  const PR = { number: 7, url: `https://github.com/${TARGET}/pull/7` };

  function status(
    updateFailure: UpdateFailure | null,
    openPr: { number: number; url: string; current: boolean } | null = null,
  ): ProjectBaselineStatus {
    return {
      connected: true,
      cli: "files <repo> --ref <sha>",
      catchUps: [],
      catchUpError: null,
      settingsTicket: null,
      repos: [
        {
          repo: TARGET,
          state: "read",
          record: null,
          latest: "a".repeat(40),
          upToDate: false,
          behind: false,
          drift: [{ path: "lefthook.yml", kind: "missing", note: "not there", fixer: "app" }],
          deviations: [],
          missingChecks: [],
          appFixable: 1,
          openPr,
          updateFailure,
          readAt: "2026-12-04T00:00:00.000Z",
        },
      ],
    };
  }

  /** Renders the section; `after` is what the API reads once Open update PR was pressed. */
  function show(before: ProjectBaselineStatus, after = before) {
    let opened = false;
    let readsAfter = 0;
    const api = createApi({
      baseUrl: "http://localhost",
      getToken: async () => "t",
      fetch: async (request) => {
        const post = request.method === "POST";
        if (post) opened = true;
        else if (opened) readsAfter++;
        const body = post ? { ...PR, files: ["lefthook.yml"] } : opened ? after : before;
        return new Response(JSON.stringify(body), {
          status: post ? 201 : 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    render(
      <QueryClientProvider
        client={makeQueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ApiContext.Provider value={api}>
          <BaselineStatus projectId="web" />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
    return { readsAfter: () => readsAfter };
  }

  const name = `${TARGET} update PR failure`;
  const note = async () => within(await screen.findByRole("group", { name }));

  it.each([
    ["rate_limit", "GitHub's API limit for the App"],
    ["red_main", "the default branch is red"],
    ["other", "another error"],
  ] as const)("GivenAFailureCause_%s_WhenShown_ThenTheCardNamesIt", async (cause, text) => {
    show(status({ ...FAILED, cause, error: "**bold** <b>x</b>" }));
    const failure = await note();
    expect(failure.getByText(`The automatic update PR couldn't open: ${text}.`)).toBeTruthy();
    // GitHub's text stays plain: no markdown, no HTML.
    const error = failure.getByText("**bold** <b>x</b>");
    expect(error.children).toHaveLength(0);
    const files = within(screen.getByRole("region", { name: `${TARGET} files` }));
    expect(files.getByRole("group", { name })).toBeTruthy();
    expect(files.getByRole("button", { name: "Open update PR" })).toBeTruthy();
  });

  it("GivenARetryQueued_WhenShown_ThenTheCardSaysWhenAsALocalTime", async () => {
    show(status(FAILED));
    const failure = await note();
    expect(failure.getByText(`The App tries again ${dateTime(FAILED.retryAt!)}.`)).toBeTruthy();
    expect(screen.queryByText(new RegExp(FAILED.retryAt!))).toBeNull();
  });

  it("GivenTheRetryTimeHasPassed_WhenShown_ThenNoRetryIsPromised", async () => {
    const past = "2020-12-04T00:31:00.000Z";
    show(status({ ...FAILED, retryAt: past }));
    const failure = await note();
    const text = `A retry was due ${dateTime(past)}. This update PR still hasn't opened.`;
    expect(failure.getByText(text)).toBeTruthy();
    expect(failure.queryByText(/tries again/)).toBeNull();
  });

  it.each([
    [
      "TheRetryFailed",
      { retried: true },
      "The one retry failed too. The App won't retry it again.",
    ],
    ["ACauseNeverRetried", { cause: "other" }, "The App doesn't retry this kind of error."],
    ["NoRetryQueued", {}, "A retry couldn't be queued, so the App won't retry it."],
  ] as const)("Given%s_WhenShown_ThenTheCardSaysSo", async (_, over, text) => {
    show(status({ ...FAILED, retryAt: null, ...over }));
    expect((await note()).getByText(text)).toBeTruthy();
  });

  it("GivenNoFailure_WhenShown_ThenThereIsNoFailureLine", async () => {
    show(status(null));
    expect(await screen.findByRole("button", { name: "Open update PR" })).toBeTruthy();
    expect(screen.queryByRole("group", { name })).toBeNull();
    expect(screen.queryByText(/automatic update PR couldn't open/)).toBeNull();
  });

  it("GivenAFailure_WhenTheUpdatePrOpens_ThenTheFailureGoesAndThePrStaysLinked", async () => {
    const api = show(status(FAILED), status(null, { ...PR, current: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Open update PR" }));
    // After the fresh read, which holds the open PR.
    const link = await screen.findByRole("link", { name: "Review and merge PR #7" });
    expect(api.readsAfter()).toBeGreaterThan(0);
    expect(link.getAttribute("href")).toBe(PR.url);
    expect(screen.queryByRole("group", { name })).toBeNull();
  });

  it("GivenTheFreshReadStillHoldsTheFailure_WhenTheUpdatePrOpens_ThenItIsHidden", async () => {
    // The API couldn't list the open PRs: the PR's own link stays, the failure doesn't come back.
    const api = show(status(FAILED));
    fireEvent.click(await screen.findByRole("button", { name: "Open update PR" }));
    const link = await screen.findByRole("link", { name: /PR #7 opened/ });
    await waitFor(() => expect(api.readsAfter()).toBeGreaterThan(0));
    expect(link.getAttribute("href")).toBe(PR.url);
    expect(screen.queryByRole("group", { name })).toBeNull();
  });
});
