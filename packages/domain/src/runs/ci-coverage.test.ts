import { InMemoryCodeHost } from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { ciAnswers, normalCommands } from "./ci-coverage";

const REPO = "albernhagen/medi";
const reader = { parseYaml: JSON.parse, platformRepo: "albernhagen/andy-intelligence" };

describe("AI-1557: normalCommands", () => {
  it.each([
    ["pnpm run --if-present lint", ["pnpm lint"]],
    ["CI=1 go test -count=1 ./internal/feed/...", ["go test"]],
    ["go test -tags integration ./internal/store -run TestFeed", ["go test -tags=integration"]],
    ["go run honnef.co/go/tools/cmd/staticcheck@2025.1 ./...", ["staticcheck"]],
    ["cd apps/web && npx prettier --check docs/a.md 2>&1 | tail", ["prettier --check"]],
    ["Run `make staticcheck`", ["make staticcheck"]],
    ["npx eslint packages/a.ts", ["eslint"]],
    ["node scripts/a.mjs packages/b", ["node scripts/a.mjs"]],
    ["go run ./cmd/check", ["check"]],
    ["echo start; make lint || exit 1", ["make lint"]],
    ["make lint staticcheck", ["make lint", "make staticcheck"]],
    ["# only a comment", []],
  ])("GivenText_WhenNormalised_ThenTheSameCheckReadsTheSame: %s", (text, commands) => {
    expect(normalCommands(text)).toEqual(commands);
  });
});

describe("AI-1557: what CI runs on a pull request", () => {
  let host: InMemoryCodeHost;
  const workflow = (name: string, body: object) =>
    host.files.set(`.github/workflows/${name}`, JSON.stringify(body));
  const steps = (...list: object[]) => ({
    on: { pull_request: null },
    jobs: { check: { steps: list } },
  });
  const ask = async (command: string, kind: "command" | "browser" | "emulator" = "command") =>
    (await ciAnswers(host, reader, { repo: REPO, ref: "b" }, [{ command, kind, reason: "" }])).map(
      (a) => a.answer,
    );

  beforeEach(() => {
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
  });

  it("GivenTheSharedCheckAction_WhenAsked_ThenItsChecksCountAsRun", async () => {
    workflow("ci.yml", steps({ uses: `${reader.platformRepo}/platform/actions/ci-check@abc` }));
    expect(await ask("pnpm lint")).toEqual(["runs"]);
    expect(await ask("pnpm build")).toEqual(["runs"]);
    expect(await ask("make staticcheck")).toEqual(["never"]);
  });

  it("GivenOnePartOfTheSharedCheckAction_WhenAsked_ThenOnlyThatPartCounts", async () => {
    const uses = `${reader.platformRepo}/platform/actions/ci-check@abc`;
    workflow("ci.yml", steps({ uses, with: { part: "lint" } }));
    expect(await ask("pnpm lint")).toEqual(["runs"]);
    expect(await ask("pnpm test")).toEqual(["never"]);
  });

  it("GivenAScriptOrMakeTargetThatRunsIt_WhenAsked_ThenItCountsAsRun", async () => {
    workflow("ci.yml", steps({ run: "make ci\npnpm check" }));
    host.files.set("Makefile", "ci: lint\n\t@go vet ./...\nlint:\n\tstaticcheck ./...\n");
    host.files.set(
      "package.json",
      JSON.stringify({ scripts: { check: "pnpm lint && pnpm test", lint: "prettier --check ." } }),
    );
    for (const c of [
      "go vet ./...",
      "make lint",
      "staticcheck ./...",
      "npx prettier --check a/b.md",
      "pnpm prettier --check a/b.md",
    ])
      expect(await ask(c)).toEqual(["runs"]);
    expect(await ask("pnpm typecheck")).toEqual(["never"]);
  });

  it("GivenAWorkflowThatOnlyRunsAfterMerge_WhenAsked_ThenItDoesNotCount", async () => {
    workflow("deploy.yml", { on: { push: null }, jobs: { a: { steps: [{ run: "make e2e" }] } } });
    expect(await ask("make e2e")).toEqual(["never"]);
  });

  it("GivenANarrowerCiCommand_WhenAsked_ThenItDoesNotCount", async () => {
    workflow("ci.yml", steps({ run: "go test ./..." }));
    expect(await ask("go test -tags=integration ./...")).toEqual(["never"]);
    workflow("ci.yml", steps({ run: "go test -race ./..." }));
    expect(await ask("go test ./...")).toEqual(["runs"]);
  });

  it("GivenLocalActionsAndReusableWorkflows_WhenAsked_ThenTheirStepsCount", async () => {
    workflow("ci.yml", {
      on: "pull_request",
      jobs: {
        a: { uses: "./.github/workflows/shared.yml" },
        b: { steps: [{ uses: "./.github/actions/go" }] },
      },
    });
    workflow("shared.yml", { on: "workflow_call", jobs: { a: { steps: [{ run: "make lint" }] } } });
    host.files.set(
      ".github/actions/go/action.yml",
      JSON.stringify({ runs: { steps: [{ run: "make vet" }] } }),
    );
    expect(await ask("make lint")).toEqual(["runs"]);
    expect(await ask("make vet")).toEqual(["runs"]);
  });

  it("GivenAReusableWorkflowOfAnotherRepo_WhenNothingElseRunsIt_ThenTheAnswerIsUnknown", async () => {
    workflow("ci.yml", {
      on: "pull_request",
      jobs: { a: { uses: "x/y/.github/workflows/z.yml@v1" } },
    });
    expect(await ask("make lint")).toEqual(["unknown"]);
  });

  it("GivenABrowserOrEmulatorJob_WhenAsked_ThenTheKindCountsAsRun", async () => {
    workflow("ci.yml", steps({ run: "pnpm exec playwright test" }));
    expect(await ask("Open /board at 360 px", "browser")).toEqual(["runs"]);
    expect(await ask("Run the store tests", "emulator")).toEqual(["never"]);
    workflow("ci.yml", steps({ run: "firebase emulators:exec 'go test ./...'" }));
    expect(await ask("Run the store tests", "emulator")).toEqual(["runs"]);
  });

  it("GivenProseAsACommand_WhenAsked_ThenNoTicketCanComeOfIt", async () => {
    workflow("ci.yml", steps({ run: "go test ./..." }));
    for (const prose of ["Please open the page", "check $(cat .env)", "look ".repeat(30)])
      expect(await ask(prose)).toEqual(["unknown"]);
  });

  it("GivenNoWorkflowFolder_WhenAsked_ThenTheAnswerIsUnknown", async () => {
    expect(await ask("make lint")).toEqual(["unknown"]);
  });

  it("GivenAFailedRead_WhenAsked_ThenTheAnswerIsUnknown", async () => {
    host.listFiles = async () => {
      throw new Error("rate limit");
    };
    expect(await ask("make lint")).toEqual(["unknown"]);
  });
});
