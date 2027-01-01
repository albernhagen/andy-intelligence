import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import type { Ticket } from "@andy/contracts";
import {
  FAILURE_CAUSE_LABEL,
  linkedPullRequest,
  needsYouAction,
  needsYouAdvice,
  needsYouLinks,
  taskLinkLabel,
  type HeldAsk,
  type NeedsYouAction,
} from "@andy/domain";
import { ChatAboutThis } from "@/components/chat-opener";
import { nextMove } from "@/components/MoveControls";
import { REFINE_CHAT_ID } from "@/components/RefineChat";
import { QueryError } from "@/components/Status";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import {
  isActiveRun,
  queuedMessage,
  useProjects,
  useRuns,
  useStartRun,
  useFixPlatform,
} from "@/lib/queries";
import {
  useEvents,
  useMoveTicket,
  useRecomputeEpicStage,
  useFreshBuild,
  useUpdateStart,
  useRestoreTolerance,
  useAcceptAssumption,
  usePromoteAssumption,
} from "@/lib/ticket-queries";
import { InlineMarkdown, Markdown } from "@/components/Markdown";

/** Whether the ticket shows the Needs-you box: flagged, and not only for open questions. */
export function showsNeedsYouBox(ticket: Ticket): boolean {
  const advice = needsYouAdvice(ticket);
  return advice !== null && advice.cause !== "questions";
}

/**
 * Why the ticket needs Andy, and what to do: a failed agent task (AI-444, ADR-0177) or a system
 * flag (AI-473, ADR-0189). One filled primary button performs or opens the recommended next step
 * (`needsYouAction`, AI-533): start the task again, move to Done, open the PR, the task, its log,
 * the settings section, the ticket's Refine with Claude chat (AI-656), or recompute an epic's
 * stage from its tickets (AI-865). Secondary links lead to where it is settled (AI-505): the PR, the
 * task (for verify_failed, the verify report) and its log. A platform failure offers no restart:
 * its button has the platform fixed instead (AI-952), filing or reusing a fix ticket.
 * A failed task names its cause and evidence line (AI-653). A not_ready ticket lists its held
 * questions with their recommendation, Accept and Ask me instead (AI-1000); when they are all it
 * misses, Accept the recommendation is the primary, since the refine chat can't settle them.
 * Open questions are their own ask, shown by the question cards. The text renders as safe markdown (AI-543).
 * "Chat about this" opens the chat drawer on the ticket (AI-647); the inbox, which shows its own
 * for every row, turns it off with `chat={false}`.
 */
export function NeedsYouWhy({ ticket, chat = true }: { ticket: Ticket; chat?: boolean }) {
  const path = { projectId: ticket.projectId, ticketId: ticket.id };
  const runs = useRuns(path).data;
  const start = useStartRun(path);
  const move = useMoveTicket(path);
  const fixPlatform = useFixPlatform(path);
  const events = useEvents(path).data ?? [];
  const project = useProjects().data?.find((p) => p.id === ticket.projectId);
  const advice = needsYouAdvice(ticket);
  // Open questions have their own cards on the ticket.
  if (!advice || advice.cause === "questions") return null;
  const pr = linkedPullRequest(events, project?.repos ?? []);
  const action = needsYouAction(advice, pr);
  // The primary's own target isn't repeated as a secondary link.
  const links = needsYouLinks(advice, pr).filter(
    (l) => !(action?.kind === "link" && action.url === l.url),
  );
  const taskId = action?.kind === "task" && action.runId === advice.runId ? null : advice.runId;
  const inFlight = runs?.some(isActiveRun) ?? false;
  const deploys = (project?.deployKind ?? "none") !== "none";
  return (
    <section
      aria-label="Why it needs you"
      className="space-y-2 rounded-md border border-attention/60 bg-attention/20 p-3 text-sm"
    >
      <p className="font-medium">
        <InlineMarkdown>{advice.headline}</InlineMarkdown>
      </p>
      {advice.reason && (
        <Markdown breaks className="wrap-anywhere">
          {advice.reason}
        </Markdown>
      )}
      {advice.failure && (
        // AI-653: the failure's cause, and the line that shows it (plain text: a log line).
        <p className="text-xs text-muted-foreground">
          <span className="font-medium">Cause: </span>
          {FAILURE_CAUSE_LABEL[advice.failure.cause]}
          {advice.platform && " · the platform's fault, not the ticket's"}
          {advice.failure.evidence && advice.failure.evidence !== advice.reason && (
            <code className="mt-1 block wrap-anywhere whitespace-pre-wrap">
              {advice.failure.evidence}
            </code>
          )}
        </p>
      )}
      {advice.held.length > 0 && <HeldList ticket={ticket} held={advice.held} action={action} />}
      <p>
        <span className="font-medium">What to do: </span>
        <InlineMarkdown>{advice.nextStep}</InlineMarkdown>
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {action && (
          <Primary
            ticket={ticket}
            action={action}
            disabled={
              (action.kind === "start" && (start.isPending || inFlight)) ||
              (action.kind === "move" && move.isPending) ||
              (action.kind === "platform_fix" && (fixPlatform.isPending || fixPlatform.isSuccess))
            }
            writes={{ start, move: { mutation: move, to: doneMove(ticket, deploys) }, fixPlatform }}
          />
        )}
        {taskId && (
          <Link
            to="/p/$projectId/runs/$runId"
            params={{ projectId: ticket.projectId, runId: taskId }}
            className="underline underline-offset-2"
          >
            {taskLinkLabel(advice)}
          </Link>
        )}
        {links.map((l) => (
          <a
            key={l.url}
            href={l.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline underline-offset-2"
          >
            {l.label}
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        ))}
        {chat && <ChatAboutThis projectId={ticket.projectId} anchor={`ticket:${ticket.key}`} />}
      </div>
      <FixFiled fix={fixPlatform.data?.fix} error={fixPlatform.error} />
    </section>
  );
}

/** The box's Move to Done: forced when Done isn't the ticket's next stage. */
export function doneMove(ticket: Ticket, deploys: boolean) {
  const forward = nextMove(ticket.stage, deploys) === "done";
  return { to: "done" as const, force: !forward, reason: "Moved to Done from the Needs-you box" };
}

/** What Have the platform fix it did (AI-952): the fix it filed, or why it was refused. */
function FixFiled({ fix, error }: { fix: string | undefined; error: Error | null }) {
  if (error) return <QueryError error={error} />;
  if (!fix) return null;
  return (
    <p role="status" className="text-muted-foreground">
      Platform fix {fix} is filed and its build started; this ticket goes on when it is Done.
    </p>
  );
}

/**
 * The held questions (AI-1000): each with what accepting keeps, Accept and Ask me instead, which
 * makes it an open question. When they are all the ticket misses, the first one's Accept is the
 * box's filled primary (`accept_assumption`), placed here beside its question.
 */
function HeldList({
  ticket,
  held,
  action,
}: {
  ticket: Ticket;
  held: HeldAsk[];
  action: NeedsYouAction | null;
}) {
  const primary = action?.kind === "accept_assumption" ? action : null;
  const path = { projectId: ticket.projectId, ticketId: ticket.id };
  const accept = useAcceptAssumption(path);
  const promote = usePromoteAssumption(path);
  const busy = accept.isPending || promote.isPending;
  return (
    <>
      <ul aria-label="Held questions" className="space-y-2">
        {held.map((h) => (
          <li key={h.id} className="space-y-1 rounded-md border border-border bg-background p-2">
            <p className="font-medium">
              <InlineMarkdown>{h.question}</InlineMarkdown>
            </p>
            <p>
              <span className="text-muted-foreground">Recommended: </span>
              <InlineMarkdown>{h.recommendation}</InlineMarkdown>
            </p>
            <div className="flex flex-wrap gap-2">
              <ActionButton
                mutation={accept}
                variables={h.id}
                pending="Accepting…"
                done={false}
                size="sm"
                variant={h.id === primary?.assumptionId ? "default" : "outline"}
                className="max-sm:w-full"
                disabled={busy}
              >
                {h.id === primary?.assumptionId ? primary.label : "Accept"}
              </ActionButton>
              <ActionButton
                mutation={promote}
                variables={h.id}
                pending="Asking…"
                done={false}
                size="sm"
                variant="outline"
                disabled={busy}
              >
                Ask me instead
              </ActionButton>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

/** The ticket page's fields (description, lists, details): an epic's "Fill the missing fields" (AI-656). */
export const TICKET_FIELDS_ID = "fields";

/** The writes the box's primary may start; each button shows its own pending and error (AI-1128). */
interface PrimaryWrites {
  start: ReturnType<typeof useStartRun>;
  move: { mutation: ReturnType<typeof useMoveTicket>; to: ReturnType<typeof doneMove> };
  fixPlatform: ReturnType<typeof useFixPlatform>;
}

/** The box's one filled primary button (AI-533). */
function Primary({
  ticket,
  action,
  disabled,
  writes,
}: {
  ticket: Ticket;
  action: NeedsYouAction;
  disabled: boolean;
  writes: PrimaryWrites;
}): React.JSX.Element | null {
  const cls = "max-sm:w-full";
  // Each of these calls the API for the ticket. A new action kind handled neither here nor in
  // the switch fails typecheck at the switch's `never` check.
  if (callsApi(action))
    return <TicketActionButton ticket={ticket} action={action} className={cls} />;
  switch (action.kind) {
    case "start":
    case "platform_fix":
    case "move":
      return <PrimaryWrite ticket={ticket} action={action} disabled={disabled} writes={writes} />;
    case "accept_assumption":
      // Beside its question, in `HeldList`.
      return null;
    case "link":
      return (
        <Button asChild size="sm" className={cls}>
          <a href={action.url} target="_blank" rel="noopener noreferrer">
            {action.label}
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        </Button>
      );
    case "task":
      return (
        <Button asChild size="sm" className={cls}>
          <Link
            to="/p/$projectId/runs/$runId"
            params={{ projectId: ticket.projectId, runId: action.runId }}
          >
            {action.label}
          </Link>
        </Button>
      );
    case "settings":
      return (
        <Button asChild size="sm" className={cls}>
          <Link
            to="/p/$projectId/settings"
            params={{ projectId: ticket.projectId }}
            hash={action.section}
          >
            {action.label}
          </Link>
        </Button>
      );
    case "refine_chat":
    case "fields":
      // The ticket page's chat (`RefineChat`) or fields; from the inbox it opens the page.
      return (
        <Button asChild size="sm" className={cls}>
          <Link
            to="/p/$projectId/t/$ticketRef"
            params={{ projectId: ticket.projectId, ticketRef: ticket.key }}
            hash={action.kind === "fields" ? TICKET_FIELDS_ID : REFINE_CHAT_ID}
            hashScrollIntoView={{ block: "start" }}
          >
            {action.label}
          </Link>
        </Button>
      );
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

/** The primaries that start a write: start a task, have the platform fix it, move to Done. */
function PrimaryWrite({
  ticket,
  action,
  disabled,
  writes,
}: {
  ticket: Ticket;
  action: Extract<NeedsYouAction, { kind: "start" | "platform_fix" | "move" }>;
  disabled: boolean;
  writes: PrimaryWrites;
}) {
  const cls = "max-sm:w-full";
  switch (action.kind) {
    case "start":
      return (
        <ActionButton
          mutation={writes.start}
          variables={{ step: action.step }}
          pending="Starting…"
          done={(data) => (queuedMessage(data) ? `${queuedMessage(data)}.` : null)}
          size="sm"
          className={cls}
          disabled={disabled}
        >
          {action.label}
        </ActionButton>
      );
    case "platform_fix":
      return (
        // What it filed, or why it was refused, shows below in `FixFiled`.
        <ActionButton
          mutation={writes.fixPlatform}
          pending="Filing…"
          done={false}
          showError={false}
          size="sm"
          className={cls}
          disabled={disabled}
        >
          {action.label}
        </ActionButton>
      );
    case "move":
      // A Done or Cancelled ticket has nothing left to move.
      if (ticket.stage === "done" || ticket.stage === "cancelled") return null;
      return (
        <ActionButton
          mutation={writes.move.mutation}
          variables={writes.move.to}
          pending="Moving…"
          done={false}
          size="sm"
          className={cls}
          disabled={disabled}
        >
          {action.label}
        </ActionButton>
      );
  }
}

/** The action kinds whose button calls the API for the ticket; one list for the type and the check. */
const API_ACTION_KINDS = [
  "recompute_epic",
  "fresh_build",
  "update_start",
  "restore_tolerance",
] as const;

type ApiAction = Extract<NeedsYouAction, { kind: (typeof API_ACTION_KINDS)[number] }>;

function callsApi(action: NeedsYouAction): action is ApiAction {
  return (API_ACTION_KINDS as readonly string[]).includes(action.kind);
}

/**
 * The buttons that call the API for the ticket: recompute an epic, build fresh, update from main,
 * restore a lowered Tolerance.
 */
function TicketActionButton({
  ticket,
  action,
  className,
}: {
  ticket: Ticket;
  action: ApiAction;
  className: string;
}) {
  const props = { ticket, label: action.label, className };
  if (action.kind === "recompute_epic") return <RecomputeButton {...props} />;
  if (action.kind === "fresh_build") return <FreshBuildButton {...props} />;
  if (action.kind === "restore_tolerance") return <RestoreToleranceButton {...props} />;
  return <UpdateStartButton {...props} />;
}

/**
 * A `tolerance_lowered` row's button (AI-1069): sets the project's Tolerance back to before the
 * row and clears it.
 */
function RestoreToleranceButton({
  ticket,
  label,
  className,
}: {
  ticket: Ticket;
  label: string;
  className: string;
}) {
  const restore = useRestoreTolerance({ projectId: ticket.projectId, ticketId: ticket.id });
  return (
    <ActionButton
      mutation={restore}
      pending="Restoring…"
      done="Tolerance restored"
      size="sm"
      className={className}
    >
      {label}
    </ActionButton>
  );
}

/** A `fix_cap` flag's button (AI-866): closes the PR and starts one fresh build from main. */
function FreshBuildButton({
  ticket,
  label,
  className,
}: {
  ticket: Ticket;
  label: string;
  className: string;
}) {
  const fresh = useFreshBuild({ projectId: ticket.projectId, ticketId: ticket.id });
  return (
    <ActionButton
      mutation={fresh}
      pending="Starting…"
      done="Fresh build started"
      size="sm"
      className={className}
    >
      {label}
    </ActionButton>
  );
}

/** A `sync_cap` or `sync_stopped` flag's button (AI-658, AI-1529): one more update from main on the PR. */
function UpdateStartButton({
  ticket,
  label,
  className,
}: {
  ticket: Ticket;
  label: string;
  className: string;
}) {
  const update = useUpdateStart({ projectId: ticket.projectId, ticketId: ticket.id });
  return (
    <ActionButton
      mutation={update}
      pending="Starting…"
      done="Update from main started"
      size="sm"
      className={className}
    >
      {label}
    </ActionButton>
  );
}

/** An `epic_sync` flag's button (AI-865): recomputes the epic's stage from its tickets. */
function RecomputeButton({
  ticket,
  label,
  className,
}: {
  ticket: Ticket;
  label: string;
  className: string;
}) {
  const recompute = useRecomputeEpicStage({ projectId: ticket.projectId, ticketId: ticket.id });
  return (
    <ActionButton
      mutation={recompute}
      pending="Recomputing…"
      done="Stage recomputed"
      size="sm"
      className={className}
    >
      {label}
    </ActionButton>
  );
}
