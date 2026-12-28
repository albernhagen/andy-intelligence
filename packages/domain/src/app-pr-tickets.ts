import {
  descriptionFirstLine,
  type NewTicket,
  type Project,
  type ProposedPullRequest,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { repoLine } from "./main-fixes";
import { keyedTitle, hasTitleKey } from "./pr-title";
import { projectForRepo } from "./projects";
import { ticketKeyFor } from "./pull-requests";
import type { TicketService } from "./tickets";
import { APP_PR_PREFIX, prLine } from "./pr-owner-tickets";

/**
 * Every PR the App opens gets its own ticket (AI-1310, ADR-0631), so its title can start with a
 * ticket key as every PR's must (AI-1309: the `release-note` check). The ticket is filed in the
 * repo's project before the PR opens, the PR opens as `KEY: title`, and then the ticket is linked
 * to it and moved to Ready for review. It is an owner ticket (`isOwnerTicketFor`): the unowned PR
 * sweep works the PR as before and moves the ticket to Done when the PR merges, or Cancelled when
 * it closes. Nothing builds it (assignee agent, no build from Ready for review).
 *
 * A PR the App opens some other way (the weekly security review workflow, Improve PRs from the
 * executor) gets an owner ticket from the unowned PR sweep, which then retitles it with that
 * ticket's key (`UnownedPullRequests.sweep`); so does an App PR opened before this change.
 */

/** What a PR proposal carries that the ticket needs. */
export interface AppProposal {
  title: string;
  branch: string;
  /** The description as it will open (release note first, `ensurePrFormat`). */
  body: string;
}

/** A ticket title's cap here: the title of the PR after the prefix, cut at a word. */
const MAX_TITLE = 120;
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function log(severity: "INFO" | "WARNING", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "app-pr-tickets", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** The PR title without a leading ticket key, on one line, capped. */
function plainTitle(title: string): string {
  const one = title.replace(/\s+/g, " ").trim();
  const rest = keyedTitle("X-1", one).slice("X-1: ".length);
  return rest.length <= MAX_TITLE ? rest : `${rest.slice(0, MAX_TITLE - 1).trimEnd()}…`;
}

/** The ticket for a PR the App is about to open in `repo`. */
export function appPrTicket(repo: string, proposal: AppProposal): NewTicket {
  const branch = SAFE_BRANCH.test(proposal.branch) ? `\`${proposal.branch}\`` : "its own branch";
  return {
    type: "chore",
    title: `${APP_PR_PREFIX}${plainTitle(proposal.title)}`,
    body: [
      `The Andy Intelligence App opened a PR in ${repo.toLowerCase()} from ${branch}. Every PR title starts with a ticket key, so the App filed this ticket for it (AI-1310). It closes itself: Done when the PR merges, Cancelled when it closes.`,
      repoLine(repo),
    ].join("\n\n"),
    acceptanceCriteria: ["The PR is merged or closed"],
    size: "S",
    sizeReason: "One open PR to settle.",
    overrides: { assignee: "agent" },
  };
}

export class AppPrTickets {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "listProjects" | "linkPullRequest" | "updateTicket"
    >,
    /** Built after the code host (wiring): read when a PR opens. */
    private readonly tickets: () => Pick<TicketService, "create"> | null,
  ) {}

  /**
   * Opens the PR through `openPr` with its ticket's key first in the title. A PR whose branch or
   * description's first line already names a ticket of the project takes that key and no new
   * ticket. A title that already starts with a key, or a repo in no project: opened as given. A
   * ticket that can't be filed throws, so no PR opens without one: the caller reports the failure
   * as it reports a failed PR. A PR that doesn't open cancels its ticket; the error, if any, is
   * rethrown.
   */
  async open<P extends AppProposal>(
    repo: string,
    proposal: P,
    openPr: (p: P) => Promise<ProposedPullRequest | null>,
  ): Promise<ProposedPullRequest | null> {
    if (hasTitleKey(proposal.title)) return openPr(proposal);
    const project = await this.projectOf(repo);
    if (!project) return openPr(proposal);
    const named = ticketKeyFor(project.key, {
      headRef: proposal.branch,
      bodyFirstLine: descriptionFirstLine(proposal.body),
    });
    if (named) return openPr({ ...proposal, title: keyedTitle(named, proposal.title) });
    const ticket = await this.file(project, repo, proposal);
    let pr: ProposedPullRequest | null;
    try {
      pr = await openPr({ ...proposal, title: keyedTitle(ticket.key, proposal.title) });
    } catch (err) {
      await this.cancel(ticket, "The App couldn't open the PR this ticket was for.");
      throw err;
    }
    if (!pr) {
      await this.cancel(ticket, "The App didn't open the PR this ticket was for.");
      return null;
    }
    await this.own(ticket, repo, pr);
    return pr;
  }

  private async projectOf(repo: string): Promise<Project | null> {
    try {
      return projectForRepo(await this.tracker.listProjects(), repo);
    } catch (err) {
      log("WARNING", "App PR project not read", { repo, error: errorText(err) });
      return null;
    }
  }

  private async file(project: Project, repo: string, proposal: AppProposal): Promise<Ticket> {
    const service = this.tickets();
    try {
      if (!service) throw new Error("no ticket service");
      return await service.create(project.id, appPrTicket(repo, proposal), "system");
    } catch (err) {
      log("WARNING", "App PR ticket not filed", { repo, error: errorText(err) });
      throw new Error(`The App couldn't file the ticket its PR needs: ${errorText(err)}`, {
        cause: err,
      });
    }
  }

  /**
   * Adds the PR's line and moves the ticket to Ready for review, then links it to the PR. The
   * line makes it the PR's owner (`isOwnerTicketFor`); if that write fails, the ticket is
   * cancelled, so no stray ticket waits and the sweep files the PR's owner instead. A failed link
   * alone leaves the owner as it is (the link only adds the PR to its history).
   */
  private async own(ticket: Ticket, repo: string, pr: ProposedPullRequest) {
    const fields = { repo, pr: pr.number, ticket: ticket.key };
    try {
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        {
          fields: { body: `${ticket.body}\n\n${prLine(repo, pr.number)}` },
          stage: {
            to: "ready_for_review",
            forced: true,
            reason: `PR #${pr.number} is open: this ticket owns it until it merges or closes.`,
          },
        },
        "system",
      );
    } catch (err) {
      log("WARNING", "App PR ticket not linked", { ...fields, error: errorText(err) });
      await this.cancel(ticket, `The App couldn't record PR #${pr.number} on this ticket.`);
      return;
    }
    try {
      const link = { number: pr.number, url: pr.url, state: "open" as const, mergeSha: null };
      await this.tracker.linkPullRequest(ticket.projectId, ticket.id, link, "system");
      log("INFO", "App PR got its ticket", fields);
    } catch (err) {
      log("WARNING", "App PR link not recorded", { ...fields, error: errorText(err) });
    }
  }

  private async cancel(ticket: Ticket, reason: string) {
    try {
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        { stage: { to: "cancelled", forced: true, reason } },
        "system",
      );
    } catch (err) {
      log("WARNING", "App PR ticket not cancelled", { ticket: ticket.key, error: errorText(err) });
    }
  }
}
