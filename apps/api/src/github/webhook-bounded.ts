import type { CodeHostEvent, Project } from "@andy/contracts";
import {
  type CallBudgetReading,
  delayHourlyPass,
  type HourlyPass,
  type PrSummaryCards,
  type PullRequestSweep,
} from "@andy/domain";
import type { Services } from "../services";
import type { WebhookDeps } from "./webhook-deps";

// Split from webhooks.ts (AI-917, AI-847: max-lines): the delivery's bounded waits and auto offer.

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "github-webhook", ...fields }));
}

/** How long a delivery waits for the bump check after the sync (GitHub gives a delivery 10 s). */
const BUMP_CHECK_WAIT_MS = 3_000;

/** AI-518: the project's bump check, waited on for at most `BUMP_CHECK_WAIT_MS`; logs, never throws. */
export function bumpCheck(
  bumps: Pick<NonNullable<Services["dependencyBumps"]>, "read">,
  projectId: string,
): Promise<void> {
  return bounded("security bump check", bumps.read(projectId), projectId);
}

/** Waits on `work` for at most `BUMP_CHECK_WAIT_MS`; logs a failure or a late finish, never throws. */
export async function bounded(
  what: string,
  work: Promise<unknown>,
  projectId: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), BUMP_CHECK_WAIT_MS);
  });
  const check = work.then(
    () => "done" as const,
    (err: unknown) => {
      log("WARNING", `${what} failed`, {
        projectId,
        error: String(err).slice(0, 300),
      });
      return "failed" as const;
    },
  );
  if ((await Promise.race([check, late])) === "late") {
    log("INFO", `${what} still running after the delivery`, { projectId });
  }
  clearTimeout(timer);
}

/**
 * The project's hourly sweeps, each waited on for at most `BUMP_CHECK_WAIT_MS`: missed PR merges
 * and closes (AI-537), red agent PRs whose check delivery was missed (AI-974), and PRs no ticket
 * owns (AI-730). Each decides on its own whether its hour is up; none throws. AI-1062: on a low
 * GitHub call budget (`budget`), a low-priority project's sweeps wait, logged, for a later
 * delivery; the event's own handling is never delayed.
 */
export async function hourlySweeps(
  project: Project,
  step: <T>(name: string, fn: () => Promise<T>) => Promise<T>,
  sweeps: {
    prs: Pick<PullRequestSweep, "maybeSweep">;
    fixes: WebhookDeps["onFixSweep"];
    unowned: WebhookDeps["unownedPrs"];
    budget?: (() => CallBudgetReading) | undefined;
  },
): Promise<void> {
  const { prs, fixes, unowned, budget } = sweeps;
  const delayed = (pass: HourlyPass) => delayHourlyPass(project, pass, budget?.() ?? null);
  if (!delayed("pull request sweep"))
    await bounded(
      "pull request sweep",
      step("pr sweep", () => prs.maybeSweep(project)),
      project.id,
    );
  if (fixes && !delayed("fix sweep"))
    await bounded(
      "fix sweep",
      step("fix sweep", () => fixes(project)),
      project.id,
    );
  if (unowned && !delayed("unowned PR sweep")) {
    const sweep = () => unowned.maybeSweep(project);
    await bounded("unowned PR sweep", step("unowned sweep", sweep), project.id);
  }
}

/** ADR-0223: the automatic merge queue offer, when `merge_pr`'s service exists. */
export function autoOffer(merges: Services["merges"]): Pick<WebhookDeps, "autoOfferSessionPr"> {
  if (!merges) return {};
  return { autoOfferSessionPr: (project, repo, n) => merges.autoOffer(project, repo, n) };
}

/** AI-665: the card write, logged with its outcome. */
export async function writeCard(
  cards: Pick<PrSummaryCards, "refresh">,
  record: CodeHostEvent,
  project: Project,
): Promise<void> {
  const outcome = await cards.refresh(record, project);
  if (outcome.result !== "ignored" || outcome.reason === "skipped") {
    log("INFO", "webhook pr summary card", { deliveryId: record.deliveryId, ...outcome });
  }
}
