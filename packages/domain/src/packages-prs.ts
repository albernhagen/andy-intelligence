import {
  PACKAGES_BRANCH_PREFIX,
  PACKAGES_LOCKFILE,
  PACKAGES_PR_LIMITS,
  PACKAGES_SCRIPT_BRANCH_PREFIX,
  type AddedPackage,
  type CodeHost,
  type GoModuleNeed,
  type PackagesProposal,
  type PackagesRequest,
  type Run,
  type RunPackagesRequest,
  type RunStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { appPrBody } from "./app-pr-note";
import { MAX_BUILD_RUNS_PER_TICKET } from "./builds";
import { BuildLimit } from "./errors";
import { flagForAndy, flagStartFailed } from "./needs-you-reason";
import { checkPackagesFiles, type PackagesAdditions } from "./packages-check";
import { addedGoModules, checkGoFiles, GO_MERGE_RULE, goModulesBody } from "./packages-go";
import { isOpenOwnerFor } from "./pr-owner-tickets";
import type { RunService } from "./runs";
import { restartRefusal } from "./start-refusal";

/**
 * A build that needs npm packages its repo lacks gets them from the platform (AI-1435, ADR-0706).
 * The build stops and names them; the executor's `packages` job, which holds no credential,
 * resolves them on the default branch; `requested` checks those files against the repo's own
 * copies and opens one pull request, which gets the App's owner ticket like every PR of the App's
 * (ADR-0631). The stopped ticket goes back to Ready, blocked by that owner ticket (`hold`), and
 * its build starts again when the PR merges (`settled`). The PR merges on its own only under the
 * merge queue's rules (`packagesMergeMiss`), and never when it also adds a package.json script
 * (AI-1455, ADR-0732): its branch then says so, and Andy merges it.
 *
 * Go modules (AI-1474, ADR-0737) go the same way with go.mod and go.sum (`packages-go.ts`); that PR
 * merges on its own only under `goModulesMiss` (AI-1475, ADR-0739). One PR holds npm packages or Go modules: a build that names both
 * gets the packages first and asks for the modules when it runs again.
 *
 * Caps (ADR-0191): `PACKAGES_PR_LIMITS.perTicket` requests per ticket, five packages each. A
 * build whose PR opened doesn't count toward the ticket's build limit (AI-1465), which the
 * restart still obeys. Whatever can't be added leaves its reason (`PackagesRequest.note`) and
 * the ticket goes to Needs-you with it, as every such build did before.
 */
export interface PackagesPrFlow {
  /** Opens the packages PR for a running build, or records why there is none. */
  requested(run: Run, repo: string, request: RunPackagesRequest): Promise<PackagesRequest>;
  /** Puts the stopped build's ticket behind its packages PR. False: nothing to wait on. */
  hold(run: Run): Promise<boolean>;
  /** An owner ticket's PR ended, or is about to be closed as `outdated`. Never throws. */
  settled(owner: Ticket, number: number, how: PackagesPrEnd): Promise<void>;
}

/** `outdated`: the platform closes it itself (a conflict, or its change is already on main). */
export type PackagesPrEnd = "merged" | "closed" | "outdated";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "packages-prs", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 200);

/** Text from the resolver as inert prose on one line: it can quote the registry's words. */
const plain = (text: string) =>
  text
    .replace(/[`<>[\]|@#]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PACKAGES_PR_LIMITS.note);

/** Whether an App PR is a packages PR, by its branch. */
export const isPackagesBranch = (headRef: string) => headRef.startsWith(PACKAGES_BRANCH_PREFIX);

/** Whether a packages PR also adds a package.json script, which only Andy merges (AI-1455). */
export const addsPackageScript = (headRef: string) =>
  headRef.startsWith(PACKAGES_SCRIPT_BRANCH_PREFIX);

const label = (p: AddedPackage) => `\`${p.name}\` ${p.version}`;
const where = (p: { workspace: string }) =>
  p.workspace === "." ? "the root" : `\`${p.workspace}\``;

/** What a build stopped for, npm packages then Go modules, by name. */
export const neededNames = (r: { neededPackages: string[]; neededGoModules: GoModuleNeed[] }) => [
  ...r.neededPackages,
  ...new Set(r.neededGoModules.map((m) => m.module)),
];

/** "a, b and 2 more": the package or module names, short enough for a title. */
function titleNames(names: readonly string[]): string {
  const shown = names.slice(0, 3).map((name) => name.slice(0, 50));
  const more = names.length - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

/** A new branch for the run's PR; never a ticket key. */
const branchOf = (run: Pick<Run, "id">, prefix: string = PACKAGES_BRANCH_PREFIX) =>
  `${prefix}${run.id.toLowerCase().replace(/[^a-z0-9]/g, "")}`.slice(0, 60);

/** What a request changes, checked, and the PR for it. */
interface CheckedChange {
  proposal: PackagesProposal;
  added: Pick<NonNullable<PackagesRequest["pullRequest"]>, "packages" | "scripts" | "goModules">;
}

/**
 * The PR. Package names passed `PackageName`, versions `ExactVersion`, and a script's command
 * `PackageScriptCommand`, which can't leave its code span. The stopped ticket's key stays out of
 * the branch and the first line, where it would make this that ticket's PR (`ticketKeyFor`).
 */
export function packagesProposal(
  run: Pick<Run, "id">,
  ticketKey: string,
  { packages, scripts }: PackagesAdditions,
  request: Extract<RunPackagesRequest, { files: unknown }>,
): PackagesProposal {
  const title = `Add ${titleNames(packages.map((p) => p.name))}`;
  const count = packages.length === 1 ? "a package" : `${packages.length} packages`;
  const scripted = scripts.length > 0;
  return {
    branch: branchOf(run, scripted ? PACKAGES_SCRIPT_BRANCH_PREFIX : PACKAGES_BRANCH_PREFIX),
    baseSha: request.baseSha,
    files: request.files,
    message: title,
    title,
    body: appPrBody(
      {
        whatChanged: `This repo gets ${count} a build needs${scripted ? ", with a script in package.json" : ""}.`,
        howItWorks:
          "The build stopped for what it lacked. A job with no credentials picked the newest version at least 7 days old and ran no package code. The build starts again once this merges.",
        risks: `New code from npm that no person has read. It has to pass dependency review, the agent security review and every other check here before it merges.${scripted ? " It also adds a command that CI and later builds may run, written by the build, so it never merges on its own: read the script below, then merge it." : ""} Closing this pull request hands the build back to you.`,
        howVerified: `The platform checked that only these packages${scripted ? " and scripts" : ""} were added, each package at one exact version, and that every package in the lockfile comes from the npm registry.${scripted ? " It ran no script." : ""} This repo's own checks run on this pull request.`,
      },
      [
        `Needed by ${ticketKey}, whose build waits for this.`,
        "",
        ...packages.map((p) => `- ${label(p)}, a ${p.kind} package of ${where(p)}`),
        ...scripts.map((s) => `- Script \`${s.name}\` of ${where(s)}: \`${s.command}\``),
      ].join("\n"),
    ),
  };
}

/** The stopped ticket's comment while its packages PR is open. */
export const packagesWaitComment = (
  pr: NonNullable<PackagesRequest["pullRequest"]>,
  summary: string | null,
) =>
  `The build stopped for packages the repo doesn't have: ${[...pr.packages.map((p) => `${p.name} ${p.version}`), ...pr.goModules.map((m) => `${m.module} ${m.version}`)].join(", ")}. PR #${pr.number} adds them (${pr.ticket}).${pr.scripts?.length ? ` It also adds the package.json script ${pr.scripts.map((s) => s.name).join(", ")}, so it waits for Andy to merge it.` : ""}${pr.goModules.length > 0 ? ` ${GO_MERGE_RULE}` : ""} The build starts again on its own when it merges.${summary ? `\n\n${summary}` : ""}`;

export class PackagesPrs implements PackagesPrFlow {
  constructor(
    private readonly host: Pick<
      CodeHost,
      "getRepo" | "headContains" | "readFile" | "proposePackages"
    > | null,
    private readonly tracker: Pick<
      WorkTracker,
      "getTicket" | "getTicketByKey" | "listTickets" | "updateTicket" | "addComment"
    >,
    private readonly runStore: Pick<RunStore, "listForTicket" | "update">,
    private readonly runs: Pick<RunService, "resumeBuild" | "activeForTicket">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async requested(run: Run, repo: string, request: RunPackagesRequest): Promise<PackagesRequest> {
    // A repeat (the executor retries a lost answer) reads what the first one did or is doing.
    if (run.packagesRequest) return run.packagesRequest;
    const at = this.now().toISOString();
    const save = async (outcome: Partial<PackagesRequest>) => {
      const packagesRequest: PackagesRequest = { at, pullRequest: null, note: null, ...outcome };
      await this.runStore.update(run.id, { packagesRequest }, ["running"]);
      return packagesRequest;
    };
    await save({});
    let outcome: Partial<PackagesRequest>;
    try {
      const opened = await this.open(run, repo, request);
      outcome = typeof opened === "string" ? { note: plain(opened) } : { pullRequest: opened };
    } catch (err) {
      log("WARNING", "packages PR not opened", { runId: run.id, repo, error: errorText(err) });
      outcome = { note: plain(`the pull request couldn't be opened: ${errorText(err)}`) };
    }
    log("INFO", "packages requested", {
      runId: run.id,
      repo,
      pr: outcome.pullRequest?.number ?? null,
      note: outcome.note ?? null,
    });
    return save(outcome);
  }

  /** The opened PR with its owner ticket, or why none opened. */
  private async open(
    run: Run,
    repo: string,
    request: RunPackagesRequest,
  ): Promise<NonNullable<PackagesRequest["pullRequest"]> | string> {
    if ("error" in request) return request.error;
    const ticket = run.ticketId ? await this.tracker.getTicket(run.projectId, run.ticketId) : null;
    const info = await this.host?.getRepo(repo);
    if (!this.host || !info || !ticket) return "GitHub isn't connected for this repo";
    const earlier = (await this.runStore.listForTicket(run.projectId, ticket.id, "build")).filter(
      (r) => r.id !== run.id && r.packagesRequest?.pullRequest,
    );
    if (earlier.length >= PACKAGES_PR_LIMITS.perTicket) {
      return `this ticket already had ${earlier.length} pull requests for packages, the most one ticket gets`;
    }
    // Read at a commit only once it is known to be the default branch's own.
    if (!(await this.host.headContains(repo, info.defaultBranch, request.baseSha))) {
      return "the packages weren't resolved on the default branch";
    }
    const before = await this.current(this.host, repo, request);
    const checked = this.checked(run, ticket.key, request, before);
    if (typeof checked === "string") return checked;
    const pr = await this.host.proposePackages(repo, checked.proposal);
    if (!pr) return "GitHub isn't connected for this repo";
    const owner = (
      await this.tracker.listTickets(run.projectId, { stage: "ready_for_review" })
    ).find((t) => isOpenOwnerFor(t, repo, pr.number));
    if (!owner) {
      return `PR ${pr.number} adds them but has no ticket to wait on: merge it, then start the build again`;
    }
    return { number: pr.number, url: pr.url, ticket: owner.key, ...checked.added };
  }

  /** The repo's own copies of the files the request changes, by path; not the npm lockfile. */
  private async current(
    host: Pick<CodeHost, "readFile">,
    repo: string,
    request: Exclude<RunPackagesRequest, { error: string }>,
  ): Promise<Map<string, string>> {
    const before = new Map<string, string>();
    for (const { path } of "goFiles" in request ? request.goFiles : request.files) {
      if (path === PACKAGES_LOCKFILE) continue;
      const content = await host.readFile(repo, path, request.baseSha);
      if (content !== null) before.set(path, content);
    }
    return before;
  }

  /** The change the files make, checked against `before` (the repo's own copies), or a refusal. */
  private checked(
    run: Run,
    ticketKey: string,
    request: Exclude<RunPackagesRequest, { error: string }>,
    before: ReadonlyMap<string, string>,
  ): CheckedChange | string {
    if (!("goFiles" in request)) {
      const additions = checkPackagesFiles(request.files, before);
      if (typeof additions === "string") return additions;
      const proposal = packagesProposal(run, ticketKey, additions, request);
      return { proposal, added: { ...additions, goModules: [] } };
    }
    const { baseSha, goFiles, goModules: named } = request;
    const changes = checkGoFiles(goFiles, named, before);
    if (typeof changes === "string") return changes;
    const title = `Add ${titleNames([...new Set(named.map((m) => m.module))])}`;
    const body = goModulesBody(ticketKey, changes, named);
    return {
      proposal: { branch: branchOf(run), baseSha, files: goFiles, message: title, title, body },
      added: { packages: [], goModules: addedGoModules(changes, named) },
    };
  }

  async hold(run: Run): Promise<boolean> {
    const pr = run.packagesRequest?.pullRequest;
    if (!pr || !run.ticketId) return false;
    try {
      const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
      if (!ticket || ticket.archived) return false;
      const owner = await this.tracker.getTicketByKey(run.projectId, pr.ticket);
      // It merged or closed while the build was still reporting: nothing would release this.
      if (!owner || owner.stage === "cancelled") return false;
      await this.tracker.updateTicket(
        run.projectId,
        run.ticketId,
        {
          fields: {
            blockedBy: [...new Set([...ticket.blockedBy, pr.ticket])],
            needsAttention: false,
            needsYouReason: null,
          },
          ...(ticket.stage === "in_progress"
            ? {
                stage: {
                  to: "ready" as const,
                  forced: false,
                  reason: `Waiting for PR #${pr.number}, which adds the packages its build needs`,
                },
              }
            : {}),
        },
        "system",
      );
      if (owner.stage === "done") await this.settled(owner, pr.number, "merged");
      return true;
    } catch (err) {
      log("ERROR", "ticket not held for its packages PR", { runId: run.id, error: errorText(err) });
      return false;
    }
  }

  async settled(owner: Ticket, number: number, how: PackagesPrEnd): Promise<void> {
    try {
      const waiting = (await this.tracker.listTickets(owner.projectId, { stage: "ready" })).filter(
        (t) => !t.archived && t.blockedBy.includes(owner.key),
      );
      for (const ticket of waiting) {
        const builds = await this.runStore.listForTicket(ticket.projectId, ticket.id, "build");
        // Newest first: only a ticket whose last build asked for this PR waits on it for packages.
        if (builds[0]?.packagesRequest?.pullRequest?.number !== number) continue;
        await this.release(ticket, owner, number, how);
      }
    } catch (err) {
      log("ERROR", "tickets waiting on a packages PR not released", {
        owner: owner.key,
        pr: number,
        error: errorText(err),
      });
    }
  }

  private async release(ticket: Ticket, owner: Ticket, number: number, how: PackagesPrEnd) {
    if (how === "closed") {
      // Flagged before the blocker goes, so nothing starts the build in between.
      await flagForAndy(
        this.tracker,
        ticket,
        "pr_closed",
        `Needs you: PR #${number}, which adds the packages this build needs, was closed without merging, so the build can't go on. Change the ticket so it doesn't need them, or start the build here to have the platform try again.`,
        this.now(),
      );
    }
    if (how !== "merged") {
      const blockedBy = ticket.blockedBy.filter((k) => k !== owner.key);
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        { fields: { blockedBy } },
        "system",
      );
    }
    if (how === "closed") return;
    const why =
      how === "merged"
        ? `PR #${number} merged, so the packages this build needs are in the repo`
        : `PR #${number}, which adds the packages this build needs, is out of date with the default branch, so the platform closes it and the build looks again`;
    if ((await this.runs.activeForTicket(ticket.projectId, ticket.id)).length > 0) return;
    try {
      const { queued } = await this.runs.resumeBuild(ticket.projectId, ticket.id);
      const next = queued ? "Its build starts when a slot is free." : "Its build started again.";
      await this.tracker.addComment(ticket.projectId, ticket.id, `${why}. ${next}`, "system");
      log("INFO", "build started again after its packages PR", {
        ticket: ticket.key,
        pr: number,
        how,
      });
    } catch (err) {
      // The build dispatcher, woken by the same merge, may have started it first.
      if ((await this.runs.activeForTicket(ticket.projectId, ticket.id)).length > 0) return;
      if (err instanceof BuildLimit) {
        await flagForAndy(
          this.tracker,
          ticket,
          "build_cap",
          `Needs you: ${why}, but this ticket reached its build limit (${MAX_BUILD_RUNS_PER_TICKET} per ticket), so the platform didn't start the build again.`,
          this.now(),
        );
        return;
      }
      await flagStartFailed(
        this.tracker,
        ticket,
        `Needs you: ${why}, but the build couldn't start again: ${errorText(err)}. Start it here once that is settled.`,
        this.now(),
        restartRefusal(err, "build"),
      );
    }
  }
}
