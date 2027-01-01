import type { CodeHost, DeploymentStore, Ticket, TicketEvent, WorkTracker } from "@andy/contracts";
import type { ParseYaml } from "./gate-workflow";
import { startsOnPush } from "./onboarding-deploy";
import type { TicketService } from "./tickets";
import { verifyStartsSinceEntry } from "./verify-history";

/**
 * Merges that start no deploy in an `own-workflow` project (AI-1516). Its workflow has its own path
 * filters, so the platform can't tell from the changed files which merges deploy. Each merged
 * ticket enters Verifying, and a few minutes later GitHub is asked once whether the named workflow
 * has a run for the merge commit (one that concluded `skipped` isn't one). None: the ticket goes
 * to Done, as a docs-only merge does in a `cloud-run` project. `VerifyingChecks` queues this check
 * and runs it on delivery.
 *
 * No run proves "no deploy" only for a workflow that starts on a push to the default branch, and
 * only while no deploy recorded since the merge contains it (AI-1563). Otherwise the ticket waits.
 */

/** How long after the merge GitHub is asked: a run that starts at all is listed within seconds. */
export const DEPLOY_START_MS = 5 * 60 * 1000;
/** A delivery this much early still counts: the queue's clock and the event's may differ. */
const CLOCK_SLACK_MS = 60 * 1000;
/** A deploy this long before the merge was linked may still contain it: a webhook can be late. */
const LINK_LAG_MS = 60 * 60 * 1000;

export type DeployStartOutcome =
  /** Nothing deploys its merge (no run, and no other way one could come): moved to Done. */
  | "no_deploy"
  /** Its merge has a run, or a recorded deploy contains it: that deploy or the 2-hour check. */
  | "deploying"
  /** A deploy may still come, or a read failed: the 2-hour check decides. */
  | "deploy_unknown";

/** Whether a person moved the ticket in, not a merge or an agent session. */
export const movedByHand = (entry: Pick<TicketEvent, "actor">): boolean =>
  entry.actor !== "system" && !entry.actor.startsWith("agent:");

const shaOf = (e: TicketEvent) =>
  e.kind === "pr_linked" && e.data.state === "merged" && typeof e.data.mergeSha === "string"
    ? [e.data.mergeSha]
    : [];

/**
 * The merge commits the ticket waits on, given the index of its entry into Verifying: the merge
 * that moved it there (linked just before) and any merged since.
 */
function mergesWaiting(events: readonly TicketEvent[], entry: number): string[] {
  const before = events.slice(0, entry).flatMap(shaOf).slice(-1);
  return [...new Set([...before, ...events.slice(entry + 1).flatMap(shaOf)])];
}

/** When the first of `merges` was linked: a re-entry into Verifying comes long after it. */
function firstLinked(events: readonly TicketEvent[], merges: readonly string[]): number {
  const linked = events.filter((e) => shaOf(e).some((sha) => merges.includes(sha)));
  return Math.min(...linked.map((e) => Date.parse(e.createdAt)));
}

export class DeployStartCheck {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "addComment">,
    private readonly host: Pick<
      CodeHost,
      "hasWorkflowRun" | "getRepo" | "readFile" | "headContains"
    >,
    /** Built after this (services wiring): read when a ticket moves. */
    private readonly tickets: () => Pick<TicketService, "move"> | null,
    private readonly now: () => Date,
    /** What rules out another deploy: the recorded ones, and the reader of the workflow file. */
    private readonly other: {
      deployments: Pick<DeploymentStore, "list">;
      parseYaml: ParseYaml;
    },
  ) {}

  /**
   * Whether the merge that put the ticket in Verifying (the event at `at`) started a run. A
   * cancelled run counts: the next deploy that contains the commit settles it. A skipped one
   * doesn't. Null: this check isn't for this ticket or this entry.
   */
  async check(
    ticket: Pick<Ticket, "projectId" | "id">,
    events: TicketEvent[],
    at: number,
  ): Promise<DeployStartOutcome | null> {
    const entry = events[at];
    if (!entry || movedByHand(entry)) return null;
    // An older entry's check: this entry has its own.
    const waited = this.now().getTime() - Date.parse(entry.createdAt);
    if (waited < DEPLOY_START_MS - CLOCK_SLACK_MS) return null;
    const project = await this.tracker.getProject(ticket.projectId);
    if (project?.deployKind !== "own-workflow") return null;
    const { deployWorkflow: workflow, repos } = project;
    const merges = mergesWaiting(events, at);
    if (!workflow || !repos[0] || merges.length === 0) return null;
    // A deploy that contains the merge came already, and its post-deploy check has the ticket.
    if (verifyStartsSinceEntry(events) > 0) return "deploying";
    for (const sha of merges) {
      const ran = await this.hasRun(repos[0], workflow, sha);
      if (ran !== false) return ran ? "deploying" : "deploy_unknown";
    }
    const since = firstLinked(events, merges) - LINK_LAG_MS;
    const other = await this.otherDeploy(project.id, repos[0], workflow, merges, since);
    if (other) return other;
    await this.done(ticket, workflow, merges);
    return "no_deploy";
  }

  private async done(
    ticket: Pick<Ticket, "projectId" | "id">,
    workflow: string,
    merges: readonly string[],
  ): Promise<void> {
    const tickets = this.tickets();
    // Thrown, so the queue delivers the check again.
    if (!tickets) throw new Error("the ticket service isn't built yet");
    const commits = merges.map((sha) => sha.slice(0, 7)).join(", ");
    const reason = `This merge started no deploy: \`${workflow}\` has no run for ${commits}, or only skipped ones`;
    await tickets.move(ticket.projectId, ticket.id, "done", "system", { reason });
    await this.tracker.addComment(
      ticket.projectId,
      ticket.id,
      `${reason}. So there is no deploy to wait for or check, and the ticket is Done.`,
      "system",
    );
  }

  /**
   * What may still deploy merges that have no run of their own; null when nothing can. A deploy
   * recorded since the merge that contains one has it, whether it succeeded or failed. Else the
   * workflow must start on a push to the default branch: one started by hand or after another
   * workflow may run later.
   */
  private async otherDeploy(
    projectId: string,
    repo: string,
    workflow: string,
    merges: readonly string[],
    since: number,
  ): Promise<"deploying" | "deploy_unknown" | null> {
    try {
      // The newest page only: a later deploy on the default branch holds every earlier merge.
      const recorded = await this.other.deployments.list(projectId, "prod");
      for (const d of recorded.filter((d) => Date.parse(d.startedAt) >= since)) {
        for (const sha of merges) {
          const holds = await this.host.headContains(repo, d.gitSha, sha);
          if (holds !== false) return holds ? "deploying" : "deploy_unknown";
        }
      }
      const branch = (await this.host.getRepo(repo))?.defaultBranch;
      if (!branch) return "deploy_unknown";
      for (const sha of merges) {
        // The file as the merge left it: what GitHub read for that push.
        const text = await this.host.readFile(repo, `.github/workflows/${workflow}`, sha);
        if (text === null || !startsOnPush(this.other.parseYaml, text, branch))
          return "deploy_unknown";
      }
      return null;
    } catch (err) {
      log("other deploys not ruled out", { repo, workflow, error: String(err).slice(0, 300) });
      return "deploy_unknown";
    }
  }

  /** Null when GitHub can't say: a failed read, or a repo or workflow it doesn't know. */
  private async hasRun(repo: string, workflow: string, sha: string): Promise<boolean | null> {
    try {
      const ran = await this.host.hasWorkflowRun(repo, workflow, sha);
      if (ran === null) log("deploy runs not readable", { repo, workflow });
      return ran;
    } catch (err) {
      log("deploy runs not read", { repo, workflow, error: String(err).slice(0, 300) });
      return null;
    }
  }
}

function log(message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity: "WARNING", message, component: "verifying", ...fields }));
}
