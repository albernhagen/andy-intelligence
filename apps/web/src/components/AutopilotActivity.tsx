import type { AutopilotAction } from "@andy/contracts";
import { Link } from "@tanstack/react-router";
import { AUTOPILOT_KIND_TEXT } from "@andy/domain";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { ActionButton } from "@/components/ui/action-button";
import { useAutopilot, useUndoAutopilotAction } from "@/lib/queries";
import { dateTime } from "@/lib/format";

/** What each kind of action did, in words (shared with the digests, AI-721). */
const KIND_TEXT = AUTOPILOT_KIND_TEXT;

/** A ticket or epic breakdown action's subject title is `KEY: title` (AI-718, AI-720): the key is a link. */
const KEYED = /^([A-Z][A-Z0-9]{0,9}-\d+): (.*)$/s;

function Subject({
  projectId,
  subject,
}: {
  projectId: string;
  subject: AutopilotAction["subject"];
}) {
  // AI-758: a milestone interview's subject is its milestone: the name links to its page.
  if (subject.type === "milestone_interview") {
    return (
      <Link
        to="/p/$projectId/m/$milestoneId"
        params={{ projectId, milestoneId: subject.id }}
        className="underline-offset-2 hover:underline"
      >
        {subject.title}
      </Link>
    );
  }
  const keyed = subject.type === "config_change" ? null : KEYED.exec(subject.title);
  const [, key, title] = keyed ?? [];
  if (!key) return <>{subject.title}</>;
  return <TicketKey ticketKey={key} title={title ?? null} />;
}

/**
 * What Autopilot did on the project (AI-717, ADR-0247), newest first, under its switch in
 * Settings → Automation: each action, the recommendation it followed, any PR it opened, and Undo,
 * which puts the item back in Needs-you for Andy (a restarted task is cancelled while it runs).
 */
export function AutopilotActivity({ projectId }: { projectId: string }) {
  const autopilot = useAutopilot(projectId);
  const undo = useUndoAutopilotAction(projectId);
  const data = autopilot.data;

  return (
    <section aria-label="Autopilot activity" className="space-y-2 py-2.5">
      <h3 className="heading-section">Autopilot activity</h3>
      {autopilot.error && (
        <QueryError
          error={autopilot.error}
          what="Autopilot's activity"
          onRetry={() => void autopilot.refetch()}
        />
      )}
      {data && (
        <p className="text-xs text-muted-foreground">
          {data.lastDay} of {data.perDay} actions used in the last 24 hours.
        </p>
      )}
      {data && data.actions.length === 0 && (
        <p className="text-xs text-muted-foreground">Autopilot hasn't done anything here yet.</p>
      )}
      {data && data.actions.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {data.actions.map((a) => (
            <li
              key={a.id}
              aria-label={`Autopilot action ${a.id}`}
              className="flex items-start gap-2 px-3 py-2"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <p>
                  {KIND_TEXT[a.kind]}: <Subject projectId={projectId} subject={a.subject} />
                  {a.pullRequest && (
                    <>
                      {" · "}
                      <a
                        href={a.pullRequest.url}
                        target="_blank"
                        rel="noreferrer"
                        className="underline underline-offset-2"
                      >
                        PR #{a.pullRequest.number}
                      </a>
                    </>
                  )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {dateTime(a.at)}
                  {a.askedBy && " · asked by you with Do all"} · {a.reason}
                </p>
              </div>
              {a.undoneAt ? (
                <span className="text-xs text-muted-foreground">Undone</span>
              ) : (
                <ActionButton
                  mutation={undo}
                  variables={a.id}
                  pending="Undoing…"
                  done={false}
                  variant="outline"
                  size="sm"
                  className="h-auto bg-background px-2 py-0.5 text-xs max-sm:min-h-11 max-sm:px-3"
                >
                  Undo
                </ActionButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
