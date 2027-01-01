import { describe, expect, it } from "vitest";
import { InMemoryCodeHost, fakeOpenPrs } from "./index";

const REPO = "albernhagen/andy-intelligence";
const A = "a".repeat(40);
const B = "b".repeat(40);

describe("InMemoryCodeHost.listCommitsBetween", () => {
  const host = () =>
    new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);

  it("GivenASeededRange_WhenListed_ThenACopyOfIt", async () => {
    const h = host();
    const range = {
      status: "ahead" as const,
      commits: { items: [{ sha: "1".repeat(40), title: "x (#1)" }], complete: true },
    };
    h.commitRanges.set(`${A}...${B}`, range);
    const read = await h.listCommitsBetween(REPO, A, B);
    expect(read).toEqual(range);
    read!.commits.items.length = 0;
    expect(await h.listCommitsBetween(REPO, A, B)).toEqual(range);
  });

  it("GivenAnUnknownRangeOrRepo_WhenListed_ThenNull", async () => {
    const h = host();
    h.commitRanges.set(`${A}...${B}`, {
      status: "identical",
      commits: { items: [], complete: true },
    });
    expect(await h.listCommitsBetween(REPO, B, A)).toBeNull();
    expect(await h.listCommitsBetween("someone/else", A, B)).toBeNull();
  });
});

describe("InMemoryCodeHost.createReleaseTag", () => {
  const host = () =>
    new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);

  it("GivenANewTag_WhenCreated_ThenCreatedAndThenExistsWithTheFirstSha", async () => {
    const h = host();
    expect(await h.createReleaseTag(REPO, "v1.3.0", A)).toEqual({ result: "created", sha: A });
    expect(await h.createReleaseTag(REPO, "v1.3.0", B)).toEqual({ result: "exists", sha: A });
  });

  it("GivenABadTagShaOrRepo_WhenCreated_ThenItThrows", async () => {
    const h = host();
    await expect(h.createReleaseTag(REPO, "main", A)).rejects.toThrow(/only vX.Y.Z/);
    await expect(h.createReleaseTag(REPO, "v1.3.0", "HEAD")).rejects.toThrow(/unexpected/);
    await expect(h.createReleaseTag("someone/else", "v1.3.0", A)).rejects.toThrow(/installed/);
    expect(h.tags.size).toBe(0);
  });
});

describe("InMemoryCodeHost.writeRepoSetting", () => {
  const host = () =>
    new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);

  it("GivenAnAllowedWrite_WhenWritten_ThenRecordedAndTheSeededAnswerComesBack", async () => {
    const h = host();
    h.writeAnswers.set(`${REPO}#rulesets`, { status: 422, data: { message: "bad" } });
    expect(await h.writeRepoSetting(REPO, "POST", "rulesets", { name: "x" })).toEqual({
      status: 422,
      data: { message: "bad" },
    });
    expect(await h.writeRepoSetting(REPO, "PUT", "vulnerability-alerts")).toEqual({
      status: 200,
      data: {},
    });
    expect(h.settingWrites).toEqual([
      { key: `POST ${REPO}#rulesets`, body: { name: "x" } },
      { key: `PUT ${REPO}#vulnerability-alerts`, body: null },
    ]);
  });

  it("GivenAForbiddenWriteOrUnknownRepo_WhenWritten_ThenThrowsOrNull", async () => {
    const h = host();
    await expect(h.writeRepoSetting(REPO, "DELETE", "")).rejects.toThrow(/not allowed/);
    expect(await h.writeRepoSetting("someone/else", "PUT", "vulnerability-alerts")).toBeNull();
    expect(h.settingWrites).toEqual([]);
  });
});

describe("InMemoryCodeHost.writeAgentToken", () => {
  const host = () =>
    new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);

  it("GivenAWriteAndASeededRefusal_WhenWritten_ThenOnlyTheWrittenOneIsRecorded", async () => {
    const h = host();
    h.agentTokenAnswers.set(`${REPO}#agent`, { result: "refused", status: 403 });
    expect(await h.writeAgentToken(REPO, "repo", "tok")).toEqual({ result: "written" });
    expect(await h.writeAgentToken(REPO, "agent", "tok")).toEqual({
      result: "refused",
      status: 403,
    });
    expect(h.agentTokenWrites).toEqual([{ key: `${REPO}#repo`, value: "tok" }]);
  });

  it("GivenAnUnknownRepoOrBadTarget_WhenWritten_ThenNullOrThrows", async () => {
    const h = host();
    expect(await h.writeAgentToken("someone/else", "repo", "tok")).toBeNull();
    await expect(h.writeAgentToken(REPO, "org" as never, "tok")).rejects.toThrow();
    await expect(h.writeAgentToken(REPO, "repo", "")).rejects.toThrow(/empty/);
    expect(h.agentTokenWrites).toEqual([]);
  });
});

describe("InMemoryCodeHost.listHeadChecks", () => {
  it("GivenNames_WhenListed_ThenOnlyThoseChecksReturn", async () => {
    const host = new InMemoryCodeHost([]);
    const check = (name: string) => ({
      name,
      status: "completed" as const,
      conclusion: "success" as const,
      sourceId: null,
    });
    host.pullRequests.set(1, {
      pullRequest: { headSha: A } as never,
      files: { items: [], complete: true },
      checks: { items: [check("ci"), check("slow-check")], complete: true },
      commits: { items: [], complete: true },
    });
    expect((await host.listHeadChecks(REPO, A, ["ci"])).items.map((c) => c.name)).toEqual(["ci"]);
    expect((await host.listHeadChecks(REPO, A)).items).toHaveLength(2);
  });
});

describe("InMemoryCodeHost.markReviewDeferred", () => {
  it("GivenAKnownPr_WhenMarked_ThenTheCommentAndLabelAreRecordedUnlessRefused", async () => {
    const h = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    expect(await h.markReviewDeferred(REPO, 3, "x")).toBe(false); // no such PR
    h.pullRequests.set(3, {
      pullRequest: {
        number: 3,
        state: "open",
        draft: false,
        title: "t",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "agent/AI-1/r",
        headSha: A,
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/3`,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    expect(await h.markReviewDeferred(REPO, 3, "x")).toBe(true);
    expect(h.deferredPrs).toEqual([3]);
    expect(h.prComments.get(3)).toEqual([{ author: "control-app[bot]", body: "x" }]);
    h.acceptDeferral = false;
    expect(await h.markReviewDeferred(REPO, 3, "x")).toBe(false);
    expect(h.deferredPrs).toEqual([3]);
  });
});

describe("InMemoryCodeHost.putAppComment", () => {
  it("GivenOthersCommentsWithTheMarker_WhenPutTwice_ThenOnlyTheAppsOwnIsReplaced", async () => {
    const h = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    expect(await h.putAppComment(REPO, 3, "<!-- m -->", "<!-- m -->\n1")).toBe(false); // no such PR
    h.pullRequests.set(3, {} as never);
    const forged = { author: "github-actions[bot]", body: "<!-- m -->\nforged" };
    h.prComments.set(3, [forged]);
    expect(await h.putAppComment(REPO, 3, "<!-- m -->", "<!-- m -->\n1")).toBe(true);
    expect(await h.putAppComment(REPO, 3, "<!-- m -->", "<!-- m -->\n2")).toBe(true);
    expect(h.prComments.get(3)).toEqual([
      forged,
      { author: "control-app[bot]", body: "<!-- m -->\n2" },
    ]);
    await expect(h.putAppComment(REPO, 3, "<!-- m -->", "no marker")).rejects.toThrow(/marker/);
  });
});

describe("InMemoryCodeHost.rerunCheck", () => {
  const host = () =>
    new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);

  it("GivenAKnownRepo_WhenACheckIsRerun_ThenItIsRecorded", async () => {
    const h = host();
    expect(await h.rerunCheck(REPO, 7)).toBe(true);
    expect(h.reruns).toEqual([7]);
  });

  it("GivenARefusedCheckOrUnknownRepo_WhenRerun_ThenFalseAndNothingRecorded", async () => {
    const h = host();
    h.refuseRerun.add(8);
    expect(await h.rerunCheck(REPO, 8)).toBe(false);
    expect(await h.rerunCheck("someone/else", 7)).toBe(false);
    expect(h.reruns).toEqual([]);
  });

  it("GivenCommitChecks_WhenListed_ThenTheyReturnForThatSha", async () => {
    const h = host();
    const ci = {
      name: "ci",
      status: "completed" as const,
      conclusion: "failure" as const,
      sourceId: null,
    };
    h.commitChecks.set(B, { items: [ci], complete: true });
    expect((await h.listHeadChecks(REPO, B, ["ci"])).items).toEqual([ci]);
    expect((await h.listHeadChecks(REPO, A)).items).toEqual([]);
  });
});

describe("InMemoryCodeHost.checkAnnotations", () => {
  it("GivenNotesForACheck_WhenRead_ThenACopyReturnsElseNull", async () => {
    const h = new InMemoryCodeHost();
    h.annotations.set(7, [{ title: "Changed-line coverage", message: "90.0% (9 of 10)" }]);
    const notes = await h.checkAnnotations("a/b", 7);
    expect(notes).toEqual([{ title: "Changed-line coverage", message: "90.0% (9 of 10)" }]);
    notes![0]!.title = "changed";
    expect((await h.checkAnnotations("a/b", 7))![0]!.title).toBe("Changed-line coverage");
    expect(await h.checkAnnotations("a/b", 8)).toBeNull();
  });
});

describe("InMemoryCodeHost.postCheck", () => {
  const host = () =>
    new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
  const check = {
    name: "task-evals" as const,
    status: "completed" as const,
    conclusion: "success" as const,
    title: "Passed",
    summary: "Pass rate 100%.",
    detailsUrl: "https://ai.example.com/settings/models",
  };

  it("GivenAnInstalledRepo_WhenACheckIsPosted_ThenItIsRecorded", async () => {
    const h = host();
    expect(await h.postCheck(REPO, A, check)).toBe(true);
    expect(h.postedChecks).toEqual([{ fullName: REPO, sha: A, check }]);
  });

  it("GivenAPostedCheck_WhenTheHeadChecksAreRead_ThenTheNewestPostShows", async () => {
    const h = host();
    await h.postCheck(REPO, A, { ...check, status: "in_progress", conclusion: null });
    await h.postCheck(REPO, A, check);
    expect((await h.listHeadChecks(REPO, A, ["task-evals"])).items).toEqual([
      { name: "task-evals", status: "completed", conclusion: "success", sourceId: null },
    ]);
  });

  it("GivenTheAppsId_WhenItPostsAnotherAppsName_ThenBothShowAndItsReasonIsKept", async () => {
    const h = host();
    h.appId = "42";
    const name = "security-review" as const;
    const ci = { name, status: "completed", conclusion: "failure", sourceId: "15368" } as const;
    h.commitChecks.set(A, { items: [ci], complete: true });
    await h.postCheck(REPO, A, { ...check, name, reason: "draft" });
    await h.postCheck(REPO, A, { ...check, name, conclusion: "failure", reason: "capped" });
    expect((await h.listHeadChecks(REPO, A)).items).toEqual([
      ci,
      { ...ci, sourceId: "42", reason: "capped" },
    ]);
  });

  it("GivenARequiredReviewCheck_WhenPostedNeutral_ThenItThrows", async () => {
    const h = host();
    const neutral = { ...check, conclusion: "neutral" as const };
    for (const name of ["security-review", "adversarial-review"] as const) {
      await expect(h.postCheck(REPO, A, { ...neutral, name })).rejects.toThrow(/never neutral/);
    }
    expect(await h.postCheck(REPO, A, { ...neutral, name: "security-review-main" })).toBe(true);
  });

  it("GivenAnUnknownRepo_WhenACheckIsPosted_ThenFalse", async () => {
    const h = host();
    expect(await h.postCheck("someone/else", A, check)).toBe(false);
    expect(h.postedChecks).toEqual([]);
  });

  it("GivenABadShaOrCheck_WhenPosted_ThenItThrows", async () => {
    const h = host();
    await expect(h.postCheck(REPO, "HEAD", check)).rejects.toThrow(/unexpected/);
    await expect(h.postCheck(REPO, A, { ...check, conclusion: null })).rejects.toThrow();
    // Only `task-evals`: never a required CI check's name.
    await expect(h.postCheck(REPO, A, { ...check, name: "ci" } as never)).rejects.toThrow();
    expect(h.postedChecks).toEqual([]);
    await expect(
      h.postCheck(REPO, A, { ...check, detailsUrl: "http://ai.example.com" }),
    ).rejects.toThrow();
  });
});

describe("InMemoryCodeHost.workflowRunLog", () => {
  it("GivenASeededLog_WhenRead_ThenItsEndReturnsAndEachReadIsRecorded", async () => {
    const host = new InMemoryCodeHost([]);
    host.runLogs.logs.set("55", "start\nError: sandbox refused");
    expect(await host.workflowRunLog(REPO, "55", 22)).toBe("Error: sandbox refused");
    expect(await host.workflowRunLog(REPO, "56", 22)).toBeNull();
    expect(host.runLogs.reads).toEqual(["55", "56"]);
    host.runLogs.logs.set("55/agent", "pushed");
    expect(await host.workflowRunLog(REPO, "55", 22, "agent")).toBe("pushed");
    expect(await host.workflowRunLog(REPO, "55", 22, "report")).toBeNull();
  });
});

describe("InMemoryCodeHost.setPullRequestDraft", () => {
  const host = () => {
    const h = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    h.pullRequests.set(7, {
      pullRequest: {
        number: 7,
        state: "open",
        draft: false,
        title: "AI-1: t",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "agent/AI-1/r",
        headSha: A,
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/7`,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return h;
  };

  it("GivenAnOpenPr_WhenSetToDraftAndBack_ThenEachChangeIsWrittenOnce", async () => {
    const h = host();
    expect(await h.setPullRequestDraft(REPO, 7, true)).toBe("written");
    expect((await h.getPullRequest(REPO, 7))?.draft).toBe(true);
    expect(await h.setPullRequestDraft(REPO, 7, true)).toBe("unchanged");
    expect(await h.setPullRequestDraft(REPO, 7, false)).toBe("written");
    expect((await h.getPullRequest(REPO, 7))?.draft).toBe(false);
  });

  it("GivenAClosedPrOrUnknownRepoOrPr_WhenSet_ThenMissing", async () => {
    const h = host();
    expect(await h.setPullRequestDraft("someone/else", 7, true)).toBe("missing");
    expect(await h.setPullRequestDraft(REPO, 8, true)).toBe("missing");
    h.pullRequests.get(7)!.pullRequest.state = "closed";
    expect(await h.setPullRequestDraft(REPO, 7, true)).toBe("missing");
  });
});

describe("InMemoryCodeHost waiting runs (AI-1276)", () => {
  const host = () => {
    const h = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    h.workflowRuns.set("7", {
      repo: REPO,
      workflow: "agent-run.yml",
      inputs: {},
      run: {
        id: "7",
        name: "agent",
        trigger: "pull_request",
        status: "queued",
        conclusion: null,
        headBranch: "x",
        headSha: A,
        url: `https://github.com/${REPO}/actions/runs/7`,
      },
    });
    h.waitingRuns.set("7", {
      repo: REPO,
      waitingSince: "2026-12-26T00:00:00.000Z",
      prNumbers: [3],
      environments: ["agent", "review"],
    });
    h.waitingRuns.set("8", {
      repo: REPO,
      waitingSince: "2026-12-26T01:00:00.000Z",
      prNumbers: [],
      environments: ["agent"],
    });
    return h;
  };

  it("GivenWaitingRuns_WhenListed_ThenNewestFirstUpToTheCap", async () => {
    const h = host();
    expect(await h.listWaitingRuns(REPO, 1)).toEqual([
      { id: "8", waitingSince: "2026-12-26T01:00:00.000Z", prNumbers: [] },
    ]);
    expect((await h.listWaitingRuns(REPO, 10))?.map((r) => r.id)).toEqual(["8", "7"]);
    expect(await h.listWaitingRuns("someone/else", 10)).toBeNull();
  });

  it("GivenAWaitingRun_WhenEachEnvironmentIsAnswered_ThenItStopsWaiting", async () => {
    const h = host();
    expect(await h.listRunGateEnvironments(REPO, "7")).toEqual(["agent", "review"]);
    await h.answerRunGate(REPO, "7", "agent", true, "ok");
    expect(await h.listRunGateEnvironments(REPO, "7")).toEqual(["review"]);
    await h.answerRunGate(REPO, "7", "review", true, "ok");
    expect(await h.listRunGateEnvironments(REPO, "7")).toBeNull();
    expect((await h.listWaitingRuns(REPO, 10))?.map((r) => r.id)).toEqual(["8"]);
  });
});

describe("InMemoryCodeHost.hasWorkflowRun (AI-1516)", () => {
  it("GivenOneRun_WhenAsked_ThenTrueOnlyForItsRepoFileAndCommit", async () => {
    const h = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    const { id } = (await h.dispatchWorkflow(REPO, "deploy.yml", {}))!;
    h.workflowRuns.get(id)!.run.headSha = A;
    expect(await h.hasWorkflowRun(REPO, "deploy.yml", A)).toBe(true);
    expect(await h.hasWorkflowRun(REPO, "ci.yml", A)).toBe(false);
    expect(await h.hasWorkflowRun(REPO, "deploy.yml", "f".repeat(40))).toBe(false);
    expect(await h.hasWorkflowRun("someone/else", "deploy.yml", A)).toBeNull();
  });

  it("GivenOnlyASkippedRun_WhenAsked_ThenFalse", async () => {
    const h = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    const { id } = (await h.dispatchWorkflow(REPO, "deploy.yml", {}))!;
    const seeded = h.workflowRuns.get(id)!;
    seeded.run = { ...seeded.run, headSha: A, status: "completed", conclusion: "skipped" };
    expect(await h.hasWorkflowRun(REPO, "deploy.yml", A)).toBe(false);
  });
});

describe("InMemoryCodeHost.retitlePullRequest (AI-1310)", () => {
  it("GivenListedPrs_WhenRetitled_ThenOnlyTheAppsChanges", async () => {
    const h = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    const listed = (number: number, authorKind: "app" | "bot") => ({
      number,
      url: `https://github.com/${REPO}/pull/${number}`,
      draft: false,
      fromFork: false,
      headRef: `b${number}`,
      headSha: A,
      bodyFirstLine: "",
      title: "Security: review",
      author: authorKind === "app" ? "andy-intelligence[bot]" : "dependabot[bot]",
      authorKind,
      createdAt: "2026-12-28T00:00:00.000Z",
    });
    fakeOpenPrs(h).set(REPO, { items: [listed(1, "app"), listed(2, "bot")], complete: true });
    expect(await h.retitlePullRequest(REPO, 1, "AI-1: Security: review")).toBe(true);
    expect(await h.retitlePullRequest(REPO, 2, "AI-2: x")).toBe(false);
    expect(await h.retitlePullRequest(REPO, 3, "AI-3: x")).toBe(false);
    const titles = (await h.listOpenPullRequestSummaries(REPO))!.items.map((p) => p.title);
    expect(titles).toEqual(["AI-1: Security: review", "Security: review"]);
  });
});
