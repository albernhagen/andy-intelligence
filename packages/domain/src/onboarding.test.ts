import { readFileSync } from "node:fs";
import {
  TERRAFORM_ENVIRONMENTS,
  type OnboardingStepKey,
  type ProvingRefine,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { BASELINE_CLI as PINNED_CLI } from "../../../platform/baseline/files.mjs";
import { BASELINE_FILES, BASELINE_SOURCE_PATHS, BASELINE_SOURCE_REPO } from "./setup-checklist";
import {
  ADMIN_GRANT_RUNBOOK,
  BASELINE_CLI,
  baselinePrFact,
  SOURCE_DIRS,
  missingBaselineFiles,
  onboarding,
  onboardingCommands,
  repoLimits,
  stepStatus,
  type OnboardingFacts,
  type OnboardingRepoFacts,
} from "./onboarding";
import { AGENT_TOKEN_RUNBOOK } from "./onboarding-agent-token";
import { canOpen, nextStep, setupSteps, waitingOn, type SetupFacts } from "./setup-steps";

const REPO = "albernhagen/widgets";
const AT = "2026-11-25T12:00:00.000Z";

/** Folder listings holding every platform file plus the limits' files. */
function allFiles() {
  const files: Record<string, string[]> = { "": ["pnpm-lock.yaml", ".nvmrc", "package.json"] };
  for (const path of BASELINE_FILES) {
    const cut = path.lastIndexOf("/");
    const dir = cut < 0 ? "" : path.slice(0, cut);
    (files[dir] ??= []).push(path.slice(cut + 1));
  }
  return files;
}

const readRepo = (over: Partial<Extract<OnboardingRepoFacts, { kind: "read" }>> = {}) =>
  ({
    kind: "read",
    repo: REPO,
    private: false,
    defaultBranch: "main",
    files: allFiles(),
    ruleset: { kind: "read", value: true },
    environment: { kind: "read", value: { exists: true, mainOnly: true } },
    actions: { kind: "read", value: { allowed: true, readOnly: true } },
    reviewed: { kind: "read", value: true },
    secrets: { kind: "unknown", error: "the GitHub App may not read actions/secrets" },
    terraform: { kind: "read", value: [] },
    deployWorkflows: { kind: "read", value: [] },
    ownWorkflows: [],
    baselinePr: null,
    appAccess: null,
    ...over,
  }) satisfies OnboardingRepoFacts;

const noRefine: ProvingRefine = {
  runId: null,
  ticketKey: null,
  status: "none",
  url: null,
  error: null,
  candidate: null,
};

function facts(over: Partial<OnboardingFacts> = {}): OnboardingFacts {
  return {
    repoCount: 1,
    repo: readRepo(),
    appInstallUrl: "https://github.com/apps/andy-ai/installations/new",
    refine: {
      ...noRefine,
      runId: "r1",
      ticketKey: "WID-1",
      status: "succeeded",
      url: "https://github.com/albernhagen/widgets/actions/runs/1",
    },
    buildEnabled: true,
    autoRefine: true,
    deployKind: "none",
    deployWorkflow: null,
    deployed: false,
    marks: {
      reusable_workflows: { by: "andy@example.com", at: AT },
      reviewer_token: { by: "andy@example.com", at: AT },
      agent_environment: { by: "andy@example.com", at: AT },
    },
    routingConfirmed: { kind: "read", value: true },
    agentToken: null,
    readAt: AT,
    ...over,
  };
}

const step = (o: ReturnType<typeof onboarding>, key: OnboardingStepKey) =>
  o.steps.find((s) => s.key === key)!;

describe("onboarding", () => {
  it("GivenEveryFactAndMark_WhenDecided_ThenEveryRunbookStepIsDoneInOrder", () => {
    const o = onboarding(facts());

    expect(o.complete).toBe(true);
    expect(o.steps.map((s) => s.key)).toEqual([
      "repo_app",
      "baseline_pr",
      "repo_settings",
      "deploy_env",
      "terraform_environments",
      "reusable_workflows",
      "reviewer_token",
      "agent_environment",
      "model_routing",
      "proving_refine",
      "builds_on",
    ]);
    expect(o.steps.every((s) => s.status === "done")).toBe(true);
    expect(o.limits.every((l) => l.status === "ok")).toBe(true);
  });

  it.each([
    [
      { kind: "read", value: false },
      "not_yet",
      "save the routing shown, or change it in project settings → Models",
    ],
    [{ kind: "read", value: true }, "done", null],
    // The read failed: the step can't tell, and no mark stands in for it.
    [
      { kind: "unknown", error: "the routing store timed out" },
      "unknown",
      "the routing store timed out",
    ],
    // No routing store: every task runs on the built-in routing, so there is nothing to confirm.
    [null, "done", null],
  ] as const)(
    "GivenRoutingConfirmed%j_WhenDecided_ThenTheRoutingStepIs%s",
    (routingConfirmed, status, detail) => {
      const routing = step(onboarding(facts({ routingConfirmed })), "model_routing");

      expect(routing).toMatchObject({ status, how: "live", marked: null, commands: [] });
      expect(routing.checks[0]?.detail).toBe(detail);
    },
  );

  it("GivenTheRoutingStepMarked_WhenDecided_ThenTheMarkDoesNotCount", () => {
    const marks = { model_routing: { by: "andy@example.com", at: AT } } as never;

    const o = onboarding(facts({ routingConfirmed: { kind: "read", value: false }, marks }));

    expect(step(o, "model_routing")).toMatchObject({ status: "not_yet", marked: null });
    expect(o.complete).toBe(false);
  });

  it("GivenEveryFactAndMark_WhenDecided_ThenEachStepCarriesItsOwner", () => {
    // AI-566: the App's steps are the system's; marks and the always-Andy steps are his.
    const owners = Object.fromEntries(onboarding(facts()).steps.map((s) => [s.key, s.owner]));
    expect(owners).toMatchObject({
      repo_app: "system",
      baseline_pr: "andy",
      repo_settings: "system",
      reusable_workflows: "andy",
      model_routing: "system",
      proving_refine: "system",
      builds_on: "andy",
    });
  });

  it("GivenARepo_WhenDecided_ThenEveryCommandHasTheRepoFilledIn", () => {
    const commands = onboardingCommands(facts()).map((c) => c.text);

    // AI-566: Add project picks the repo; no create or onboard command is left.
    expect(commands.some((c) => c.includes("gh repo create") || c.includes(" onboard "))).toBe(
      false,
    );
    expect(commands).toContain(`${BASELINE_CLI} token ${REPO}`);
    expect(commands.filter((c) => c.includes("<owner>"))).toEqual([]);
  });

  it.each(["repo_settings", "reusable_workflows"] as const)(
    "GivenARepo_WhenDecided_ThenStep%sShowsNoCommandAndSaysTheAppAppliesIt",
    (key) => {
      // AI-564: the App applies the settings when the platform files PR merges.
      const s = step(onboarding(facts()), key);
      expect(s.commands).toEqual([]);
      expect(s.instruction).toContain("The App applies these when the platform files PR merges");
    },
  );

  it("GivenTheTokenSyncConfigured_WhenDecided_ThenTheAgentEnvironmentShowsNoCommand", () => {
    for (const agentToken of [
      { token: "stored", problem: null },
      { token: "not_stored", problem: null },
    ] as const) {
      const s = step(onboarding(facts({ agentToken })), "agent_environment");
      expect(s.commands).toEqual([]);
      expect(s.instruction).toContain("The App creates it when the platform files PR merges");
    }
  });

  it("GivenTheAppMayNotReadTheRulesets_WhenDecided_ThenTheStepLinksTheAdministrationGrant", () => {
    const repo = readRepo({
      ruleset: { kind: "unknown", error: "the GitHub App may not read rulesets" },
    });
    expect(step(onboarding(facts({ repo })), "repo_settings").link?.url).toBe(ADMIN_GRANT_RUNBOOK);
  });

  it("GivenARepo_WhenDecided_ThenEachHandStepLinksToItsGitHubPage", () => {
    const o = onboarding(facts());

    expect(step(o, "reusable_workflows").link?.url).toBe(
      `https://github.com/${REPO}/settings/actions`,
    );
    expect(step(o, "reviewer_token").link?.url).toBe(
      `https://github.com/${REPO}/settings/secrets/actions`,
    );
    expect(step(o, "agent_environment").link?.url).toBe(
      `https://github.com/${REPO}/settings/environments`,
    );
    // The App sees the repo: nothing to install.
    expect(step(o, "repo_app").link).toBeNull();
  });

  it("GivenNoMarks_WhenDecided_ThenTheEnvironmentStepIsNotYetAndShowsNoMark", () => {
    const o = onboarding(facts({ marks: {} }));

    expect(step(o, "agent_environment")).toMatchObject({ status: "not_yet", marked: null });
    expect(o.complete).toBe(false);
  });

  describe("steps read live since AI-446", () => {
    const cantRead = { kind: "unknown", error: "the GitHub App may not read it" } as const;

    it("GivenTheSettingsAndAReviewRead_WhenDecided_ThenBothStepsAreDoneWithoutAMark", () => {
      const o = onboarding(facts({ marks: {} }));
      expect(step(o, "reusable_workflows")).toMatchObject({ status: "done", how: "live" });
      expect(step(o, "reviewer_token")).toMatchObject({ status: "done", how: "live" });
    });

    it("GivenActionsNotAllowed_WhenMarkedDone_ThenTheStepStaysNotYetAndNamesTheCheck", () => {
      const repo = readRepo({
        actions: { kind: "read", value: { allowed: false, readOnly: true } },
      });
      const s = step(onboarding(facts({ repo })), "reusable_workflows");
      expect(s.status).toBe("not_yet");
      expect(s.checks.map((c) => c.status)).toEqual(["not_yet", "done"]);
    });

    it("GivenTheAppMayNotReadActionsSettings_WhenDecided_ThenUnknownAndAMarkCounts", () => {
      const repo = readRepo({ actions: cantRead });
      expect(step(onboarding(facts({ repo, marks: {} })), "reusable_workflows").status).toBe(
        "unknown",
      );
      expect(step(onboarding(facts({ repo })), "reusable_workflows").status).toBe("done");
    });

    it("GivenNoReviewSeen_WhenDecided_ThenUnknownNotNotYetAndAMarkCounts", () => {
      // The token may be set with no pull request reviewed yet: never a "no".
      for (const reviewed of [{ kind: "read", value: false } as const, cantRead]) {
        const repo = readRepo({ reviewed });
        const s = step(onboarding(facts({ repo, marks: {} })), "reviewer_token");
        expect(s.status).toBe("unknown");
        expect(s.checks[0]?.detail).toBeTruthy();
        expect(step(onboarding(facts({ repo })), "reviewer_token").status).toBe("done");
      }
    });

    it("GivenTheRepoCantBeRead_WhenDecided_ThenBothStepsAreUnknown", () => {
      const o = onboarding(
        facts({ repo: { kind: "error", repo: REPO, error: "boom" }, marks: {} }),
      );
      expect(step(o, "reusable_workflows").status).toBe("unknown");
      expect(step(o, "reviewer_token").status).toBe("unknown");
    });
  });

  describe("agent token held by the control plane (AI-565)", () => {
    const secrets = (repo: boolean, environment: boolean) =>
      ({ kind: "read", value: { repo, environment } }) as const;
    const stored = { token: "stored", problem: null } as const;

    it("GivenTheTokenStoredAndBothSecretsSet_WhenDecided_ThenBothStepsDoneWithNoCommandOrMark", () => {
      const o = onboarding(
        facts({ repo: readRepo({ secrets: secrets(true, true) }), agentToken: stored, marks: {} }),
      );
      for (const key of ["reviewer_token", "agent_environment"] as const) {
        const s = step(o, key);
        expect(s.status).toBe("done");
        expect(s.commands).toEqual([]);
        expect(s.how).toBe("live");
      }
      expect(onboardingCommands(facts({ agentToken: stored })).map((c) => c.text)).not.toContain(
        `${BASELINE_CLI} token ${REPO}`,
      );
    });

    it("GivenTheRepoSecretRemovedAndReviewHoldingIt_WhenDecided_ThenTheReviewerTokenIsDone", () => {
      // AI-1274: once the sync deletes the repo secret, the review environment's copy counts.
      const o = onboarding(
        facts({
          repo: readRepo({
            secrets: { kind: "read", value: { repo: false, environment: true, review: true } },
          }),
          agentToken: stored,
          marks: {},
        }),
      );
      expect(step(o, "reviewer_token").status).toBe("done");
    });

    it("GivenTheTokenStoredAndASecretMissing_WhenDecided_ThenNotYetAndTheControlPlaneWritesIt", () => {
      const o = onboarding(
        facts({ repo: readRepo({ secrets: secrets(false, false) }), agentToken: stored }),
      );
      for (const key of ["reviewer_token", "agent_environment"] as const) {
        const s = step(o, key);
        expect(s.status).toBe("not_yet");
        expect(s.commands).toEqual([]);
        expect(s.checks.at(-1)?.detail).toMatch(/within 30 minutes/);
      }
    });

    it.each([
      ["secrets_permission", "reviewer_token", "Secrets"],
      ["environments_permission", "agent_environment", "Environments"],
    ] as const)(
      "GivenTheAppLacks%s_WhenDecided_ThenTheStepNamesItAndLinksTheGrantStep",
      (problem, key, grant) => {
        const s = step(
          onboarding(
            facts({
              repo: readRepo({ secrets: secrets(false, false) }),
              agentToken: { token: "stored", problem },
            }),
          ),
          key,
        );
        expect(s.checks.at(-1)?.detail).toContain(`lacks ${grant}: write`);
        expect(s.link?.url).toBe(AGENT_TOKEN_RUNBOOK.grant);
      },
    );

    it("GivenNoTokenStored_WhenDecided_ThenTheStepSaysSoLinksTheStoreStepAndKeepsTheCommand", () => {
      const s = step(
        onboarding(
          facts({
            repo: readRepo({ secrets: secrets(false, false) }),
            agentToken: { token: "not_stored", problem: null },
          }),
        ),
        "reviewer_token",
      );
      expect(s.status).toBe("not_yet");
      expect(s.checks[0]).toMatchObject({ label: expect.stringMatching(/holds the Claude token/) });
      expect(s.link?.url).toBe(AGENT_TOKEN_RUNBOOK.store);
      expect(s.commands.map((c) => c.text)).toEqual([`${BASELINE_CLI} token ${REPO}`]);
    });

    it("GivenTheSecretSetByHandBeforeTheTokenWasStored_WhenDecided_ThenDone", () => {
      const s = step(
        onboarding(
          facts({
            repo: readRepo({ secrets: secrets(true, true) }),
            agentToken: { token: "not_stored", problem: null },
            marks: {},
          }),
        ),
        "reviewer_token",
      );
      expect(s.status).toBe("done");
    });

    it("GivenTheRunbookAnchors_WhenRead_ThenEachHeadingExists", () => {
      const runbook = readFileSync(
        new URL("../../../docs/runbooks/github-app.md", import.meta.url),
        "utf8",
      );
      const anchors = runbook
        .split("\n")
        .filter((l) => l.startsWith("## "))
        .map((l) =>
          l
            .slice(3)
            .toLowerCase()
            .replace(/[^a-z0-9 -]/g, "")
            .replace(/ /g, "-"),
        );
      for (const url of Object.values(AGENT_TOKEN_RUNBOOK)) {
        expect(anchors).toContain(url.split("#")[1]);
      }
    });
  });

  it("GivenAMark_WhenDecided_ThenTheStepShowsWhoMarkedItByHand", () => {
    const o = onboarding(facts());

    expect(step(o, "reviewer_token").marked).toEqual({ by: "andy@example.com", at: AT });
    expect(step(o, "repo_app").marked).toBeNull();
  });

  it("GivenTheEnvironmentIsMissing_WhenMarkedDone_ThenTheStepStaysNotYet", () => {
    const o = onboarding(
      facts({
        repo: readRepo({
          environment: { kind: "read", value: { exists: false, mainOnly: false } },
        }),
      }),
    );

    expect(step(o, "agent_environment").status).toBe("not_yet");
  });

  it("GivenTheAppIsNotInstalled_WhenDecided_ThenRepoStepIsNotYetAndLaterLiveStepsAreUnknown", () => {
    const o = onboarding(facts({ repo: { kind: "not_installed", repo: REPO } }));

    expect(step(o, "repo_app").status).toBe("not_yet");
    // AI-566: installing the App is Andy's card, with the install link.
    expect(step(o, "repo_app")).toMatchObject({ owner: "andy", commands: [] });
    expect(step(o, "repo_app").link?.url).toBe("https://github.com/apps/andy-ai/installations/new");
    expect(step(o, "baseline_pr").status).toBe("unknown");
    expect(step(o, "repo_settings").checks[0]?.detail).toMatch(/install it first/);
    expect(o.limits.filter((l) => l.key !== "one_repo").map((l) => l.status)).toEqual(
      Array(4).fill("unknown"),
    );
  });

  it("GivenAMissingAgentRunWorkflow_WhenDecided_ThenTheBaselineStepNamesIt", () => {
    const files = allFiles();
    files[".github/workflows"] = files[".github/workflows"]!.filter((f) => f !== "agent-run.yml");
    const o = onboarding(facts({ repo: readRepo({ files }) }));

    expect(step(o, "baseline_pr").status).toBe("not_yet");
    expect(step(o, "baseline_pr").checks[0]).toMatchObject({
      label: "agent-run.yml on main",
      status: "not_yet",
    });
  });

  it("GivenTheSourcePaths_WhenTheirFoldersAreListed_ThenSourceDirsNamesEachOnce", () => {
    const dirs = Object.values(BASELINE_SOURCE_PATHS).map((p) => p.slice(0, p.lastIndexOf("/")));
    expect([...SOURCE_DIRS].sort()).toEqual([...new Set(dirs)].sort());
  });

  it("GivenThePlatformFilesSourceRepo_WhenFilesAreAtTheirSourcePaths_ThenTheBaselineStepIsDone", () => {
    // AI-747: the source keeps templated files under template/ and platform/procedures/.
    const files: Record<string, string[]> = allFiles();
    files[".github/workflows"] = files[".github/workflows"]!.filter((f) => f !== "e2e.yml");
    delete files["docs"];
    files["template/.github/workflows"] = ["e2e.yml"];
    files["platform/procedures"] = ["plain-writing.md", "pre-push-review.md", "ui-critique.md"];

    const source = onboarding(facts({ repo: readRepo({ repo: BASELINE_SOURCE_REPO, files }) }));
    expect(step(source, "baseline_pr").status).toBe("done");
    // Any other repo needs them at their managed paths.
    const other = onboarding(facts({ repo: readRepo({ files }) }));
    expect(step(other, "baseline_pr").status).toBe("not_yet");
    expect(missingBaselineFiles(files)).toEqual([
      ".github/workflows/e2e.yml",
      "docs/plain-writing.md",
      "docs/pre-push-review.md",
      "docs/ui-critique.md",
    ]);
    // A file at neither path is still missing in the source repo.
    files["platform/procedures"] = ["plain-writing.md"];
    expect(missingBaselineFiles(files, true)).toEqual([
      "docs/pre-push-review.md",
      "docs/ui-critique.md",
    ]);
  });

  describe("the platform files PR step: merge only (AI-563)", () => {
    const PR = { number: 7, url: `https://github.com/${REPO}/pull/7`, branch: "baseline/abc1234" };
    const ACCEPT = "https://github.com/settings/installations/9";
    const missingWorkflow = () => {
      const files = allFiles();
      files[".github/workflows"] = files[".github/workflows"]!.filter((f) => f !== "agent-run.yml");
      return files;
    };

    it("GivenTheAppsOpenBaselinePr_WhenDecided_ThenOneActionReviewAndMergeAndNoCommand", () => {
      const o = onboarding(
        facts({
          repo: readRepo({
            files: missingWorkflow(),
            baselinePr: { kind: "read", value: { kind: "registration", ...PR } },
            appAccess: { kind: "read", value: { workflows: true, acceptUrl: ACCEPT } },
          }),
        }),
      );

      const s = step(o, "baseline_pr");
      expect(s.label).toBe("Merge the platform files PR");
      expect(s.commands).toEqual([]);
      expect(s.link).toEqual({ label: "Open platform files PR #7", url: PR.url });
      expect(s.instruction).toContain("Review and merge the App's platform files PR #7");
      expect(s.instruction).not.toContain("finish");
      expect(s.checks.map((c) => c.label)).not.toContain("The App may write workflows");
    });

    it("GivenARegistrationPrFromBeforeAI563_WhenDecided_ThenTheStepAddsTheUpdatePrAfterTheMerge", () => {
      const o = onboarding(
        facts({
          repo: readRepo({
            files: missingWorkflow(),
            baselinePr: {
              kind: "read",
              value: { kind: "registration", ...PR, lacksWorkflows: true },
            },
          }),
        }),
      );

      const s = step(o, "baseline_pr");
      expect(s.commands).toEqual([]);
      expect(s.link).toEqual({ label: "Open platform files PR #7", url: PR.url });
      expect(s.instruction).toContain(
        "then open the App's update PR in project settings → Platform files",
      );
      expect(s.instruction).toContain("leaves them out");
      expect(s.checks[0]?.detail).toContain("update PR");
    });

    it("GivenNoOpenPrAndFilesStillMissing_WhenDecided_ThenTheCheckPointsToTheUpdatePr", () => {
      const o = onboarding(
        facts({
          repo: readRepo({ files: missingWorkflow(), baselinePr: { kind: "read", value: null } }),
        }),
      );

      expect(step(o, "baseline_pr").checks[0]?.detail).toContain(
        "open the App's update PR in project settings → Platform files",
      );
    });

    it("GivenTheAppsOpenUpdatePr_WhenDecided_ThenNothingToRunAndThePrIsLinked", () => {
      const url = `https://github.com/${REPO}/pull/10`;
      const o = onboarding(
        facts({
          repo: readRepo({
            files: missingWorkflow(),
            baselinePr: { kind: "read", value: { kind: "update", number: 10, url } },
          }),
        }),
      );

      const s = step(o, "baseline_pr");
      expect(s.commands).toEqual([]);
      expect(s.link).toEqual({ label: "Open update PR #10", url });
      expect(s.instruction).toContain("update PR #10");
      expect(s.status).toBe("not_yet");
    });

    it("GivenWorkflowsNotAccepted_WhenDecided_ThenTheStepSaysSoAndLinksWhereItIsAccepted", () => {
      const o = onboarding(
        facts({
          repo: readRepo({
            files: missingWorkflow(),
            baselinePr: { kind: "read", value: { kind: "registration", ...PR } },
            appAccess: { kind: "read", value: { workflows: false, acceptUrl: ACCEPT } },
          }),
        }),
      );

      const s = step(o, "baseline_pr");
      expect(s.instruction).toContain("hasn't accepted the workflows permission");
      expect(s.link).toEqual({ label: "Accept the App's permissions", url: ACCEPT });
      expect(s.commands).toEqual([]);
      expect(s.checks[0]).toMatchObject({
        label: "The App may write workflows",
        status: "not_yet",
      });
    });

    it("GivenWorkflowsNotAcceptedButEveryFileOnMain_WhenDecided_ThenTheStepIsDone", () => {
      const o = onboarding(
        facts({
          repo: readRepo({
            appAccess: { kind: "read", value: { workflows: false, acceptUrl: ACCEPT } },
          }),
        }),
      );

      expect(step(o, "baseline_pr").status).toBe("done");
    });

    it("GivenNoOpenBaselinePr_WhenDecided_ThenNoCommandAndTheStepPointsToTheUpdatePr", () => {
      const o = onboarding(
        facts({
          repo: readRepo({ files: missingWorkflow(), baselinePr: { kind: "read", value: null } }),
        }),
      );

      const s = step(o, "baseline_pr");
      expect(s.commands).toEqual([]);
      expect(s.instruction).toContain("No open platform files PR from the App");
      expect(s.link?.url).toBe(`https://github.com/${REPO}/pulls`);
    });

    it("GivenTheBaselinePrReadFailed_WhenDecided_ThenTheStepNamesTheError", () => {
      const o = onboarding(
        facts({
          repo: readRepo({
            files: missingWorkflow(),
            baselinePr: { kind: "unknown", error: "boom" },
          }),
        }),
      );

      expect(step(o, "baseline_pr").instruction).toContain(
        "Couldn't read the App's platform files PR (boom)",
      );
    });

    it("GivenOpenBaselineBranches_WhenPicked_ThenTheRegistrationPrWinsAndOtherBranchesAreIgnored", () => {
      const update = { number: 10, url: `https://github.com/${REPO}/pull/10` };
      expect(baselinePrFact([{ ...update, branch: "baseline/update-1a42244" }, PR])).toEqual({
        kind: "registration",
        number: 7,
        url: PR.url,
      });
      expect(baselinePrFact([{ ...update, branch: "baseline/update-1a42244" }])).toEqual({
        kind: "update",
        ...update,
      });
      expect(baselinePrFact([{ ...update, branch: "baseline/update-1a42244x" }])).toBeNull();
      expect(baselinePrFact([{ ...update, branch: "baseline/1a42244x" }])).toBeNull();
      expect(baselinePrFact([])).toBeNull();
    });
  });

  it("GivenARulesetReadFailed_WhenDecided_ThenTheSettingsStepIsUnknownNotDone", () => {
    const o = onboarding(facts({ repo: readRepo({ ruleset: { kind: "unknown", error: "403" } }) }));

    expect(step(o, "repo_settings")).toMatchObject({ status: "unknown" });
  });

  it("GivenARulesetReadFailed_WhenAndyMarksTheStep_ThenItIsDoneAndShowsTheMark", () => {
    const o = onboarding(
      facts({
        repo: readRepo({ ruleset: { kind: "unknown", error: "403" } }),
        marks: { repo_settings: { by: "andy@example.com", at: AT } },
      }),
    );

    expect(step(o, "repo_settings")).toMatchObject({
      status: "done",
      marked: { by: "andy@example.com" },
    });
  });

  it("GivenAMarkedLiveStep_WhenTheReadSaysNotYet_ThenTheMarkDoesNotOverrideIt", () => {
    const o = onboarding(
      facts({
        repo: readRepo({ ruleset: { kind: "read", value: false } }),
        marks: { repo_settings: { by: "andy@example.com", at: AT } },
      }),
    );

    expect(step(o, "repo_settings").status).toBe("not_yet");
  });

  it("GivenNoProjectRepo_WhenDecided_ThenCommandsUseAPlaceholderAndThereAreNoRepoLinks", () => {
    const o = onboarding(facts({ repo: { kind: "no_repo" } }));

    expect(o.repo).toBeNull();
    expect(step(o, "repo_app").commands).toEqual([]);
    // AI-566: the fix is adding a repo in project settings, not installing the App.
    expect(step(o, "repo_app").link).toBeNull();
    expect(step(o, "repo_app").instruction).toMatch(/^The project has no repo: add one/);
    expect(step(o, "reviewer_token").link).toBeNull();
  });

  it("GivenARepoReadThatFailed_WhenDecided_ThenTheRepoStepNamesTheErrorWithNoInstallLink", () => {
    const o = onboarding(facts({ repo: { kind: "error", repo: REPO, error: "GitHub 502" } }));

    expect(step(o, "repo_app").instruction).toMatch(
      /^Couldn't read the project's repo \(GitHub 502\)/,
    );
    expect(step(o, "repo_app").link).toBeNull();
  });

  it("GivenAFailedRefine_WhenDecided_ThenTheRefineStepSaysWhy", () => {
    const o = onboarding(
      facts({ refine: { ...noRefine, runId: "r2", status: "failed", error: "no credential" } }),
    );

    expect(step(o, "proving_refine").checks[0]?.detail).toBe(
      "the last refine failed: no credential",
    );
  });

  it("GivenARefineReadThatCantSeeFarEnough_WhenDecided_ThenCantTellUntilMarked", () => {
    const unseen = { ...noRefine, status: "unknown" as const };

    expect(step(onboarding(facts({ refine: unseen })), "proving_refine").status).toBe("unknown");
    const marked = onboarding(
      facts({ refine: unseen, marks: { proving_refine: { by: "andy@example.com", at: AT } } }),
    );
    expect(step(marked, "proving_refine").status).toBe("done");
  });

  it("GivenNoRefineAndAMark_WhenDecided_ThenTheMarkDoesNotOverrideIt", () => {
    const o = onboarding(
      facts({ refine: noRefine, marks: { proving_refine: { by: "andy@example.com", at: AT } } }),
    );

    expect(step(o, "proving_refine").status).toBe("not_yet");
  });
});

describe("repoLimits", () => {
  it("GivenAPrivateRepoOnAnotherBranchWithoutPnpm_WhenChecked_ThenEachFailingLimitIsNamed", () => {
    const limits = repoLimits(
      readRepo({ private: true, defaultBranch: "master", files: { "": ["package.json"] } }),
      2,
    );

    expect(limits.filter((l) => l.status === "fails").map((l) => l.key)).toEqual([
      "public",
      "main",
      "pnpm_lock",
      "nvmrc",
      "one_repo",
    ]);
    expect(limits.find((l) => l.key === "main")?.detail).toMatch(/master/);
  });
});

describe("missingBaselineFiles", () => {
  it("GivenAMissingFolder_WhenChecked_ThenEveryFileInItIsMissing", () => {
    const files = allFiles();
    delete files["scripts"];

    expect(missingBaselineFiles(files)).toEqual([
      "scripts/format-edited-file.mjs",
      "scripts/glossary.mjs",
    ]);
  });

  it("GivenNoDocsFolder_WhenChecked_ThenTheDocsGuidesAreMissing", () => {
    const files = allFiles();
    delete files["docs"];
    expect(missingBaselineFiles(files)).toEqual([
      "docs/plain-writing.md",
      "docs/pre-push-review.md",
      "docs/ui-critique.md",
    ]);
  });

  it("GivenTheGuideInDocs_WhenChecked_ThenNothingIsMissing", () => {
    expect(missingBaselineFiles(allFiles())).toEqual([]);
  });
});

describe("onboarding deploy environments (AI-109: M6.22)", () => {
  it("GivenDeployKindNone_WhenDecided_ThenTheStepIsDoneWithNothingToApply", () => {
    const s = step(onboarding(facts()), "deploy_env");
    expect(s.status).toBe("done");
    expect(s.commands).toEqual([]);
  });

  const deploying = (names: string[]) =>
    readRepo({ deployWorkflows: { kind: "read", value: names }, ownWorkflows: names });

  it("GivenDeployKindNoneAndAWorkflowThatDeploys_WhenDecided_ThenAndyIsAskedToSetTheKindOrMarkIt", () => {
    const o = onboarding(facts({ repo: deploying(["deploy-prod.yml"]) }));
    const s = step(o, "deploy_env");
    expect(s).toMatchObject({ how: "hand", status: "not_yet", owner: "andy", commands: [] });
    expect(s.instruction).toContain("deploys on push to main (deploy-prod.yml)");
    expect(s.instruction).toContain(
      "Set the deploy kind to Own workflow in project settings → Defaults",
    );
    expect(s.instruction).toContain("adds deploy.yml and replaces terraform-apply.yml");
    // AI-1517: the setting replaced the advice to mark the step done.
    expect(JSON.stringify(s)).not.toMatch(/mark this step/);
    expect(s.settings).toBe("defaults");
    expect(o.deployWorkflowFound).toBe("deploy-prod.yml");
    expect(s.checks.map((c) => c.status)).toEqual(["not_yet"]);
    expect(s.link?.url).toBe(`https://github.com/${REPO}/actions/workflows/deploy-prod.yml`);
    expect(o.complete).toBe(false);
  });

  it.each([
    ["NotYetDeployed", readRepo({ deployWorkflows: { kind: "read", value: ["deploy-prod.yml"] } })],
    ["UnreadRepo", { kind: "error", repo: REPO, error: "HTTP 502" } as const],
  ])("GivenAnOwnWorkflowProject%s_WhenDecided_ThenTheStepIsDone", (_, repo) => {
    // AI-1517: the project deploys itself, so nothing is applied or marked.
    const own = { deployKind: "own-workflow", deployWorkflow: "deploy-prod.yml" } as const;
    const s = step(onboarding(facts({ ...own, repo })), "deploy_env");
    expect(s).toMatchObject({ status: "done", owner: "system", commands: [], marked: null });
    expect(s.settings).toBeUndefined();
    expect(s.checks).toEqual([
      { label: "Deploys with its own workflow: deploy-prod.yml", status: "done", detail: null },
    ]);
    expect(s.link?.url).toBe(`https://github.com/${REPO}/actions/workflows/deploy-prod.yml`);
  });

  it("GivenTheNoticeMarkedDone_WhenDecided_ThenTheStepAndItsCheckReadDone", () => {
    const o = onboarding(
      facts({
        repo: deploying(["deploy-prod.yml"]),
        marks: { ...facts().marks, deploy_env: { by: "andy@example.com", at: AT } },
      }),
    );
    expect(step(o, "deploy_env").status).toBe("done");
    expect(step(o, "deploy_env").checks.map((c) => c.status)).toEqual(["done"]);
    expect(o.complete).toBe(true);
  });

  it("GivenManyWorkflowsThatDeploy_WhenDecided_ThenThreeAreNamedAndTheRestCounted", () => {
    const repo = deploying(["a b.yml", "b.yml", "c.yml", "d.yml", "e.yml"]);
    const s = step(onboarding(facts({ repo })), "deploy_env");
    expect(s.instruction).toContain("(a b.yml, b.yml, c.yml and 2 more)");
    expect(s.link?.url).toMatch(/\/a%20b\.yml$/);
  });

  it("GivenACloudRunProjectWithItsDeployWorkflow_WhenDecided_ThenNoNoticeShows", () => {
    const o = onboarding(facts({ deployKind: "cloud-run", repo: deploying(["deploy.yml"]) }));
    expect(step(o, "deploy_env").instruction).not.toContain("deploy.yml");
  });

  it.each([
    ["TheWorkflows", readRepo({ deployWorkflows: { kind: "unknown", error: "HTTP 502" } })],
    ["TheRepo", { kind: "error", repo: REPO, error: "HTTP 502" } as const],
  ])("Given%sCantBeRead_WhenDecided_ThenTheStepCantTellAndSaysWhy", (_, repo) => {
    const s = step(onboarding(facts({ repo })), "deploy_env");
    expect(s).toMatchObject({ status: "unknown", owner: "andy" });
    expect(s.instruction).toContain("Can't tell whether this project deploys");
    expect(s.checks[0]?.detail).toContain("HTTP 502");
    expect(JSON.stringify(s)).not.toContain("doesn't deploy");
  });

  it("GivenACloudRunProject_WhenDecided_ThenTheApplyIsAHandStepNotYetDone", () => {
    const o = onboarding(facts({ deployKind: "cloud-run" }));
    const s = step(o, "deploy_env");
    expect(s.how).toBe("hand");
    expect(s.status).toBe("not_yet");
    expect(o.complete).toBe(false);
    expect(s.commands.map((c) => c.text)).toEqual([`${BASELINE_CLI} deploy`]);
    expect(s.link?.url).toBe(`https://github.com/${REPO}/settings/variables/actions`);
  });

  it("GivenACloudRunProjectThatHasDeployed_WhenDecided_ThenTheStepIsDoneWithNoCommandToReApply", () => {
    const s = step(onboarding(facts({ deployKind: "cloud-run", deployed: true })), "deploy_env");
    expect(s.status).toBe("done");
    expect(s.commands).toEqual([]);
  });

  it("GivenACloudRunProjectMarkedDone_WhenDecided_ThenTheStepIsDone", () => {
    const o = onboarding(
      facts({
        deployKind: "cloud-run",
        marks: { ...facts().marks, deploy_env: { by: "andy@example.com", at: AT } },
      }),
    );
    expect(step(o, "deploy_env").status).toBe("done");
  });
});

describe("stepStatus", () => {
  it("GivenABothStepWhoseReadFailed_WhenMarked_ThenTheMarkStands", () => {
    expect(stepStatus("both", [{ label: "x", status: "unknown", detail: "403" }], true)).toBe(
      "done",
    );
    expect(stepStatus("both", [{ label: "x", status: "unknown", detail: "403" }], false)).toBe(
      "unknown",
    );
  });
});

describe("runbook project-env.md", () => {
  it("GivenTheDeployEnvInstruction_WhenComparedToTheRunbook_ThenEachClaimedBehaviourIsInIt", () => {
    const runbook = readFileSync(
      new URL("../../../docs/runbooks/project-env.md", import.meta.url),
      "utf8",
    );
    const s = step(onboarding(facts({ deployKind: "cloud-run" })), "deploy_env");
    expect(s.instruction).toContain("applies them after you type yes");
    expect(s.instruction).toContain("sets the repo variables");
    expect(s.instruction).toContain("Steps already done are skipped");
    expect(runbook).toContain("applies only after you type `yes`");
    expect(runbook).toContain("it sets the repo variables");
    expect(runbook).toContain("Steps already done are skipped");
    expect(runbook).toContain(`${BASELINE_CLI} deploy`);
  });
});

describe("setup of a cloud-run project already onboarded, without environment plan (AI-1483)", () => {
  // Its platform files merged before the App created `plan`, or the create failed; no PR is open.
  const terraform = TERRAFORM_ENVIRONMENTS.map((name) => ({
    name,
    state: name === "plan" ? ("app_creates" as const) : ("right" as const),
    detail: null,
    missingSecrets: [],
  }));
  const setup = (over: Partial<SetupFacts>, buildEnabled = true): SetupFacts => ({
    briefOnDefaultBranch: false,
    onboarding: onboarding(
      facts({
        deployKind: "cloud-run",
        deployed: true,
        buildEnabled,
        repo: readRepo({ terraform: { kind: "read", value: terraform } }),
      }),
    ),
    ...over,
  });
  const milestones = { total: 1, approved: 1 };

  it.each([
    ["brief", setup({})],
    ["plan", setup({ briefOnDefaultBranch: true })],
    ["builds_on", setup({ milestones }, false)],
    // Its own card comes last, so setup still ends with every environment right.
    ["terraform_environments", setup({ milestones })],
  ])("GivenItIsMissing_WhenRead_ThenItHoldsNoLaterStepAnd%sIsNext", (key, f) => {
    expect(waitingOn(f)).toBeNull();
    expect(nextStep(f)?.key).toBe(key);
    const card = setupSteps(f).find((s) => s.key === "terraform_environments")!;
    expect(card.owner).toBe("andy");
    expect(canOpen(card)).toBe(true);
    expect(step(f.onboarding, "terraform_environments").link?.url).toBe(
      `https://github.com/${REPO}/settings/environments`,
    );
  });

  it("GivenThePlatformFilesPrStillOpen_WhenRead_ThenTheMergeCreatesItWithNothingForAndy", () => {
    const repo = readRepo({ files: {}, terraform: { kind: "read", value: terraform } });
    const s = step(onboarding(facts({ deployKind: "cloud-run", repo })), "terraform_environments");
    expect(s).toMatchObject({ status: "not_yet", owner: "system", link: null });
  });
});

describe("runbook managed-project.md", () => {
  const runbook = readFileSync(
    new URL("../../../docs/runbooks/managed-project.md", import.meta.url),
    "utf8",
  );

  it("GivenTheStepsLeftToAndy_WhenCompared_ThenTheRunbookListsEachCardOfHis", () => {
    // AI-1483: every step setup still leaves to him, with why. A new card of his is added there.
    const list = runbook.split("## What setup still leaves to you")[1] ?? "";
    const mine = onboarding(facts({ deployKind: "cloud-run", buildEnabled: false })).steps.filter(
      (s) => s.owner === "andy" && !s.marked,
    );
    expect(mine.map((s) => s.key)).toContain("deploy_env");
    for (const s of mine) expect(list).toContain(s.label);
  });

  it("GivenTheTerraformEnvironments_WhenSetUp_ThenNeitherTheAppNorTheRunbookAsksForACommand", () => {
    const s = step(onboarding(facts({ deployKind: "cloud-run" })), "terraform_environments");
    expect(s.commands).toEqual([]);
    expect(runbook).not.toMatch(/pnpm (plan|apply)-env/);
  });

  it("GivenTheStepsCommands_WhenCompared_ThenTheRunbookHasEachOne", () => {
    // The runbook is the source the UI matches: each command, with the runbook's placeholder.
    const commands = onboardingCommands(
      facts({ repo: { kind: "no_repo" }, deployKind: "cloud-run" }),
    ).map((c) => c.text);
    for (const command of commands) expect(runbook).toContain(command);
  });
});

describe("BASELINE_CLI", () => {
  it("GivenTheCliPin_WhenCompared_ThenSameTagAsTheBaselineScripts", () => {
    expect(BASELINE_CLI).toBe(PINNED_CLI);
    expect(BASELINE_CLI).toMatch(/#v\d+\.\d+\.\d+$/);
  });
});
