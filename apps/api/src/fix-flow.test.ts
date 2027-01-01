import { CLAUDE_EXECUTOR_REF } from "@andy/github";
import { sign } from "@octokit/webhooks-methods";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { TOKEN_PATH, type ActionsClaims } from "./github/token";
import { WEBHOOK_PATH } from "./github/webhooks";

/**
 * AI-443: Fix runs, end to end in-process (ADR-0178): the real API, domain, dispatchers, gate and
 * webhooks, with only GitHub faked. A required CI check fails on an open agent PR (a signed
 * `check_run` delivery); one fix run starts with the end of the check's log; it fetches its
 * context, claims its push token and reports. A second failure gets the second run; the third
 * flags the ticket Needs-you.
 */

const verify = async (jwt: string) => JSON.parse(jwt) as ActionsClaims;
const sha = (c: string) => c.repeat(40);

const buildOutput = {
  summary: "Adds the thing.",
  plan: {
    files: ["apps/web/src/a.ts"],
    steps: ["Write it"],
    tests: ["GivenX_WhenY_ThenZ"],
    riskiestStep: "none",
    rejectedAlternatives: [],
  },
  deviations: [],
  verification: [{ command: "pnpm test", passed: true, output: "12 passed" }],
  failingTestFiles: [],
};

const fixOutput = {
  outcome: "fixed",
  summary: "Fixed the type error in a.ts.",
  reason: "",
  verification: [{ command: "pnpm typecheck", passed: true, output: "ok" }],
};

const REQUIRED = ["ci", "adversarial-review", "security-review"];

interface RunBody {
  id: string;
  step: string;
  status: string;
  fixRun: { number: number; headSha: string; outcome: string | null; pushedSha: string | null };
}

describe("fix run flow", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function world(size: "S" | "M" = "M") {
    const t = githubApp({ verifyActionsToken: verify });
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
    const send = (path: string, method: string, body: unknown) =>
      t.call(path, { method, body: JSON.stringify(body) });
    const project = await json<{ id: string }>(
      send("/api/projects", "POST", { name: "AI", key: "AI", repos: [REPO] }),
    );
    const projectPath = `/api/projects/${project.id}`;
    await send(projectPath, "PATCH", { autoRefine: false, buildEnabled: true, runsAtOnce: 4 });
    t.host.requiredChecks = REQUIRED.map((name) => ({ name, sourceId: "15368" }));
    let delivery = 0;

    const asExecutor = (path: string, init: RequestInit = {}) => {
      const claims: ActionsClaims = {
        repository: REPO,
        workflow_ref: `${REPO}/.github/workflows/agent-run.yml@refs/heads/main`,
        job_workflow_ref: CLAUDE_EXECUTOR_REF,
        run_id: [...t.host.workflowRuns.keys()].at(-1)!,
      };
      return t.call(path, init, JSON.stringify(claims));
    };
    const deliver = async (event: string, body: object) => {
      const payload = JSON.stringify(body);
      return t.app.request(WEBHOOK_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": `d-${++delivery}`,
          "x-hub-signature-256": await sign(createdApp.webhookSecret, payload),
        },
        body: payload,
      });
    };

    const ticket = await json<{ id: string; key: string }>(
      send(`${projectPath}/tickets`, "POST", {
        type: "feature",
        title: "Thing",
        body: "Andy can't do it yet.",
        acceptanceCriteria: ["WHEN Andy asks THE SYSTEM SHALL do it"],
        size,
        sizeReason: "one screen",
      }),
    );
    const ticketPath = `${projectPath}/tickets/${ticket.id}`;
    await send(`${ticketPath}/stage`, "POST", { to: "ready" });
    const run = await json<RunBody>(send(`${ticketPath}/runs`, "POST", { step: "build" }));
    const context = await json<{ branch: string }>(asExecutor(`/runs/${run.id}/context`));
    const url = `https://github.com/${REPO}/pull/40`;
    await asExecutor(`/runs/${run.id}/report`, {
      method: "POST",
      body: JSON.stringify({
        status: "succeeded",
        summary: "done",
        tokensIn: 1,
        tokensOut: 1,
        costUsd: 0,
        output: buildOutput,
        branch: context.branch,
        pullRequest: url,
      }),
    });
    t.host.pullRequests.set(40, {
      pullRequest: {
        number: 40,
        state: "open",
        draft: false,
        title: `${ticket.key}: Thing`,
        bodyFirstLine: `https://ai.andybernhagen.com/p/ai/t/${ticket.key}`,
        fromFork: false,
        intoDefaultBranch: true,
        headRef: context.branch,
        headSha: sha("a"),
        baseRef: "main",
        url,
      },
      files: { items: [{ path: "apps/web/src/a.ts", previousPath: null }], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });

    /** CI fails on `head` (check run `id`); the reviews pass. Delivers the `ci` result. */
    const ciFails = (head: string, id: number, prs: { number: number }[] = [{ number: 40 }]) => {
      const pr = t.host.pullRequests.get(40)!;
      pr.pullRequest.headSha = head;
      pr.checks = {
        complete: true,
        items: REQUIRED.map((name) => ({
          name,
          status: "completed" as const,
          conclusion: name === "ci" ? ("failure" as const) : ("success" as const),
          sourceId: "15368",
          id: name === "ci" ? id : null,
        })),
      };
      return deliver("check_run", {
        action: "completed",
        repository: { full_name: REPO },
        check_run: {
          id,
          name: "ci",
          status: "completed",
          conclusion: "failure",
          head_sha: head,
          html_url: `https://github.com/${REPO}/runs/${id}`,
          pull_requests: prs,
        },
      });
    };
    const fixes = async () =>
      (await json<RunBody[]>(t.call(`${ticketPath}/runs`)))
        .filter((r) => r.step === "fix")
        .reverse();
    const read = () => json<{ needsAttention: boolean }>(t.call(ticketPath));
    const reportFixed = async (runId: string, headSha: string, output: object = fixOutput) =>
      json<{ result: string }>(
        asExecutor(`/runs/${runId}/report`, {
          method: "POST",
          body: JSON.stringify({
            status: "succeeded",
            summary: null,
            tokensIn: 1,
            tokensOut: 1,
            costUsd: 0,
            output,
            branch: context.branch,
            headSha,
          }),
        }),
      );
    return {
      t,
      json,
      asExecutor,
      deliver,
      branch: context.branch,
      ciFails,
      fixes,
      read,
      reportFixed,
    };
  }

  it("GivenARedRequiredCheckOnAnAgentPr_WhenItsResultArrives_ThenAFixRunPushesAndTheThirdFailureNeedsYou", async () => {
    const w = await world();
    w.t.host.checkLogs.set(11, "src/a.ts(3,1): error TS2322: wrong type");

    expect((await w.ciFails(sha("a"), 11)).status).toBe(200);
    const [first, ...more] = await w.fixes();
    expect(more).toEqual([]);
    expect(first).toMatchObject({
      step: "fix",
      status: "queued",
      fixRun: { number: 40, headSha: sha("a"), outcome: null },
    });

    // The executor: the context names the PR branch and head, and carries the log as data.
    const context = await w.json<{ step: string; branch: string; sync: object; prompt: string }>(
      w.asExecutor(`/runs/${first!.id}/context`),
    );
    expect(context).toMatchObject({
      step: "fix",
      branch: w.branch,
      sync: { pullRequest: 40, headSha: sha("a") },
    });
    expect(context.prompt).toContain("error TS2322");
    const grant = { method: "POST", body: JSON.stringify({ runId: first!.id }) };
    expect((await w.asExecutor(TOKEN_PATH, grant)).status).toBe(200);
    expect((await w.asExecutor(TOKEN_PATH, grant)).status).toBe(403);

    expect(await w.reportFixed(first!.id, sha("b"))).toEqual({ result: "recorded" });
    expect((await w.fixes())[0]).toMatchObject({
      status: "succeeded",
      fixRun: { outcome: "fixed", pushedSha: sha("b") },
    });
    expect((await w.read()).needsAttention).toBe(false);

    // The new head fails too: the second and last fix run.
    await w.ciFails(sha("b"), 12);
    const second = (await w.fixes())[1]!;
    expect(second.fixRun).toMatchObject({ headSha: sha("b") });
    await w.asExecutor(`/runs/${second.id}/context`);
    await w.reportFixed(second.id, sha("c"));

    // A third failure starts nothing and flags the ticket.
    await w.ciFails(sha("c"), 13);
    expect(await w.fixes()).toHaveLength(2);
    expect((await w.read()).needsAttention).toBe(true);
  });

  it("GivenAFixMainsBrokenTestStopped_WhenAPushToMainFixesIt_ThenMainIsMergedIntoThePr (AI-1529)", async () => {
    const w = await world("S");
    w.t.host.branches.set(`${REPO.toLowerCase()}#main`, sha("1"));
    await w.ciFails(sha("a"), 11);
    const [fix] = await w.fixes();
    await w.asExecutor(`/runs/${fix!.id}/context`);
    const reason = "infra/plan.test.ts fails on main too.";
    const verification = [{ command: "pnpm test", passed: false, output: "" }];
    const stopped = { outcome: "not_fixed", summary: "Fixed it.", reason, verification };
    await w.reportFixed(fix!.id, sha("a"), stopped);
    expect((await w.read()).needsAttention).toBe(true);

    w.t.host.commitRanges.set(`${sha("1")}...main`, {
      status: "ahead",
      commits: { items: [], complete: true },
      files: { items: ["infra/plan.test.ts"], complete: true },
    });
    const repository = { full_name: REPO, default_branch: "main" };
    await w.deliver("push", { ref: "refs/heads/main", after: sha("2"), repository });

    expect(w.t.host.branchUpdates).toEqual([{ fullName: REPO, number: 40, sha: sha("a") }]);
    expect((await w.read()).needsAttention).toBe(false);
  });

  it("GivenARedAgentPrWhoseCheckDeliveryNamedNoPr_WhenAnyDeliveryArrives_ThenTheHourlyFixSweepStartsItsFix", async () => {
    const w = await world();
    // AI-974 (MEDI-16): the deciding delivery reaches nothing, as when it is missed or dropped.
    expect((await w.ciFails(sha("a"), 11, [])).status).toBe(200);
    const [fix, ...more] = await w.fixes();
    expect(more).toEqual([]);
    expect(fix).toMatchObject({ step: "fix", fixRun: { number: 40, headSha: sha("a") } });

    // Within the hour, later deliveries don't sweep again, and the head already has its fix.
    await w.ciFails(sha("a"), 11, []);
    expect(await w.fixes()).toHaveLength(1);
  });
});
