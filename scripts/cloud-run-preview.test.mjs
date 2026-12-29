import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  COMMENT_MARKER,
  commentBody,
  findComment,
  generationOf,
  prNumber,
  previewTags,
  runSmoke,
  smokePreview,
  taggedPreview,
  tagsToRemove,
  upsertComment,
} from "./cloud-run-preview.mjs";

// AI-207: M6.18: PR previews. The action's logic, and the template workflow that calls it.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/cloud-run-preview.mjs");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const PREVIEW = read("template/.github/workflows/preview.yml");
const ACTION = read("platform/actions/cloud-run-preview/action.yml");

const entry = (n, generation) => ({
  tag: `pr-${n}`,
  revisionName: `app-preview-${String(generation).padStart(5, "0")}-x${n}`,
  url: `https://pr-${n}---app-preview-abc-uc.a.run.app`,
  percent: 0,
});
/** A preview service with the placeholder revision serving and one tag per [pr, generation]. */
const service = (tags) => ({
  spec: {
    template: { spec: { containers: [{ env: [{ name: "PUBLIC_URL", value: "https://p/" }] }] } },
  },
  status: {
    url: "https://app-preview-abc-uc.a.run.app",
    traffic: [
      { revisionName: "app-preview-00001-aaa", percent: 100, latestRevision: true },
      ...tags.map(([n, g]) => entry(n, g)),
      { tag: "candidate", revisionName: "app-preview-00002-bbb", percent: 0, url: "https://c" },
    ],
  },
});
const tenTags = Array.from({ length: 10 }, (_, i) => [i + 1, i + 10]);

describe("prNumber", () => {
  it("GivenAPositiveInteger_WhenParsed_ThenReturnsIt", () => {
    expect(prNumber("42")).toBe(42);
  });

  it.each(["", "0", "-1", "4.2", "1;rm", "12345678901", undefined])(
    "GivenNotAPrNumber_%s_WhenParsed_ThenThrows",
    (raw) => {
      expect(() => prNumber(raw)).toThrow("positive integer");
    },
  );
});

describe("previewTags", () => {
  it("GivenMixedTraffic_WhenRead_ThenOnlyPrTagsWithTheirGeneration", () => {
    expect(previewTags(service([[7, 12]]))).toEqual([
      {
        tag: "pr-7",
        revision: "app-preview-00012-x7",
        url: "https://pr-7---app-preview-abc-uc.a.run.app",
        generation: 12,
      },
    ]);
  });

  it("GivenACustomRevisionName_WhenGenerationRead_ThenCountsAsOldest", () => {
    expect(generationOf("app-preview-00031-abc")).toBe(31);
    expect(generationOf("custom")).toBe(-1);
  });
});

describe("tagsToRemove: at most 10 previews, oldest first (ADR-0028)", () => {
  it("GivenFewerThanTheCap_WhenANewPrDeploys_ThenRemovesNothing", () => {
    expect(tagsToRemove(service(tenTags.slice(0, 9)), { keep: "pr-99" })).toEqual([]);
  });

  it("GivenTenPreviews_WhenANewPrDeploys_ThenRemovesTheOldestFirst", () => {
    expect(tagsToRemove(service(tenTags), { keep: "pr-99" })).toEqual(["pr-1"]);
  });

  it("GivenTenPreviewsIncludingThisPr_WhenItRedeploys_ThenRemovesNothing", () => {
    expect(tagsToRemove(service(tenTags), { keep: "pr-1" })).toEqual([]);
  });

  it("GivenElevenAfterARace_WhenTrimmedAgain_ThenKeepsThisPrAndDropsTheOldestOther", () => {
    const tags = [...tenTags, [99, 50]];
    expect(tagsToRemove(service(tags), { keep: "pr-99" })).toEqual(["pr-1"]);
  });

  it("GivenOldestByGenerationNotByPrNumber_WhenTrimmed_ThenTheLeastRecentDeployGoes", () => {
    const tags = tenTags.map(([n, g]) => (n === 1 ? [1, 40] : [n, g]));
    expect(tagsToRemove(service(tags), { keep: "pr-99" })).toEqual(["pr-2"]);
  });

  it("GivenALowerCap_WhenTrimmed_ThenRemovesDownToIt", () => {
    expect(tagsToRemove(service(tenTags), { keep: "pr-99", max: 3 })).toEqual([
      "pr-1",
      "pr-2",
      "pr-3",
      "pr-4",
      "pr-5",
      "pr-6",
      "pr-7",
      "pr-8",
    ]);
  });

  it.each([0, 11, Number.NaN])("GivenCap_%s_WhenTrimmed_ThenThrows", (max) => {
    expect(() => tagsToRemove(service([]), { keep: "pr-1", max })).toThrow("1 to 10");
  });
});

describe("taggedPreview", () => {
  it("GivenTheTag_WhenRead_ThenItsUrlAndRevision", () => {
    expect(taggedPreview(service([[7, 12]]), "pr-7")).toEqual({
      url: "https://pr-7---app-preview-abc-uc.a.run.app",
      revision: "app-preview-00012-x7",
      run_url: "https://app-preview-abc-uc.a.run.app",
      public_url: "https://p",
    });
  });

  it("GivenNoSuchTag_WhenRead_ThenThrows", () => {
    expect(() => taggedPreview(service([]), "pr-7")).toThrow("no revision tagged pr-7");
  });
});

describe("the PR comment", () => {
  const live = {
    state: "live",
    tag: "pr-7",
    url: "https://pr-7---x.a.run.app",
    service: "app-preview",
    region: "us-central1",
    project: "app-prod",
    sha: "abcdef1234567890",
  };

  it("GivenALivePreview_WhenRendered_ThenUrlAndProxyCommandUnderTheMarker", () => {
    const body = commentBody(live);
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain("**Preview** of abcdef1: https://pr-7---x.a.run.app");
    expect(body).toContain(
      "gcloud run services proxy app-preview --tag pr-7 --region us-central1 --project app-prod",
    );
  });

  it("GivenNoSmokeResult_WhenRendered_ThenNoSmokeLine", () => {
    expect(commentBody(live)).not.toContain("Smoke");
  });

  it("GivenSmokePassed_WhenRendered_ThenSaysSo", () => {
    expect(commentBody({ ...live, smoke: "passed", detail: "2 of 2 checks" })).toContain(
      "Smoke checks passed (2 of 2 checks).",
    );
  });

  it("GivenSmokeFailed_WhenRendered_ThenNamesThePathAndStatusOnOneLine", () => {
    const body = commentBody({
      ...live,
      smoke: "failed",
      detail: "/health: expected 200, got HTTP 500\n`x`",
    });
    expect(body).toContain("**Smoke checks failed:** `/health: expected 200, got HTTP 500 x`");
  });

  it("GivenNoSmokeList_WhenRendered_ThenSaysTheProjectSetsNone", () => {
    expect(commentBody({ ...live, smoke: "skipped" })).toContain(
      "No smoke checks: the project sets no `DEPLOY_SMOKE_CHECKS`.",
    );
  });

  it("GivenAnUnknownSmokeResult_WhenRendered_ThenThrows", () => {
    expect(() => commentBody({ ...live, smoke: "maybe" })).toThrow("passed, failed or skipped");
  });

  it("GivenARemovedPreview_WhenRendered_ThenSaysSoUnderTheMarker", () => {
    const body = commentBody({ state: "removed", tag: "pr-7", service: "app-preview" });
    expect(body).toBe(
      `${COMMENT_MARKER}\n**Preview removed.** Tag \`pr-7\` is gone from \`app-preview\`.\n`,
    );
  });

  it("GivenComments_WhenSearched_ThenOnlyABotCommentWithTheMarkerIsOurs", () => {
    const comments = [
      { id: 1, user: { type: "User" }, body: `${COMMENT_MARKER} copied by a person` },
      { id: 2, user: { type: "Bot" }, body: "another bot" },
      { id: 3, user: { type: "Bot" }, body: `${COMMENT_MARKER}\n**Preview**` },
    ];
    expect(findComment(comments)).toBe(3);
    expect(findComment(comments.slice(0, 2))).toBeNull();
  });

  const fakeGh = (pages) => {
    const calls = [];
    const run = (args, input) => {
      calls.push({ args, input });
      return args.includes("--paginate") ? JSON.stringify(pages) : "{}";
    };
    return { calls, run };
  };

  it("GivenNoPreviewComment_WhenUpserted_ThenCreatesOne", () => {
    const { calls, run } = fakeGh([[{ id: 1, user: { type: "User" }, body: "hi" }]]);
    expect(upsertComment({ repo: "o/r", pr: 7, body: "b" }, run)).toBe("created");
    expect(calls[1].args).toEqual([
      "api",
      "-X",
      "POST",
      "repos/o/r/issues/7/comments",
      "--input",
      "-",
    ]);
    expect(JSON.parse(calls[1].input)).toEqual({ body: "b" });
  });

  it("GivenAnEarlierPreviewComment_WhenUpserted_ThenUpdatesItInPlace", () => {
    const { calls, run } = fakeGh([[], [{ id: 9, user: { type: "Bot" }, body: COMMENT_MARKER }]]);
    expect(upsertComment({ repo: "o/r", pr: 7, body: "b" }, run)).toBe("updated");
    expect(calls[1].args).toEqual([
      "api",
      "-X",
      "PATCH",
      "repos/o/r/issues/comments/9",
      "--input",
      "-",
    ]);
  });
});

describe("smokePreview: the deploy smoke checks against the pr-<n> URL (AI-889)", () => {
  const url = "https://pr-7---app-preview-abc-uc.a.run.app";
  const quiet = { delayMs: 0, log: () => {} };
  const recording = (status) => {
    const calls = [];
    const fetchImpl = async (target, init) => {
      calls.push({ target, init });
      return { status: typeof status === "function" ? status(target) : status };
    };
    return { calls, fetchImpl };
  };

  it("GivenHealthyChecks_WhenRun_ThenPassesAgainstTheTaggedUrlWithTheToken", async () => {
    const { calls, fetchImpl } = recording(200);
    const smoke = await smokePreview(
      { url: `${url}/`, publicHost: "/health 200\n/ 200", idToken: "tok" },
      { ...quiet, fetchImpl },
    );
    expect(smoke).toEqual({ result: "passed", detail: "2 of 2 checks" });
    expect(calls.map((c) => c.target)).toEqual([`${url}/health`, `${url}/`]);
    expect(calls[0].init.headers).toEqual({ authorization: "Bearer tok" });
  });

  it("GivenATokenAndCloudRunIamRefusesIt_WhenTheListExpects401_ThenFailsNotPasses", async () => {
    const fetchImpl = async () => ({
      status: 401,
      headers: new Map([["www-authenticate", 'Bearer error="invalid_token"']]),
    });
    const smoke = await smokePreview(
      { url, publicHost: "/api 401", idToken: "tok" },
      { ...quiet, fetchImpl, attempts: 1 },
    );
    expect(smoke).toEqual({
      result: "failed",
      detail:
        "/api: expected 401, got HTTP 401 (Cloud Run IAM refused the identity token) (attempt 1/1)",
    });
  });

  it("GivenOtherHostChecksAndAPublicUrl_WhenRun_ThenTheTaggedUrlUsesTheOtherHostOnes", async () => {
    const { calls, fetchImpl } = recording(401);
    const smoke = await smokePreview(
      { url, publicUrl: "https://app.example.com", publicHost: "/ 200", otherHosts: "/ 401" },
      { ...quiet, fetchImpl },
    );
    expect(smoke.result).toBe("passed");
    expect(calls[0].init.headers).toEqual({});
  });

  it("GivenOtherHostChecksButNoPublicUrl_WhenRun_ThenUsesThePublicHostOnesLikeDeployYml", async () => {
    const { fetchImpl } = recording(401);
    const smoke = await smokePreview(
      { url, publicHost: "/ 200", otherHosts: "/ 401" },
      { ...quiet, fetchImpl, attempts: 1 },
    );
    expect(smoke).toEqual({
      result: "failed",
      detail: "/: expected 200, got HTTP 401 (attempt 1/1)",
    });
  });

  it("GivenAFailingPath_WhenRetriedToTheCap_ThenFailsNamingThePathAndStatus", async () => {
    const { calls, fetchImpl } = recording((target) => (target.endsWith("/health") ? 500 : 200));
    const smoke = await smokePreview(
      { url, publicHost: "/ 200\n/health 200" },
      { ...quiet, fetchImpl, attempts: 3 },
    );
    expect(smoke).toEqual({
      result: "failed",
      detail: "/health: expected 200, got HTTP 500 (attempt 3/3)",
    });
    expect(calls).toHaveLength(4);
  });

  it.each([undefined, "", "# none yet\n"])(
    "GivenNoSmokeList_%j_WhenRun_ThenSkipsWithoutAnyRequest",
    async (publicHost) => {
      const { calls, fetchImpl } = recording(200);
      const smoke = await smokePreview({ url, publicHost }, { ...quiet, fetchImpl });
      expect(smoke.result).toBe("skipped");
      expect(calls).toHaveLength(0);
    },
  );

  it("GivenChecksButNoUrl_WhenRun_ThenThrows", async () => {
    await expect(smokePreview({ url: "", publicHost: "/ 200" }, quiet)).rejects.toThrow(
      "no preview URL to smoke test",
    );
  });

  it("GivenAMalformedSmokeList_WhenRun_ThenThrowsNamingIt", async () => {
    await expect(smokePreview({ url, publicHost: "health" }, quiet)).rejects.toThrow(
      'smoke-checks: expected "<path> <status>',
    );
  });
});

describe("runSmoke: the smoke command (AI-889)", () => {
  const url = "https://pr-7---app-preview-abc-uc.a.run.app";
  const options = (status) => ({
    delayMs: 0,
    attempts: 2,
    log: () => {},
    fetchImpl: async () => ({ status }),
  });
  const summaryFile = () => join(mkdtempSync(join(tmpdir(), "preview-smoke-")), "summary.md");

  it("GivenHealthyChecks_WhenRun_ThenWritesOutputsAndTheStepSummary", async () => {
    const summary = summaryFile();
    const outputs = [];
    const smoke = await runSmoke(
      { URL: url, SMOKE_CHECKS: "/health 200", GITHUB_STEP_SUMMARY: summary },
      options(200),
      (o) => outputs.push(o),
    );
    expect(smoke).toEqual({ result: "passed", detail: "1 of 1 checks" });
    expect(outputs).toEqual([smoke]);
    expect(readFileSync(summary, "utf8")).toBe("Preview smoke: passed, 1 of 1 checks\n");
  });

  it("GivenAFailingPath_WhenRun_ThenThrowsNamingThePathAndStatus", async () => {
    const outputs = [];
    await expect(
      runSmoke({ URL: url, SMOKE_CHECKS: "/health 200" }, options(503), (o) => outputs.push(o)),
    ).rejects.toThrow("preview smoke check failed: /health: expected 200, got HTTP 503");
    expect(outputs[0].result).toBe("failed");
  });

  it("GivenAMalformedSmokeList_WhenRun_ThenOutputsFailedNamingItAndThrows", async () => {
    const outputs = [];
    await expect(
      runSmoke({ URL: url, SMOKE_CHECKS: "health" }, options(200), (o) => outputs.push(o)),
    ).rejects.toThrow("smoke-checks:");
    expect(outputs).toEqual([
      {
        result: "failed",
        detail: 'smoke-checks: expected "<path> <status>[,<status>…]", got "health"',
      },
    ]);
  });

  it("GivenPublicUrlInEnv_WhenRun_ThenUsesTheOtherHostChecks", async () => {
    const smoke = await runSmoke(
      {
        URL: url,
        PUBLIC_URL: "https://app.example.com",
        SMOKE_CHECKS: "/ 200",
        SMOKE_CHECKS_OTHER_HOSTS: "/ 401",
      },
      options(401),
      () => {},
    );
    expect(smoke.result).toBe("passed");
  });
});

describe("the script", () => {
  const run = (command, input, extra) =>
    spawnSync(process.execPath, [SCRIPT, command], {
      encoding: "utf8",
      input: JSON.stringify(input),
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: "", ...extra },
    });

  it("GivenTenPreviews_WhenTrimRuns_ThenOutputsTheTagToRemove", () => {
    const r = run("trim", service(tenTags), { PR: "99", MAX_PREVIEWS: "10" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("remove=pr-1\n");
  });

  it("GivenABadPrNumber_WhenRun_ThenFailsBeforeReadingAnything", () => {
    const r = run("trim", service([]), { PR: "7 --all", MAX_PREVIEWS: "10" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("::error::PR number must be a positive integer");
  });

  it("GivenNoSmokeList_WhenSmokeRuns_ThenOutputsSkippedAndExitsZero", () => {
    const r = run("smoke", {}, { PR: "7", URL: "https://pr-7---x.a.run.app", SMOKE_CHECKS: "" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("result=skipped\ndetail=the project declares no smoke checks\n");
  });

  it("GivenAMalformedSmokeList_WhenSmokeRuns_ThenFailsNamingIt", () => {
    const r = run("smoke", {}, { PR: "7", URL: "https://pr-7---x.a.run.app", SMOKE_CHECKS: "x" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('::error::smoke-checks: expected "<path> <status>');
  });

  it("GivenTheTag_WhenHasTagRuns_ThenPresentTrue", () => {
    expect(run("has-tag", service([[7, 12]]), { PR: "7" }).stdout).toBe("present=true\n");
    expect(run("has-tag", service([]), { PR: "7" }).stdout).toBe("present=false\n");
  });
});

describe("template preview.yml", () => {
  const job = (name) => {
    const start = PREVIEW.indexOf(`\n  ${name}:\n`);
    const next = PREVIEW.slice(start + 1).search(/\n {2}\w[\w-]*:\n/);
    return next < 0 ? PREVIEW.slice(start) : PREVIEW.slice(start, start + 1 + next);
  };

  it("GivenTheWorkflow_WhenRead_ThenItRunsOnlyOnPullRequestNeverPullRequestTarget", () => {
    const on = PREVIEW.slice(PREVIEW.indexOf("\non:"), PREVIEW.indexOf("\nconcurrency:"));
    expect([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1])).toEqual(["pull_request"]);
    expect(on).toContain("types: [opened, synchronize, reopened, closed]");
    expect(PREVIEW).not.toMatch(/pull_request_target|workflow_run|issue_comment/);
    expect(PREVIEW).toMatch(/^permissions: \{\}$/m);
  });

  it.each(["preview", "remove"])(
    "GivenThe%sJob_WhenRead_ThenForksAndDependabotGetNoJobAndSoNoCredential",
    (name) => {
      const text = job(name);
      expect(text).toContain("github.event.pull_request.head.repo.full_name == github.repository");
      expect(text).toContain("github.event.pull_request.user.login != 'dependabot[bot]'");
      expect(text.match(/id-token: write/g)).toHaveLength(1);
      // The guard is the job's `if`, so it holds before the first step runs.
      expect(text.indexOf("    if: >-")).toBeLessThan(text.indexOf("    steps:"));
    },
  );

  it("GivenThePreviewJob_WhenRead_ThenConfigFirstThenBuildToThePreviewRegistryThenDeploy", () => {
    const steps = job("preview");
    const at = (s) => steps.indexOf(s);
    expect(at("cloud-run-caller-config")).toBeGreaterThan(0);
    expect(at("cloud-run-caller-config")).toBeLessThan(at("actions/checkout@"));
    expect(at("google-github-actions/auth@")).toBeLessThan(at("build-push-action@"));
    expect(steps).toContain("service_account: ${{ steps.config.outputs.preview-deployer-sa }}");
    expect(steps).toContain("tags: ${{ steps.config.outputs.preview-image }}:");
    expect(steps).toContain("mode: deploy");
    expect(steps).toContain("persist-credentials: false");
    expect(steps).not.toContain("outputs.deployer-sa }}");
  });

  it.each(["preview", "remove"])(
    "GivenNoPreviewServiceVariable_WhenThe%sJobIsEvaluated_ThenItSkipsRatherThanFails",
    (name) => {
      expect(job(name)).toContain(
        "(vars.GCP_PREVIEW_SERVICE != '' || vars.GCP_DEV_PREVIEW_SERVICE != '')",
      );
    },
  );

  it("GivenTheRemoveJob_WhenRead_ThenItRunsOnlyOnCloseAndNeverChecksOutPrCode", () => {
    const text = job("remove");
    expect(text).toContain("github.event.action == 'closed'");
    expect(text).toContain("mode: remove");
    expect(text).not.toContain("actions/checkout@");
    expect(job("preview")).toContain("github.event.action != 'closed'");
  });

  it("GivenThePreviewJob_WhenRead_ThenItIsThePreviewCheckAndPassesDeployYmlsSmokeLists", () => {
    // AI-889: the job id is the PR's check name; the smoke lists are deploy.yml's own variables.
    expect(PREVIEW).not.toMatch(/^ {2}deploy:$/m);
    const steps = job("preview");
    expect(steps).toContain("wif-provider: ${{ steps.config.outputs.wif-provider }}");
    expect(steps).toContain("service-account: ${{ steps.config.outputs.preview-deployer-sa }}");
    expect(steps).toContain("smoke-checks: ${{ vars.DEPLOY_SMOKE_CHECKS }}");
    expect(steps).toContain(
      "smoke-checks-other-hosts: ${{ vars.DEPLOY_SMOKE_CHECKS_OTHER_HOSTS }}",
    );
  });

  it.each(["preview", "remove"])(
    "GivenThe%sJob_WhenRead_ThenItNamesThePreviewEnvironmentAndSkipsWhenThePrChangesAProtectedPath",
    (name) => {
      // ADR-0637: the preview deployer federates only from environment preview, which the
      // secrets check opens only to PRs that change no protected path.
      const text = job(name);
      expect(text).toMatch(/^ {4}environment: preview$/m);
      expect(text).toContain("needs: preview-scope");
      expect(text).toContain("needs.preview-scope.outputs.owner != 'true'");
    },
  );

  it("GivenTheScopeJob_WhenRead_ThenItGetsNoEnvironmentNoIdTokenAndUsesTheSecretsCheckList", () => {
    const text = job("preview-scope");
    expect(text).not.toMatch(/environment:|id-token|secrets\./);
    expect(text).toContain("uses: ./platform/actions/review-owner-check");
    expect(text).toContain("mode: scope");
    expect(text).toContain("owner: ${{ steps.scope.outputs.owner }}");
  });

  it("GivenTheWorkflow_WhenRead_ThenEveryThirdPartyActionIsPinnedToASha", () => {
    const uses = [...PREVIEW.matchAll(/uses:\s+(\S+)/g)].map((m) => m[1]);
    for (const u of uses.filter((u) => !u.startsWith("./"))) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });
});

describe("cloud-run-preview action", () => {
  it("GivenTheAction_WhenRead_ThenInputsReachShellOnlyThroughEnv", () => {
    // An expression may sit only in an env value, an `if:`, an output's `value:` or the `with:` of
    // the one pinned auth step, never in `run:`.
    const auth = ACTION.slice(ACTION.indexOf("uses: google-github-actions/auth@"));
    const withBlock = auth.slice(0, auth.indexOf("\n\n"));
    const lines = ACTION.split("\n").filter((l) => l.includes("${{") && !withBlock.includes(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatch(/^\s+(if|value|[A-Z_]+): /);
    expect(withBlock).not.toMatch(/^\s+run:/m);
  });

  it("GivenTheAction_WhenRead_ThenTheSmokeTestFollowsTheTaggedUrlAndTheCommentAlwaysSaysTheResult", () => {
    const at = (s) => ACTION.indexOf(s);
    expect(at("id: tagged")).toBeLessThan(at("id: id-token"));
    expect(at("id: id-token")).toBeLessThan(at("id: smoke"));
    expect(at("id: smoke")).toBeLessThan(at("Comment the preview URL"));
    expect(ACTION).toContain(
      "if: always() && inputs.mode == 'deploy' && steps.tagged.outcome == 'success'",
    );
    expect(ACTION).toContain("SMOKE: ${{ steps.smoke.outputs.result");
    // The token: preview deployer, run.app audience, no credentials file or env for later steps.
    expect(ACTION).toContain("token_format: id_token");
    expect(ACTION).toContain("id_token_audience: ${{ steps.tagged.outputs.run_url }}");
    expect(ACTION).toContain("create_credentials_file: false");
    expect(ACTION).toContain("export_environment_variables: false");
    expect(ACTION).toMatch(/uses: google-github-actions\/auth@[0-9a-f]{40} /);
  });

  it("GivenARedeployOfTheSameImage_WhenDeployed_ThenTheLabelForcesANewRevisionForTheCapOrder", () => {
    expect(ACTION).toContain('--update-labels "preview-deployed-at=$(date +%s)"');
  });

  it("GivenARedeployedTagWithAnOldGeneration_WhenTrimmed_ThenItGoesFirst", () => {
    // Without the deploy label a rebuild of the same image kept its old revision: guard the order.
    const tags = tenTags.map(([n, g]) => (n === 10 ? [10, 1] : [n, g]));
    expect(tagsToRemove(service(tags), { keep: "pr-99" })).toEqual(["pr-10"]);
  });

  it("GivenTheAction_WhenRead_ThenItTrimsBeforeAndAfterTheNoTrafficDeploy", () => {
    const at = (s) => ACTION.indexOf(s);
    expect(at("Make room under the cap")).toBeLessThan(at("--no-traffic --tag"));
    expect(at("--no-traffic --tag")).toBeLessThan(at("Trim to the cap again"));
  });
});
