import { describe, expect, it } from "vitest";
import { newAlertsIn } from "./code-host/checks";
import { fakeGitHub, host, installed, json } from "./code-host.fixtures";

describe("GitHubCodeHost", () => {
  describe("gate reads and merge", () => {
    const R = "/repos/albernhagen/andy-intelligence";

    it("GivenACheckWithNotes_WhenAnnotationsRead_ThenTitlesAndMessagesReturnOrNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/check-runs/7/annotations`]: () =>
          json(200, [
            { title: "Changed-line coverage", message: "87.5% (7 of 8)" },
            { title: null, message: "x".repeat(2000) },
          ]),
        [`GET ${R}/check-runs/8/annotations`]: () => json(404, { message: "Not Found" }),
      });
      const notes = await host(fetch).checkAnnotations("albernhagen/andy-intelligence", 7);
      expect(notes?.[0]).toEqual({ title: "Changed-line coverage", message: "87.5% (7 of 8)" });
      expect(notes?.[1]?.title).toBe("");
      expect(notes?.[1]?.message).toHaveLength(1000);
      expect(await host(fetch).checkAnnotations("albernhagen/andy-intelligence", 8)).toBeNull();
    });

    it("GivenMoreChecksThanOnePage_WhenListed_ThenIncomplete", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: () =>
          json(200, {
            total_count: 101,
            check_runs: [
              {
                name: "check",
                status: "completed",
                conclusion: "success",
                app: { id: 15368 },
                id: 4,
                html_url: "https://github.com/a/b/runs/4",
                completed_at: "2026-12-10T01:02:03Z",
              },
            ],
          }),
      });
      expect(await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc")).toEqual({
        complete: false,
        items: [
          {
            name: "check",
            status: "completed",
            conclusion: "success",
            sourceId: "15368",
            id: 4,
            url: "https://github.com/a/b/runs/4",
            completedAt: "2026-12-10T01:02:03.000Z",
          },
        ],
      });
    });

    it("GivenChecksAcrossPages_WhenListed_ThenEveryPageIsReadAndComplete", async () => {
      // main's head carried 107 check runs (AI-530): the second page was never read.
      const run = (i: number) => ({
        id: i + 1,
        name: `check-${i}`,
        status: "completed",
        conclusion: "success",
        app: { id: 15368 },
      });
      const pages: number[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: (_init, url) => {
          const page = Number(url?.searchParams.get("page"));
          pages.push(page);
          const from = (page - 1) * 100;
          const runs = Array.from({ length: Math.max(0, Math.min(100, 107 - from)) }, (_, i) =>
            run(from + i),
          );
          return json(200, { total_count: 107, check_runs: runs });
        },
      });
      const checks = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc");
      expect(checks.complete).toBe(true);
      expect(checks.items).toHaveLength(107);
      expect(checks.items[106]).toMatchObject({ name: "check-106", conclusion: "success" });
      expect(pages).toEqual([1, 2]);
    });

    it("GivenARunRepeatedAcrossPages_WhenListed_ThenIncomplete", async () => {
      // A run created mid-read shifts page 2: id 100 shows twice and one run is never seen.
      const run = (id: number) => ({
        id,
        name: `check-${id}`,
        status: "completed",
        conclusion: "success",
        app: { id: 15368 },
      });
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: (_init, url) =>
          json(200, {
            total_count: 107,
            check_runs:
              url?.searchParams.get("page") === "1"
                ? Array.from({ length: 100 }, (_, i) => run(i + 1))
                : Array.from({ length: 7 }, (_, i) => run(i + 100)),
          }),
      });
      const checks = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc");
      expect(checks.complete).toBe(false);
      expect(checks.items).toHaveLength(106);
    });

    it("GivenNames_WhenListed_ThenEachNameIsQueriedAlone", async () => {
      // main's tip carried 461 runs (AI-530): a verdict reads only the checks it needs.
      const asked: (string | null)[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: (_init, url) => {
          const name = url?.searchParams.get("check_name") ?? null;
          asked.push(name);
          return json(200, {
            total_count: 1,
            check_runs: [
              { id: asked.length, name, status: "completed", conclusion: "success", app: null },
            ],
          });
        },
      });
      const checks = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc", [
        "ci",
        "lint",
        "ci",
      ]);
      expect(checks.complete).toBe(true);
      expect(checks.items.map((c) => c.name).sort()).toEqual(["ci", "lint"]);
      expect(asked.sort()).toEqual(["ci", "lint"]);
      expect(await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc", [])).toEqual({
        items: [],
        complete: true,
      });
    });

    it("GivenMoreNamesThanTheCap_WhenListed_ThenIncompleteWithNoRead", async () => {
      const fetch = fakeGitHub(installed);
      const names = Array.from({ length: 31 }, (_, i) => `c${i}`);
      expect(
        await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc", names),
      ).toEqual({ items: [], complete: false });
    });

    it("GivenMoreChecksThanThePageCap_WhenListed_ThenIncomplete", async () => {
      const page = (n: number) =>
        Array.from({ length: 100 }, (_, i) => ({
          id: n * 100 + i + 1,
          name: `c${i}`,
          status: "queued",
          conclusion: null,
          app: null,
        }));
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: (_init, url) =>
          json(200, {
            total_count: 10_000,
            check_runs: page(Number(url?.searchParams.get("page"))),
          }),
      });
      const checks = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc");
      expect(checks.complete).toBe(false);
      expect(checks.items).toHaveLength(500);
    });

    it("GivenAnActionsCheck_WhenItsLogIsRead_ThenTheEndOfTheJobLogReturns", async () => {
      const redirect = (to: string) => () =>
        new Response(null, { status: 302, headers: { location: `https://logs.example${to}` } });
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/jobs/7/logs`]: redirect("/blob/7"),
        "GET /blob/7": () => new Response(`start\n${"é".repeat(5000)}\nerror TS2322`),
        [`GET ${R}/actions/jobs/9/logs`]: redirect("/blob/9"),
        "GET /blob/9": () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.enqueue(new Uint8Array(4 * 1024 * 1024));
              },
            }),
          ),
        [`GET ${R}/check-runs/9`]: () => json(200, { output: { title: "too big", summary: null } }),
      });
      expect(await host(fetch).checkLog("albernhagen/andy-intelligence", 7, 12)).toBe(
        "error TS2322",
      );
      // A log over the byte cap is dropped, not buffered: the check's summary stands in.
      expect(await host(fetch).checkLog("albernhagen/andy-intelligence", 9, 12)).toBe("too big");
    });

    it("GivenAFailedWorkflowRun_WhenItsLogIsRead_ThenTheFailedJobsLogEndReturns", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/runs/55/jobs`]: () =>
          json(200, {
            total_count: 2,
            jobs: [
              { id: 3, conclusion: "success" },
              { id: 4, conclusion: "failure" },
            ],
          }),
        [`GET ${R}/actions/jobs/4/logs`]: () =>
          new Response(null, { status: 302, headers: { location: "https://logs.example/b4" } }),
        "GET /b4": () => new Response("setup\nstep 2\nError: sandbox refused"),
        [`GET ${R}/actions/runs/56/jobs`]: () => json(404, { message: "Not Found" }),
      });
      const h = host(fetch);
      expect(await h.workflowRunLog("albernhagen/andy-intelligence", "55", 22)).toBe(
        "Error: sandbox refused",
      );
      expect(await h.workflowRunLog("albernhagen/andy-intelligence", "56", 100)).toBeNull();
      expect(await h.workflowRunLog("albernhagen/andy-intelligence", "not-a-run", 100)).toBeNull();
    });

    it("GivenARunsJobs_WhenListed_ThenOnlyAJobWaitingForARunnerIsQueued", async () => {
      const at = "2026-12-31T14:04:53Z";
      const jobs = [
        { id: 1, name: "agent-run / context", status: "completed", conclusion: "success" },
        { id: 2, name: "agent-run / agent", status: "queued", conclusion: null },
        { id: 3, name: "agent-run / preview", status: "completed", conclusion: "skipped" },
        { id: 4, name: "gated", status: "waiting", conclusion: null },
      ].map((j) => ({ ...j, created_at: at }));
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/runs/55/jobs`]: () => json(200, { total_count: 4, jobs }),
        [`GET ${R}/actions/runs/56/jobs`]: () => json(404, { message: "Not Found" }),
        [`GET ${R}/actions/runs/57/jobs`]: () => json(503, { message: "down" }),
      });
      const read = (id: string) => host(fetch).listRunJobs("albernhagen/andy-intelligence", id);
      const listed = await read("55");
      expect(listed?.map((j) => [j.status, j.skipped])).toEqual([
        ["completed", false],
        ["queued", false],
        ["completed", true],
        ["held", false],
      ]);
      expect(listed?.[1]).toMatchObject({
        name: "agent-run / agent",
        createdAt: "2026-12-31T14:04:53.000Z",
      });
      expect(await read("56")).toBeNull();
      expect(await read("not-a-run")).toBeNull();
      await expect(read("57")).rejects.toMatchObject({ status: 503 });
    });

    // AI-1468: a live check waits for a read that failed and names a missing log as a gap.
    it("GivenALogReadThatFails_WhenRead_ThenItThrowsItsStatusAndOnlyAMissingLogIsNull", async () => {
      const jobsOf = (id: number) => () =>
        json(200, { total_count: 1, jobs: [{ id, name: "agent", conclusion: "success" }] });
      const redirect = (path: string) => () =>
        new Response(null, { status: 302, headers: { location: `https://logs.example${path}` } });
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/runs/60/jobs`]: () => json(503, { message: "down" }),
        [`GET ${R}/actions/runs/61/jobs`]: jobsOf(1),
        [`GET ${R}/actions/jobs/1/logs`]: () => json(502, { message: "down" }),
        [`GET ${R}/actions/runs/62/jobs`]: jobsOf(2),
        [`GET ${R}/actions/jobs/2/logs`]: redirect("/down"),
        "GET /down": () => new Response("busy", { status: 503 }),
        [`GET ${R}/actions/runs/63/jobs`]: jobsOf(3),
        [`GET ${R}/actions/jobs/3/logs`]: redirect("/timeout"),
        "GET /timeout": () => {
          throw new DOMException("timed out", "TimeoutError");
        },
        [`GET ${R}/actions/runs/64/jobs`]: jobsOf(4),
        [`GET ${R}/actions/jobs/4/logs`]: () => json(410, { message: "expired" }),
        [`GET ${R}/actions/runs/65/jobs`]: jobsOf(5),
        [`GET ${R}/actions/jobs/5/logs`]: redirect("/gone"),
        "GET /gone": () => new Response("no such blob", { status: 404 }),
        [`GET ${R}/check-runs/1`]: () => json(200, { output: { title: "red", summary: null } }),
      });
      const h = host(fetch);
      const read = (id: string) => h.workflowRunLog("albernhagen/andy-intelligence", id, 100);
      await expect(read("60")).rejects.toMatchObject({ status: 503 });
      await expect(read("61")).rejects.toMatchObject({ status: 502 });
      await expect(read("62")).rejects.toMatchObject({ status: 503 });
      await expect(read("63")).rejects.toMatchObject({ status: 500 });
      expect(await read("64")).toBeNull();
      expect(await read("65")).toBeNull();
      // A check's log still falls back to the check's own summary.
      expect(await h.checkLog("albernhagen/andy-intelligence", 1, 100)).toBe("red");
    });

    // AI-1468: a job of the called executor workflow is listed under the calling job's name.
    it("GivenAJobsName_WhenItsRunsLogIsRead_ThenThatJobsLogReturnsAndNoOther", async () => {
      const jobs = [
        { id: 3, name: "run / agent", conclusion: "success" },
        { id: 4, name: "run / report", conclusion: "failure" },
      ];
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/runs/57/jobs`]: () => json(200, { total_count: 2, jobs }),
        [`GET ${R}/actions/jobs/3/logs`]: () =>
          new Response(null, { status: 302, headers: { location: "https://logs.example/b3" } }),
        "GET /b3": () => new Response("the agent's log"),
      });
      const h = host(fetch);
      const read = (job: string) =>
        h.workflowRunLog("albernhagen/andy-intelligence", "57", 100, job);
      expect(await read("agent")).toBe("the agent's log");
      expect(await read("gent")).toBeNull();
    });

    it("GivenACheckWithoutAJobLog_WhenItsLogIsRead_ThenItsSummaryReturnsOrNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/jobs/7/logs`]: () => json(404, { message: "Not Found" }),
        [`GET ${R}/check-runs/7`]: () =>
          json(200, { output: { title: "2 errors", summary: "a.ts is wrong", text: null } }),
        [`GET ${R}/actions/jobs/8/logs`]: () => json(404, { message: "Not Found" }),
        [`GET ${R}/check-runs/8`]: () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).checkLog("albernhagen/andy-intelligence", 7, 1000)).toBe(
        "2 errors\n\na.ts is wrong",
      );
      expect(await host(fetch).checkLog("albernhagen/andy-intelligence", 8, 1000)).toBeNull();
    });

    it("GivenAFailedActionsCheck_WhenRerun_ThenItsJobIsRerunOrARefusalIsFalse", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`POST ${R}/actions/jobs/7/rerun`]: () => json(201, {}),
        [`POST ${R}/actions/jobs/8/rerun`]: () => json(403, { message: "already running" }),
        [`POST ${R}/actions/jobs/9/rerun`]: () => json(500, { message: "boom" }),
      });
      expect(await host(fetch).rerunCheck("albernhagen/andy-intelligence", 7)).toBe(true);
      expect(await host(fetch).rerunCheck("albernhagen/andy-intelligence", 8)).toBe(false);
      await expect(host(fetch).rerunCheck("albernhagen/andy-intelligence", 9)).rejects.toThrow();
    });

    // AI-982 (ADR-0481): the deferral comment, then the review-deferred label, never another.
    it("GivenADeferral_WhenMarked_ThenTheCommentIsPostedBeforeTheOneLabel", async () => {
      const calls: string[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`POST ${R}/issues/12/comments`]: (init) => {
          calls.push(`comment:${JSON.parse(init?.body as string).body}`);
          return json(201, { id: 1 });
        },
        [`POST ${R}/issues/12/labels`]: (init) => {
          calls.push(`labels:${JSON.parse(init?.body as string).labels.join(",")}`);
          return json(200, []);
        },
        [`POST ${R}/issues/13/comments`]: () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).markReviewDeferred("albernhagen/andy-intelligence", 12, "hi")).toBe(
        true,
      );
      expect(calls).toEqual(["comment:hi", "labels:review-deferred"]);
      expect(await host(fetch).markReviewDeferred("albernhagen/andy-intelligence", 13, "hi")).toBe(
        false,
      );
    });

    // AI-1519: a push takes the labels off; one that isn't there is fine, any other is never sent.
    it("GivenReviewLabels_WhenRemoved_ThenOnlyThoseAreDeletedAndAMissingOneIsFine", async () => {
      const gone: string[] = [];
      const remove = (name: string, status: number) => () => {
        gone.push(name);
        return json(status, status === 200 ? [] : { message: "x" });
      };
      const fetch = fakeGitHub({
        ...installed,
        [`DELETE ${R}/issues/12/labels/security-accepted`]: remove("security-accepted", 404),
        [`DELETE ${R}/issues/12/labels/review-deferred`]: remove("review-deferred", 200),
        [`DELETE ${R}/issues/13/labels/review-deferred`]: remove("review-deferred", 500),
      });
      const repo = "albernhagen/andy-intelligence";
      const labels = ["security-accepted", "review-deferred", "keep" as "review-deferred"] as const;
      expect(await host(fetch).removeReviewLabels(repo, 12, labels)).toBe(true);
      expect(gone).toEqual(["security-accepted", "review-deferred"]);
      await expect(host(fetch).removeReviewLabels(repo, 13, ["review-deferred"])).rejects.toThrow();
    });

    it("GivenACheck_WhenPosted_ThenACheckRunIsCreatedOnTheCommit", async () => {
      const bodies: unknown[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`POST ${R}/check-runs`]: (init) => {
          bodies.push(JSON.parse(init?.body as string));
          return json(201, { id: 1 });
        },
      });
      const sha = "a".repeat(40);
      const posted = await host(fetch).postCheck("albernhagen/andy-intelligence", sha, {
        name: "task-evals",
        status: "completed",
        conclusion: "failure",
        title: "Pass rate dropped",
        summary: "Pass rate 60%.",
        detailsUrl: "https://ai.example.com/settings/models",
      });
      expect(posted).toBe(true);
      expect(bodies).toEqual([
        {
          name: "task-evals",
          head_sha: sha,
          status: "completed",
          conclusion: "failure",
          details_url: "https://ai.example.com/settings/models",
          output: { title: "Pass rate dropped", summary: "Pass rate 60%." },
        },
      ]);
      const running = { status: "in_progress" as const, conclusion: null, detailsUrl: null };
      await host(fetch).postCheck("albernhagen/andy-intelligence", sha, {
        name: "task-evals",
        title: "Running",
        summary: "",
        ...running,
      });
      expect(bodies[1]).toEqual({
        name: "task-evals",
        head_sha: sha,
        status: "in_progress",
        output: { title: "Running", summary: "" },
      });
    });

    it("GivenACheckWithAReason_WhenPostedAndRead_ThenItIsTheRunsExternalId", async () => {
      const bodies: { external_id?: string }[] = [];
      const sha = "a".repeat(40);
      const run = (id: number, external_id: string | null) => ({
        ...{ id, external_id, name: `c${id}`, status: "completed", conclusion: "failure" },
        ...{ app: { id: 1 }, html_url: "https://github.com/x", completed_at: null },
      });
      const fetch = fakeGitHub({
        ...installed,
        [`POST ${R}/check-runs`]: (init) => {
          bodies.push(JSON.parse(init?.body as string) as { external_id?: string });
          return json(201, { id: 1 });
        },
        [`GET ${R}/commits/${sha}/check-runs`]: () =>
          json(200, { total_count: 3, check_runs: [run(1, "capped"), run(2, "8c1f"), run(3, "")] }),
      });
      await host(fetch).postCheck("albernhagen/andy-intelligence", sha, {
        ...{ name: "security-review", status: "completed", conclusion: "failure" },
        ...{ title: "Not reviewed", summary: "", detailsUrl: null, reason: "capped" },
      });
      expect(bodies[0]?.external_id).toBe("capped");
      const read = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", sha);
      expect(read.items.map((c) => c.reason)).toEqual(["capped", undefined, undefined]);
    });

    it("GivenABadSha_WhenACheckIsPosted_ThenItThrowsBeforeAnyRequest", async () => {
      const fetch = fakeGitHub({ ...installed });
      const check = {
        name: "task-evals" as const,
        status: "in_progress" as const,
        conclusion: null,
        title: "Running",
        summary: "",
        detailsUrl: null,
      };
      await expect(
        host(fetch).postCheck("albernhagen/andy-intelligence", "main", check),
      ).rejects.toThrow(/sha/);
      // Only `task-evals`: a required CI check's name is refused before any request.
      await expect(
        host(fetch).postCheck("albernhagen/andy-intelligence", "a".repeat(40), {
          ...check,
          name: "ci",
        } as never),
      ).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    });

    it("GivenReviewComments_WhenTheReviewCommentIsRead_ThenTheNewestBotCommentWithTheMarkerReturns", async () => {
      const comment = (login: string, body: string) => ({ user: { login }, body });
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/issues/5/comments`]: (_init, url) =>
          url?.searchParams.get("page") === "1"
            ? json(200, [
                comment("github-actions[bot]", "<!-- adversarial-review -->\nold"),
                // Anyone can start a comment with the marker; only the review bot's count.
                comment("someone", "<!-- adversarial-review -->\nfake"),
                comment("github-actions[bot]", "<!-- security-review -->\nother role"),
                ...Array.from({ length: 97 }, () => comment("someone", "hi")),
              ])
            : json(200, [comment("github-actions[bot]", "<!-- adversarial-review -->\nnewest")]),
        [`GET ${R}/issues/6/comments`]: () => json(404, { message: "Not Found" }),
      });
      const h = host(fetch);
      expect(
        await h.reviewComment("albernhagen/andy-intelligence", 5, "<!-- adversarial-review -->", 6),
      ).toBe("newest");
      expect(
        await h.reviewComment(
          "albernhagen/andy-intelligence",
          6,
          "<!-- adversarial-review -->",
          99,
        ),
      ).toBeNull();
    });

    it("GivenAReviewToShow_WhenPut_ThenTheAppsOwnCommentIsEditedElseANewOnePosted", async () => {
      const marker = "<!-- security-review-main -->";
      const comment = (id: number, login: string) => ({
        id,
        user: { login },
        body: `${marker}\nx`,
      });
      const sent: [string, unknown][] = [];
      const take = (what: string) => (init?: RequestInit) => {
        sent.push([what, JSON.parse(init?.body as string)]);
        return json(200, {});
      };
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/issues/5/comments`]: () =>
          json(200, [
            comment(1, "github-actions[bot]"),
            comment(2, "andy-intelligence[bot]"),
            comment(3, "someone"),
          ]),
        [`GET ${R}/issues/6/comments`]: () => json(200, [comment(1, "github-actions[bot]")]),
        [`GET ${R}/issues/7/comments`]: () => json(404, { message: "Not Found" }),
        [`GET ${R}/issues/8/comments`]: () => json(500, { message: "down" }),
        [`PATCH ${R}/issues/comments/2`]: take("edited 2"),
        [`POST ${R}/issues/6/comments`]: take("posted on 6"),
      });
      const put = (number: number, body = `${marker}\nnew`) =>
        host(fetch).putAppComment("albernhagen/andy-intelligence", number, marker, body);
      expect(await put(5)).toBe(true);
      expect(await put(6)).toBe(true);
      expect(await put(7)).toBe(false);
      await expect(put(8)).rejects.toThrow();
      await expect(put(5, "no marker")).rejects.toThrow(/marker/);
      expect(sent).toEqual([
        ["edited 2", { body: `${marker}\nnew` }],
        ["posted on 6", { body: `${marker}\nnew` }],
      ]);
    });

    it("GivenBranchRules_WhenRequiredChecksRead_ThenOnlyStatusChecksReturn", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/rules/branches/main`]: () =>
          json(200, [
            { type: "deletion" },
            {
              type: "required_status_checks",
              parameters: {
                required_status_checks: [
                  { context: "check", integration_id: 15368 },
                  { context: "x" },
                ],
              },
            },
          ]),
      });
      expect(await host(fetch).listRequiredChecks("albernhagen/andy-intelligence", "main")).toEqual(
        [
          { name: "check", sourceId: "15368" },
          { name: "x", sourceId: null },
        ],
      );
    });

    it("GivenACodeScanningRule_WhenRequiredChecksRead_ThenEachToolIsAFlaggedCheck", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/rules/branches/main`]: () =>
          json(200, [
            {
              type: "required_status_checks",
              parameters: { required_status_checks: [{ context: "check" }] },
            },
            {
              type: "code_scanning",
              parameters: {
                code_scanning_tools: [
                  {
                    tool: "CodeQL",
                    security_alerts_threshold: "high_or_higher",
                    alerts_threshold: "errors",
                  },
                ],
              },
            },
          ]),
      });
      expect(await host(fetch).listRequiredChecks("albernhagen/andy-intelligence", "main")).toEqual(
        [
          { name: "check", sourceId: null },
          {
            name: "CodeQL",
            sourceId: null,
            codeScanning: true,
            blocksOn: { security: "high_or_higher", other: "errors" },
          },
        ],
      );
    });

    it("GivenAThresholdThisCodeDoesNotKnow_WhenRequiredChecksRead_ThenTheToolStillCounts", async () => {
      const tool = {
        tool: "CodeQL",
        security_alerts_threshold: "something_new",
        alerts_threshold: "errors",
      };
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/rules/branches/main`]: () =>
          json(200, [{ type: "code_scanning", parameters: { code_scanning_tools: [tool] } }]),
      });
      expect(await host(fetch).listRequiredChecks("albernhagen/andy-intelligence", "main")).toEqual(
        [{ name: "CodeQL", sourceId: null, codeScanning: true }],
      );
    });

    it("GivenAPassedCodeqlRunWithNewAlerts_WhenRead_ThenItsAlertsAndTheirPlacesReturn", async () => {
      // AI-1484: MEDI PR 700's run: conclusion success, two medium alerts in its title.
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: () =>
          json(200, {
            total_count: 1,
            check_runs: [
              {
                id: 7,
                name: "CodeQL",
                status: "completed",
                conclusion: "success",
                app: { id: 57789 },
                output: {
                  title: "2 new alerts including 2 medium severity security vulnerabilities",
                },
              },
            ],
          }),
        [`GET ${R}/check-runs/7/annotations`]: () =>
          json(200, [
            { path: "apps/web/a.tsx", start_line: 12, title: "Log injection", message: "Bad log." },
          ]),
      });
      const repo = "albernhagen/andy-intelligence";
      expect((await host(fetch).listHeadChecks(repo, "abc")).items).toEqual([
        {
          name: "CodeQL",
          status: "completed",
          conclusion: "success",
          sourceId: "57789",
          id: 7,
          newAlerts: { total: 2, severities: ["medium"] },
        },
      ]);
      expect(await host(fetch).checkAnnotations(repo, 7)).toEqual([
        { title: "Log injection", message: "Bad log.", path: "apps/web/a.tsx", line: 12 },
      ]);
    });

    it.each([
      ["1 new alert including 1 high severity security vulnerability", 1, ["high"]],
      ["5 new alerts including 2 errors", 5, ["error"]],
      ["3 new alerts", 3, []],
    ])("GivenTheTitle_%s_WhenParsed_ThenItsCountAndSeverities", (title, total, severities) => {
      expect(newAlertsIn(title)).toEqual({ total, severities });
    });

    it.each(["No new alerts in code changed by this pull request", "0 new alerts", "", null])(
      "GivenTheTitle_%s_WhenParsed_ThenNoAlerts",
      (title) => expect(newAlertsIn(title)).toBeUndefined(),
    );
  });
});
