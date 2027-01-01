import { sign } from "@octokit/webhooks-methods";
import { describe, expect, it } from "vitest";
import {
  WebhookPayloadError,
  isBranchPush,
  isRecordedEvent,
  toCodeHostEvent,
  verifySignature,
  webhookRepo,
  type DeliveryMeta,
} from "./webhook";

const meta = (event: DeliveryMeta["event"]): DeliveryMeta => ({
  event,
  deliveryId: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
  projectId: "ai",
  receivedAt: "2026-11-02T12:00:00.000Z",
});

const repository = { full_name: "albernhagen/andy-intelligence", id: 1, default_branch: "main" };

const pullRequest = (over: Record<string, unknown> = {}) => ({
  action: "opened",
  repository,
  pull_request: {
    number: 31,
    state: "open",
    merged: false,
    draft: false,
    title: "M1.5: GitHub App",
    body: "https://ai.andybernhagen.com/p/ai/t/AI-14\r\n\nThe rest is not stored.",
    head: { ref: "m1.5/github-app", sha: "abc123", repo: { full_name: repository.full_name } },
    base: { ref: "main" },
    html_url: "https://github.com/albernhagen/andy-intelligence/pull/31",
    ...over,
  },
});

describe("verifySignature", () => {
  const body = JSON.stringify({ zen: "Keep it logically awesome." });

  it("GivenABodySignedWithTheSecret_WhenVerified_ThenTrue", async () => {
    expect(await verifySignature("s3cret", body, await sign("s3cret", body))).toBe(true);
  });

  it("GivenADifferentSecret_WhenVerified_ThenFalse", async () => {
    expect(await verifySignature("s3cret", body, await sign("other", body))).toBe(false);
  });

  it("GivenATamperedBody_WhenVerified_ThenFalse", async () => {
    expect(await verifySignature("s3cret", body + " ", await sign("s3cret", body))).toBe(false);
  });

  it("GivenAMissingOrMalformedHeader_WhenVerified_ThenFalse", async () => {
    expect(await verifySignature("s3cret", body, undefined)).toBe(false);
    expect(await verifySignature("s3cret", body, "sha1=abc")).toBe(false);
    expect(await verifySignature("s3cret", body, "sha256=nothex")).toBe(false);
  });
});

describe("toCodeHostEvent", () => {
  it("GivenAnOpenedPullRequest_WhenMapped_ThenOnlyTheKeptFieldsAreRecorded", () => {
    const event = toCodeHostEvent(meta("pull_request"), pullRequest());
    expect(event).toEqual({
      kind: "pull_request",
      deliveryId: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
      projectId: "ai",
      repo: "albernhagen/andy-intelligence",
      action: "opened",
      receivedAt: "2026-11-02T12:00:00.000Z",
      pullRequest: {
        number: 31,
        state: "open",
        draft: false,
        title: "M1.5: GitHub App",
        bodyFirstLine: "https://ai.andybernhagen.com/p/ai/t/AI-14",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "m1.5/github-app",
        headSha: "abc123",
        baseRef: "main",
        url: "https://github.com/albernhagen/andy-intelligence/pull/31",
      },
    });
  });

  // AI-1519: a label or an edit only counts by who sent it.
  it.each([
    ["the owner", { login: "AlbernHagen", type: "User" }, "owner"],
    ["another person", { login: "someone", type: "User" }, "person"],
    ["a workflow", { login: "github-actions[bot]", type: "Bot" }, "bot"],
    ["an organization", { login: "albernhagen", type: "Organization" }, "bot"],
    ["a sender of no known kind", { login: "albernhagen" }, "bot"],
    ["nobody", null, "bot"],
  ])("GivenALabelAddedBy %s_WhenMapped_ThenTheChangeSaysSo", (_, sender, by) => {
    const event = toCodeHostEvent(meta("pull_request"), {
      ...pullRequest({
        updated_at: "2026-12-31T10:00:00Z",
        labels: [{ name: "review-accepted" }, { name: "x" }],
      }),
      action: "labeled",
      sender,
      label: { name: "review-accepted" },
    });
    expect(event.kind === "pull_request" && event.change).toEqual({
      by,
      at: "2026-12-31T10:00:00.000Z",
      label: "review-accepted",
      description: false,
      labels: ["review-accepted", "x"],
    });
  });

  it("GivenAnEdit_WhenMapped_ThenOnlyAChangedBodyIsADescriptionChange", () => {
    const edited = (changes: object) => {
      const event = toCodeHostEvent(meta("pull_request"), {
        ...pullRequest(),
        action: "edited",
        changes,
      });
      return event.kind === "pull_request" && event.change;
    };
    expect(edited({ body: { from: "old" } })).toMatchObject({
      description: true,
      at: "2026-11-02T12:00:00.000Z", // no time from GitHub: when it was received
    });
    expect(edited({ title: { from: "old" } })).toMatchObject({ description: false });
  });

  it("GivenAClosedAndMergedPullRequest_WhenMapped_ThenStateIsMerged", () => {
    const payload = { ...pullRequest({ state: "closed", merged: true }), action: "closed" };
    const event = toCodeHostEvent(meta("pull_request"), payload);
    expect(event.kind === "pull_request" && event.pullRequest.state).toBe("merged");
  });

  it("GivenAMergedPullRequestWithItsMergeCommit_WhenMapped_ThenTheMergeShaIsKept", () => {
    const mergeSha = "e".repeat(40);
    const payload = {
      ...pullRequest({ state: "closed", merged: true, merge_commit_sha: mergeSha }),
      action: "closed",
    };
    const event = toCodeHostEvent(meta("pull_request"), payload);
    expect(event.kind === "pull_request" && event.pullRequest.mergeSha).toBe(mergeSha);
  });

  it("GivenTheBaseCommit_WhenMapped_ThenAFullShaIsKeptAndAnythingElseDropped", () => {
    const baseSha = "d".repeat(40);
    const good = toCodeHostEvent(
      meta("pull_request"),
      pullRequest({ base: { ref: "main", sha: baseSha } }),
    );
    expect(good.kind === "pull_request" && good.pullRequest.baseSha).toBe(baseSha);
    const bad = toCodeHostEvent(
      meta("pull_request"),
      pullRequest({ base: { ref: "main", sha: "main" } }),
    );
    expect(bad.kind === "pull_request" && bad.pullRequest.baseSha).toBeUndefined();
  });

  it("GivenAnOpenPullRequestsTestMergeOrABadSha_WhenMapped_ThenNoMergeSha", () => {
    const open = toCodeHostEvent(
      meta("pull_request"),
      pullRequest({ merge_commit_sha: "e".repeat(40) }),
    );
    expect(open.kind === "pull_request" && open.pullRequest.mergeSha).toBeUndefined();
    const bad = toCodeHostEvent(meta("pull_request"), {
      ...pullRequest({ state: "closed", merged: true, merge_commit_sha: "not-a-sha" }),
      action: "closed",
    });
    expect(bad.kind === "pull_request" && bad.pullRequest.mergeSha).toBeUndefined();
  });

  it("GivenAClosedUnmergedPullRequest_WhenMapped_ThenStateIsClosed", () => {
    const event = toCodeHostEvent(meta("pull_request"), pullRequest({ state: "closed" }));
    expect(event.kind === "pull_request" && event.pullRequest.state).toBe("closed");
  });

  it("GivenAVeryLongTitle_WhenMapped_ThenItIsCapped", () => {
    const event = toCodeHostEvent(meta("pull_request"), pullRequest({ title: "x".repeat(5000) }));
    expect(event.kind === "pull_request" && event.pullRequest.title.length).toBe(256);
  });

  it("GivenAPullRequestFromAForkOrADeletedFork_WhenMapped_ThenFromFork", () => {
    for (const repo of [{ full_name: "stranger/andy-intelligence" }, null]) {
      const head = { ref: "AI-1", sha: "abc123", repo };
      const event = toCodeHostEvent(meta("pull_request"), pullRequest({ head }));
      expect(event.kind === "pull_request" && event.pullRequest.fromFork).toBe(true);
    }
  });

  it("GivenAPullRequestIntoAnotherBranch_WhenMapped_ThenNotIntoTheDefaultBranch", () => {
    const event = toCodeHostEvent(meta("pull_request"), pullRequest({ base: { ref: "feature" } }));
    expect(event.kind === "pull_request" && event.pullRequest.intoDefaultBranch).toBe(false);
  });

  it("GivenANullOrVeryLongBody_WhenMapped_ThenTheFirstLineIsEmptyOrCapped", () => {
    const none = toCodeHostEvent(meta("pull_request"), pullRequest({ body: null }));
    expect(none.kind === "pull_request" && none.pullRequest.bodyFirstLine).toBe("");
    const long = toCodeHostEvent(meta("pull_request"), pullRequest({ body: "y".repeat(5000) }));
    expect(long.kind === "pull_request" && long.pullRequest.bodyFirstLine.length).toBe(256);
  });

  it("GivenABodyThatOpensWithAttributionLines_WhenMapped_ThenTheFirstLineIsTheOneAfterThem", () => {
    const body = [
      '<!-- claude-projects-attribution: {"github_login":"someone"} -->',
      "_Requested by **Someone** · [project thread](https://claude.ai/code/project/x)_",
      "",
      "https://ai.andybernhagen.com/p/ai/t/AI-14",
    ].join("\n");
    const event = toCodeHostEvent(meta("pull_request"), pullRequest({ body }));
    expect(event.kind === "pull_request" && event.pullRequest.bodyFirstLine).toBe(
      "https://ai.andybernhagen.com/p/ai/t/AI-14",
    );
  });

  it("GivenACompletedCheckRunWithAnUnknownConclusion_WhenMapped_ThenConclusionIsOther", () => {
    const event = toCodeHostEvent(meta("check_run"), {
      action: "completed",
      repository,
      check_run: {
        id: 99,
        name: "check",
        status: "completed",
        conclusion: "something_new",
        head_sha: "abc123",
        html_url: "https://github.com/albernhagen/andy-intelligence/runs/99",
        pull_requests: [{ number: 31 }],
      },
    });
    expect(event).toMatchObject({
      kind: "check_run",
      checkRun: {
        id: "99",
        status: "completed",
        conclusion: "other",
        pullRequestNumbers: [31],
      },
    });
  });

  it("GivenACheckRunWithItsSuitesBranch_WhenMapped_ThenTheBranchIsKeptWholeOrNotAtAll", () => {
    const run = (head_branch: string | null) =>
      toCodeHostEvent(meta("check_run"), {
        action: "completed",
        repository,
        check_run: {
          id: 1,
          name: "c",
          status: "completed",
          conclusion: "success",
          head_sha: "a",
          html_url: "https://github.com/x/y/runs/1",
          check_suite: { head_branch },
        },
      });
    expect(run("agent/AI-1/r1")).toMatchObject({ checkRun: { headBranch: "agent/AI-1/r1" } });
    expect(run(null)).toMatchObject({ checkRun: { headBranch: null } });
    expect(run(`agent/AI-1/${"x".repeat(300)}`)).toMatchObject({ checkRun: { headBranch: null } });
  });

  it("GivenAWaitingCheckRun_WhenMapped_ThenStatusIsQueued", () => {
    const event = toCodeHostEvent(meta("check_run"), {
      action: "created",
      repository,
      check_run: {
        id: 1,
        name: "c",
        status: "waiting",
        conclusion: null,
        head_sha: "a",
        html_url: "https://github.com/x/y/runs/1",
      },
    });
    expect(event).toMatchObject({ checkRun: { status: "queued", conclusion: null } });
  });

  it("GivenACompletedWorkflowRun_WhenMapped_ThenItIsRecorded", () => {
    const event = toCodeHostEvent(meta("workflow_run"), {
      action: "completed",
      repository,
      workflow_run: {
        id: 123456789,
        name: "CI",
        event: "pull_request",
        status: "completed",
        conclusion: "failure",
        head_branch: "m1.5/github-app",
        head_sha: "abc123",
        html_url: "https://github.com/albernhagen/andy-intelligence/actions/runs/123456789",
      },
    });
    expect(event).toMatchObject({
      kind: "workflow_run",
      workflowRun: { id: "123456789", trigger: "pull_request", conclusion: "failure" },
    });
  });

  it("GivenADeployRunOnTheDefaultBranch_WhenMapped_ThenItKeepsThePathAndTheBranchFlag", () => {
    const run = {
      id: 9,
      name: "Deploy control plane",
      event: "push",
      status: "completed",
      conclusion: "failure",
      head_branch: "main",
      head_sha: "abc123",
      html_url: "https://github.com/albernhagen/andy-intelligence/actions/runs/9",
      path: ".github/workflows/deploy.yml",
    };
    const onMain = toCodeHostEvent(meta("workflow_run"), {
      action: "completed",
      repository: { ...repository, default_branch: "main" },
      workflow_run: run,
    });
    expect(onMain).toMatchObject({
      workflowRun: { path: ".github/workflows/deploy.yml", onDefaultBranch: true },
    });
    const elsewhere = toCodeHostEvent(meta("workflow_run"), {
      action: "completed",
      repository: { ...repository, default_branch: "trunk" },
      workflow_run: run,
    });
    expect(elsewhere).toMatchObject({ workflowRun: { onDefaultBranch: false } });
  });

  it("GivenAWorkflowRun_WhenMapped_ThenItKeepsWhoseCodeRanAndTheAttemptsTimes", () => {
    // AI-1515 (ADR-0763): deploys are recorded from these.
    const mapped = (over: object) =>
      toCodeHostEvent(meta("workflow_run"), {
        action: "completed",
        repository,
        workflow_run: {
          id: 9,
          name: "Deploy prod",
          event: "push",
          status: "completed",
          conclusion: "success",
          head_branch: "main",
          head_sha: "abc123",
          html_url: "https://github.com/albernhagen/medi/actions/runs/9",
          created_at: "2026-12-30T09:00:00Z",
          run_started_at: "2026-12-31T10:00:00Z",
          updated_at: "2026-12-31T10:06:00Z",
          head_repository: { full_name: "albernhagen/medi" },
          ...over,
        },
      });
    expect(mapped({})).toMatchObject({
      workflowRun: {
        headRepo: "albernhagen/medi",
        startedAt: "2026-12-31T10:00:00Z",
        finishedAt: "2026-12-31T10:06:00Z",
      },
    });
    expect(mapped({ status: "in_progress", conclusion: null })).toMatchObject({
      workflowRun: { finishedAt: null },
    });
    // Values the schema refuses never cost the event itself.
    expect(
      mapped({ head_repository: { full_name: "some_corp/x" }, run_started_at: "soon" }),
    ).toMatchObject({ workflowRun: { id: "9", headRepo: null, startedAt: null } });
  });

  it("GivenAPushToTheDefaultBranch_WhenMapped_ThenItNamesTheBranchAndHead", () => {
    const sha = "a".repeat(40);
    const payload = {
      ref: "refs/heads/main",
      after: sha,
      repository: { ...repository, default_branch: "main" },
    };
    expect(isBranchPush(payload)).toBe(true);
    expect(toCodeHostEvent(meta("push"), payload)).toMatchObject({
      kind: "push",
      action: "pushed",
      push: { branch: "main", headSha: sha, defaultBranch: true },
    });
  });

  it("GivenATagPushOrABranchDeletion_WhenChecked_ThenItIsNotABranchPush", () => {
    const sha = "b".repeat(40);
    expect(isBranchPush({ ref: "refs/tags/v1", after: sha, repository })).toBe(false);
    expect(
      isBranchPush({ ref: "refs/heads/x", after: "0".repeat(40), deleted: true, repository }),
    ).toBe(false);
    expect(
      toCodeHostEvent(meta("push"), {
        ref: "refs/heads/feature",
        after: sha,
        repository: { ...repository, default_branch: "main" },
      }),
    ).toMatchObject({ push: { branch: "feature", defaultBranch: false } });
  });

  it("GivenAPayloadWithoutARepository_WhenMapped_ThenItThrows", () => {
    const { pull_request } = pullRequest();
    expect(() => toCodeHostEvent(meta("pull_request"), { action: "opened", pull_request })).toThrow(
      WebhookPayloadError,
    );
  });

  it("GivenAPayloadOfTheWrongShape_WhenMapped_ThenItThrows", () => {
    expect(() => toCodeHostEvent(meta("check_run"), pullRequest())).toThrow(WebhookPayloadError);
  });
});

describe("helpers", () => {
  it("GivenEventNames_WhenChecked_ThenOnlyRecordedOnesMatch", () => {
    expect(isRecordedEvent("pull_request")).toBe(true);
    expect(isRecordedEvent("push")).toBe(true);
    expect(isRecordedEvent("issues")).toBe(false);
  });

  it("GivenPayloads_WhenAskedForTheRepo_ThenFullNameOrNull", () => {
    expect(webhookRepo({ repository })).toBe("albernhagen/andy-intelligence");
    expect(webhookRepo({})).toBeNull();
  });
});
