import { readFileSync } from "node:fs";
import type { OnboardingStep, ProvingRefine } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { stepStatus } from "./onboarding";
import { stepOwner } from "./onboarding-owner";
import {
  terraformEnvironmentsStep,
  terraformEnvironmentUses,
  type TerraformEnvironmentFact,
} from "./onboarding-terraform";

/** AI-1483: the Terraform approvals setup step, and which workflow jobs use its environments. */

const LINK = { label: "Open environments", url: "https://github.com/a/b/settings/environments" };
const refine = { status: "none", candidate: null } as unknown as ProvingRefine;

const right = (name: TerraformEnvironmentFact["name"]): TerraformEnvironmentFact => ({
  name,
  state: "right",
  detail: null,
  missingSecrets: [],
});
const ALL = [right("plan-approval"), right("plan"), right("apply-approval"), right("apply")];

/** The step with its status and owner, `over` replacing the `apply` environment's fact. */
function decide(
  over: Partial<TerraformEnvironmentFact> = {},
  { deployDone = true, marked = false, filesMerged = true } = {},
) {
  const value = [...ALL.slice(0, 3), { ...right("apply"), ...over }];
  const spec = terraformEnvironmentsStep({
    fact: { kind: "read", value },
    why: null,
    filesMerged,
    deployDone,
    link: LINK,
  });
  return finish(spec, marked);
}

function finish(spec: ReturnType<typeof terraformEnvironmentsStep>, marked = false) {
  const status = stepStatus(spec.how, spec.checks, marked);
  const mark = marked ? { by: "andy@example.com", at: "2026-12-31T00:00:00.000Z" } : null;
  const step: Omit<OnboardingStep, "owner" | "label"> = { ...spec, status, marked: mark };
  return { ...step, owner: stepOwner(step, refine, true) };
}

describe("terraformEnvironmentsStep", () => {
  it("GivenAllFourRight_WhenDecided_ThenDoneWithACheckEachAndNoCommand", () => {
    const s = decide();
    expect(s).toMatchObject({ status: "done", owner: "system", link: null, commands: [] });
    expect(s.checks.map((c) => c.label.split(":")[0])).toEqual([
      "Environment plan-approval",
      "Environment plan",
      "Environment apply-approval",
      "Environment apply",
    ]);
  });

  it("GivenAMissingOne_WhenThePlatformFilesPrIsNotMerged_ThenItIsTheAppsWithNothingForAndy", () => {
    const s = decide({ state: "app_creates" }, { filesMerged: false });
    expect(s).toMatchObject({ status: "not_yet", owner: "system", link: null });
    expect(s.checks[3]?.detail).toContain("the App creates it");
  });

  it("GivenAMissingOne_WhenThePlatformFilesAreMerged_ThenAndyHasACardWithALinkThatHoldsNothing", () => {
    // The project was set up before AI-1483, or the create failed: no merge may ever come.
    const s = decide({ state: "app_creates" });
    expect(s).toMatchObject({ status: "not_yet", owner: "andy", link: LINK, canWait: true });
    expect(s.checks[3]?.detail).toContain("create it in the browser");
    expect(decide({ state: "app_creates" }, { marked: true }).status).toBe("not_yet");
  });

  it.each(["app_creates", "needs_andy"] as const)(
    "GivenAnEnvironment%sAndAnUnsetSecret_WhenMarked_ThenTheMarkDoesNotHideTheEnvironment",
    (state) => {
      const over = { state, detail: "it has no reviewer", missingSecrets: ["OPTIONAL"] };
      for (const marked of [false, true]) {
        const s = decide(over, { marked });
        expect(s).toMatchObject({ status: "not_yet", owner: "andy", link: LINK });
        expect(s.checks.at(-1)?.detail).toContain("OPTIONAL not set in apply");
        expect(s.checks.at(-1)?.detail).not.toContain("mark this step done");
      }
    },
  );

  it("GivenADifference_WhenDecided_ThenItIsAndysWithTheReasonAndLinkAndNoMarkHidesIt", () => {
    const over = { state: "needs_andy", detail: "it isn't limited to main" } as const;
    const s = decide(over);
    expect(s).toMatchObject({ status: "not_yet", owner: "andy", link: LINK });
    expect(s.canWait).toBeUndefined();
    expect(s.checks[3]?.detail).toBe("apply: it isn't limited to main");
    expect(decide(over, { marked: true }).status).toBe("not_yet");
  });

  it("GivenAMissingSecret_WhenTheGuidedDeployHasNotRun_ThenThatStepSetsIt", () => {
    const s = decide({ missingSecrets: ["TFVARS_INFRA"] }, { deployDone: false });
    expect(s).toMatchObject({ status: "not_yet", owner: "system" });
    expect(s.checks.at(-1)?.detail).toContain("the guided deploy sets it");
  });

  it("GivenAMissingSecret_WhenTheDeployIsDone_ThenAndyIsNamedItAndMayMarkTheStep", () => {
    const over = { missingSecrets: ["TFVARS_INFRA"] };
    const s = decide(over);
    expect(s).toMatchObject({ status: "unknown", owner: "andy", link: LINK });
    expect(s.checks.at(-1)?.detail).toContain("TFVARS_INFRA not set in apply");
    expect(decide(over, { marked: true }).status).toBe("done");
  });

  it("GivenNoTerraform_WhenDecided_ThenDoneWithNothingToSetUp", () => {
    const input = { why: null, filesMerged: true, deployDone: true, link: LINK };
    const s = finish(terraformEnvironmentsStep({ ...input, fact: { kind: "read", value: [] } }));
    expect(s).toMatchObject({ status: "done", owner: "system" });
  });

  it.each([
    [{ kind: "unknown", error: "read environment plan: HTTP 403" } as const, null],
    [undefined, "read environment plan: HTTP 403"],
  ])("GivenAFailedRead_WhenDecided_ThenItCantTellAndSaysWhy", (fact, why) => {
    const s = finish(
      terraformEnvironmentsStep({ fact, why, filesMerged: true, deployDone: true, link: LINK }),
    );
    expect(s.status).toBe("unknown");
    expect(s.checks[0]?.detail).toBe("read environment plan: HTTP 403");
  });
});

describe("terraformEnvironmentUses", () => {
  it("GivenTheTemplatesApplyWorkflow_WhenRead_ThenItsJobsAndSecretsAreFound", () => {
    const path = "../../../template/.github/workflows/terraform-apply.yml";
    const uses = terraformEnvironmentUses(readFileSync(new URL(path, import.meta.url), "utf8"));
    expect(uses).toEqual([
      { environment: "apply", secrets: ["TFVARS_INFRA"] },
      { environment: "apply", secrets: ["TFVARS_INFRA"] },
      { environment: "apply-approval", secrets: ["TFVARS_INFRA"] },
    ]);
  });

  it.each([
    ["environment: plan"],
    ['environment: "plan" # waits'],
    ["environment: { name: plan, url: https://x }"],
    ["environment:\n      name: 'plan'\n      url: https://x"],
  ])("GivenAJobWith%j_WhenRead_ThenPlanIsNamed", (text) => {
    const file = `jobs:\n  a:\n    runs-on: x\n    ${text}\n    steps: []\n`;
    expect(terraformEnvironmentUses(file)).toEqual([{ environment: "plan", secrets: [] }]);
  });

  it.each([
    ["no jobs", "on: push\n"],
    ["another environment", "jobs:\n  a:\n    environment: planning\n"],
    ["a comment", "jobs:\n  a:\n    # environment: plan\n    steps: []\n"],
    [
      "an action's input",
      "jobs:\n  a:\n    steps:\n      - uses: x\n        with:\n          environment: plan\n",
    ],
  ])("GivenAWorkflowWith%s_WhenRead_ThenNoneIsNamed", (_, file) => {
    expect(terraformEnvironmentUses(file)).toEqual([]);
  });

  it("GivenTwoJobs_WhenRead_ThenEachKeepsItsOwnSecretsWithoutTheRunsToken", () => {
    const file = [
      "jobs:",
      "  test:",
      "    env: { X: '${{ secrets.OTHER }}' }",
      "  plan:",
      "    environment: plan",
      "    env:",
      "      A: ${{ secrets.TF_VAR_A }}",
      "      B: ${{ secrets.GITHUB_TOKEN }}",
    ].join("\n");
    expect(terraformEnvironmentUses(file)).toEqual([
      { environment: "plan", secrets: ["TF_VAR_A"] },
    ]);
  });
});
