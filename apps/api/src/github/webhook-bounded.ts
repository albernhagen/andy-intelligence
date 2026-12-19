import type { Services } from "../services";
import type { WebhookDeps } from "./webhooks";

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

/** ADR-0223: the automatic merge queue offer, when `merge_pr`'s service exists. */
export function autoOffer(merges: Services["merges"]): Pick<WebhookDeps, "autoOfferSessionPr"> {
  if (!merges) return {};
  return { autoOfferSessionPr: (project, repo, n) => merges.autoOffer(project, repo, n) };
}
