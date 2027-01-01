import { readFileSync } from "node:fs";
import { deployWorkflows } from "@andy/domain";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/** AI-1505: which of a repo's workflows deploy on push to its default branch. */

const decide = (files: Record<string, string | null>, branch = "main") =>
  deployWorkflows(
    parse,
    Object.entries(files).map(([name, text]) => ({ name, text })),
    branch,
  );
const deploys = (name: string, text: string, branch = "main") => {
  const fact = decide({ [name]: text }, branch);
  return fact.kind === "read" ? fact.value.length === 1 : fact.error;
};
/** A workflow with these triggers, steps and name; the other lines ship nothing. */
const workflow = (on: string, steps = "- run: ./ship.sh", name = "Deploy") =>
  `name: ${name}\non: ${on}\njobs:\n  a:\n    runs-on: x\n    steps:\n      ${steps}\n`;
const template = (file: string) =>
  readFileSync(new URL(`../../../template/.github/workflows/${file}`, import.meta.url), "utf8");

describe("deployWorkflows: when a workflow runs", () => {
  it.each([
    ["push", true],
    ["[pull_request, push]", true],
    ["{ push: }", true],
    ["{ push: { branches: [main] } }", true],
    ["{ push: { branches: main } }", true],
    ["{ push: { branches: ['**'] } }", true],
    ["{ push: { branches: ['ma*', '!develop'] } }", true],
    ["{ push: { paths: ['apps/**'] } }", true],
    ["{ push: { branches-ignore: [develop] } }", true],
    ["{ push: { branches: [main], tags: ['v*'] } }", true],
    ["{ push: { branches: [develop, 'release/**'] } }", false],
    ["{ push: { branches: ['**', '!main'] } }", false],
    ["{ push: { branches-ignore: ['ma*'] } }", false],
    ["{ push: { tags: ['v*'] } }", false],
    ["pull_request", false],
    ["{ pull_request: { branches: [main] } }", false],
    ["{ schedule: [{ cron: '0 0 * * *' }] }", false],
    ["workflow_dispatch", false],
    ["{ workflow_call: , workflow_dispatch: }", false],
  ])("GivenOn%s_WhenDecided_ThenItCounts:%s", (on, expected) => {
    // The `push` in the script must not count as a trigger.
    expect(deploys("x.yml", workflow(on, "- run: git push && ./ship.sh"))).toBe(expected);
  });

  it("GivenAnotherDefaultBranch_WhenDecided_ThenItsPushesCount", () => {
    expect(deploys("x.yml", workflow("{ push: { branches: [trunk] } }"), "trunk")).toBe(true);
    expect(deploys("x.yml", workflow("{ push: { branches: [main] } }"), "trunk")).toBe(false);
  });
});

describe("deployWorkflows: what a workflow does", () => {
  it.each([
    ["the file name", "deploy-prod.yml", "CD", "- run: ./x.sh"],
    ["the file name with _", "prod_deploy.yaml", "CD", "- run: ./x.sh"],
    ["the workflow's name", "cd.yml", "Build and Deploy", "- run: ./x.sh"],
    ["an action", "cd.yml", "CD", "- uses: google-github-actions/deploy-cloudrun@v2"],
    ["a local action", "cd.yml", "CD", "- uses: ./.github/actions/safe-deploy"],
    ["a command", "cd.yml", "CD", "- run: |\n          gcloud run \\\n            deploy api"],
    ["Terraform and a command", "cd.yml", "CD", "- run: terraform apply && gcloud run deploy api"],
    ["Terraform and a script", "deploy.yml", "CD", "- run: terraform apply\n      - run: ./x.sh"],
    [
      "Terraform and an image",
      "deploy.yml",
      "CD",
      "- run: tofu apply\n      - uses: a/push-image@v1",
    ],
    ...[
      "cd web && firebase deploy",
      "set -e; ./ship.sh",
      'echo "$MANIFEST" | kubectl apply -f -',
      "|\n          terraform apply -auto-approve\n          ./ship.sh",
      'terraform apply && echo "$(./ship.sh)"',
      "terraform apply & ./ship.sh",
      "(cd web; ./ship.sh)",
      "if true; then URL=x ./ship.sh; fi",
    ].map((run) => [
      `Terraform and \`${run}\``,
      "deploy.yml",
      "CD",
      `- run: terraform init\n      - run: ${run.startsWith("|") ? run : `|\n          ${run}`}`,
    ]),
  ])("GivenADeployBy%s_WhenDecided_ThenItCounts", (_, file, name, steps) => {
    expect(deploys(file, workflow("push", steps, name))).toBe(true);
  });

  it.each([
    ["a longer word", "deployment-docs.yml", "Undeployed", "- run: ./x.sh"],
    ["an action's owner or version", "cd.yml", "CD", "- uses: deploybot/lint@deploy"],
    ["a comment", "cd.yml", "CD", "- run: |\n          # gcloud run deploy api\n          ls"],
    ["another gcloud command", "cd.yml", "CD", "- run: gcloud run services list # deploy"],
    ["a step's name", "cd.yml", "CD", "- name: deploy\n        run: ls"],
    [
      "Terraform only",
      "deploy-infra.yml",
      "Deploy",
      [
        "- uses: actions/checkout@v7",
        "- uses: google-github-actions/auth@v3",
        "- uses: hashicorp/setup-terraform@v3",
        "- run: echo planning",
        "- run: terraform plan",
        "- run: terraform apply -auto-approve",
      ].join("\n      "),
    ],
    [
      "Terraform in a longer script",
      "deploy-infra.yml",
      "Deploy",
      [
        "- run: |",
        "    set -euo pipefail # don't go on; stop",
        "    cd infra && terraform init 2>&1 | tee init.txt",
        "    if ! TF_LOG=info terraform plan \\",
        "      -out=plan ${{ inputs.a || '' }}; then",
        '      echo "failed; see && read the log"; exit 1',
        "    fi",
        '    URL="$(terraform output -raw url)"',
        '    echo "url=$URL" >> "$GITHUB_OUTPUT"',
      ].join("\n      "),
    ],
  ])("GivenOnly%s_WhenDecided_ThenItDoesNotCount", (_, file, name, steps) => {
    expect(deploys(file, workflow("push", steps, name))).toBe(false);
  });

  it("GivenAJobThatCallsADeployWorkflow_WhenDecided_ThenItCounts", () => {
    const text = "on: push\njobs:\n  a:\n    uses: ./.github/workflows/deploy.yml\n";
    expect(deploys("ci.yml", text)).toBe(true);
  });

  it("GivenAWorkflowNamedDeployThatOnlyCallsTerraform_WhenDecided_ThenNeitherCounts", () => {
    const files = {
      "main.yml":
        "name: Deploy\non: push\njobs:\n  a:\n    uses: ./.github/workflows/deploy-infra.yml\n",
      "deploy-infra.yml": workflow("workflow_call", "- run: terraform apply"),
    };
    expect(decide(files)).toEqual({ kind: "read", value: [] });
  });

  it("GivenThePlatformsOwnFiles_WhenDecided_ThenOnlyDeployCounts", () => {
    // terraform-apply.yml waits with an action named wait-for-deploy: that ships nothing.
    const files = ["deploy.yml", "release.yml", "terraform-apply.yml", "preview.yml"];
    const texts = Object.fromEntries(files.map((f) => [f, template(f)]));
    expect(texts["terraform-apply.yml"]).toContain("wait-for-deploy");
    expect(decide(texts)).toEqual({ kind: "read", value: ["deploy.yml"] });
  });
});

describe("deployWorkflows: deploys a push reaches through another workflow", () => {
  const read = (...value: string[]) => ({ kind: "read", value });
  const after = (filters = "") => workflow(`{ workflow_run: { workflows: [CI]${filters} } }`);
  const ci = (on: string) => workflow(on, "- run: pnpm test", "CI");
  const call = (file: string, on = "push") =>
    `on: ${on}\njobs:\n  a:\n    uses: ./.github/workflows/${file}\n`;

  it.each([
    ["CI on push", "push", ", branches: [main], types: [completed]", true],
    ["CI on push, any branch", "push", "", true],
    ["CI on push, another branch only", "push", ", branches: [develop]", false],
    ["CI on push, all but the default branch", "push", ", branches-ignore: [main]", false],
    ["CI on pull requests only", "pull_request", "", false],
  ])("GivenADeployThatFollows%s_WhenDecided_ThenItCounts:%s", (_, on, filters, expected) => {
    const files = { "deploy.yml": after(filters), "test.yml": ci(on) };
    expect(decide(files)).toEqual(expected ? read("deploy.yml") : read());
  });

  it("GivenADeployThatFollowsAWorkflowNotRead_WhenDecided_ThenItCounts", () => {
    // The platform's own ci.yml is never among the files.
    expect(decide({ "deploy.yml": after() })).toEqual(read("deploy.yml"));
  });

  it("GivenADeployTwoWorkflowsAfterThePush_WhenDecided_ThenItCounts", () => {
    const image = workflow("{ workflow_run: { workflows: [Test] } }", "- run: ./build.sh", "CI");
    const files = {
      "deploy.yml": after(),
      "image.yml": image,
      "test.yml": workflow("push", "- run: pnpm test", "Test"),
    };
    expect(decide(files)).toEqual(read("deploy.yml"));
  });

  it("GivenAPushWorkflowThatCallsOneThatShips_WhenDecided_ThenTheCallerIsNamed", () => {
    const cd = workflow("workflow_call", "- run: gcloud run deploy api", "CD");
    const files = { "main.yml": call("cd.yml"), "cd.yml": cd };
    expect(decide(files)).toEqual(read("main.yml"));
    expect(decide({ ...files, "main.yml": call("cd.yml", "pull_request") })).toEqual(read());
    const between = { "main.yml": call("mid.yml"), "mid.yml": call("cd.yml", "workflow_call") };
    expect(decide({ ...files, ...between })).toEqual(read("main.yml"));
  });

  it("GivenWorkflowsThatCallEachOther_WhenDecided_ThenItEnds", () => {
    expect(decide({ "a.yml": call("deploy.yml"), "deploy.yml": call("a.yml") })).toEqual(
      read("a.yml", "deploy.yml"),
    );
  });
});

describe("deployWorkflows: files it can't read", () => {
  const broken = "name: Deploy\non: push\njobs: [\n";

  it.each([
    ["no text", null],
    ["broken YAML", broken],
    ["a deep pattern", workflow(`{ push: { branches: ['${"**/".repeat(50_000)}x'] } }`)],
  ])("GivenAFileWith%s_WhenDecided_ThenItCantTellAndNamesIt", (_, text) => {
    expect(decide({ "deploy.yml": text, "ci.yml": "on: push\n" })).toEqual({
      kind: "unknown",
      error: "couldn't read deploy.yml",
    });
  });

  it("GivenABrokenFileAndADeploy_WhenDecided_ThenTheDeployIsNamed", () => {
    expect(decide({ "a.yml": broken, "deploy.yml": workflow("push") })).toEqual({
      kind: "read",
      value: ["deploy.yml"],
    });
  });

  it("GivenABrokenFileThatNamesNoDeploy_WhenDecided_ThenItRaisesNoDoubt", () => {
    expect(decide({ "ci.yml": "on: push\njobs: [\n" })).toEqual({ kind: "read", value: [] });
    expect(decide({ "deploy.yml": "push deploy" })).toEqual({ kind: "read", value: [] });
  });
});
