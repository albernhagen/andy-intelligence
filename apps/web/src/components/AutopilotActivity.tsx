import type { AutopilotAction } from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { errorText } from "@/lib/api";
import { useAutopilot, useUndoAutopilotAction } from "@/lib/queries";
import { dateTime } from "@/lib/format";

const button =
  "rounded-md border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50 max-sm:min-h-11 max-sm:px-3";

/** What each kind of action did, in words. */
const KIND_TEXT: Record<AutopilotAction["kind"], string> = {
  accept_config_change: "Accepted config proposal",
  reject_config_change: "Rejected config proposal",
  restart_task: "Started a failed task again",
  end_no_change: "Moved to Done, nothing to change",
  send_back_no_change: "Sent back to refine, nothing to change",
  move_to_done: "Moved to Done",
  approve_breakdown: "Approved epic breakdown",
};

/** A ticket or epic breakdown action's subject title is `KEY: title` (AI-718, AI-720): the key is a link. */
const KEYED = /^([A-Z][A-Z0-9]{0,9}-\d+): (.*)$/s;

function Subject({ subject }: { subject: AutopilotAction["subject"] }) {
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
      <h3 className="text-sm font-medium">Autopilot activity</h3>
      {autopilot.error && (
        <QueryError
          error={autopilot.error}
          what="Autopilot's activity"
          onRetry={() => void autopilot.refetch()}
        />
      )}
      {undo.error && <p className="text-xs text-destructive">{errorText(undo.error)}</p>}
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
                  {KIND_TEXT[a.kind]}: <Subject subject={a.subject} />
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
                  {dateTime(a.at)} · {a.reason}
                </p>
              </div>
              {a.undoneAt ? (
                <span className="text-xs text-muted-foreground">Undone</span>
              ) : (
                <button
                  type="button"
                  className={button}
                  disabled={undo.isPending}
                  onClick={() => undo.mutate(a.id)}
                >
                  Undo
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
