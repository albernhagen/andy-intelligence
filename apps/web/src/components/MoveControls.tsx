import { useState, type ReactNode } from "react";
import type { Stage, Ticket } from "@andy/contracts";
import { isForwardMove } from "@andy/domain";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { PanelSelect } from "@/components/PanelSelect";
import { QueryError } from "@/components/Status";
import { useProjects } from "@/lib/queries";
import { useMoveTicket } from "@/lib/ticket-queries";
import { useSetUpNext } from "@/lib/idea-queries";
import { STAGE_LABELS, moveOptions } from "@/lib/tickets";

/**
 * The move a ticket would normally make next: the one-step forward move, or reopening a
 * cancelled ticket. Null on Done, where nothing moves forward.
 */
export function nextMove(stage: Stage, deploys = true): Stage | null {
  const { allowed } = moveOptions(stage, deploys);
  return allowed.find((s) => isForwardMove(stage, s)) ?? allowed[0] ?? null;
}

/**
 * Stage moves (ARCHITECTURE §4.1). The page's one filled button is the workflow strip's (AI-909).
 * Andy steers four stages (AI-910, ADR-0361): his one move is Ideas to Up next (and back), under
 * "Move…"; Ready, In progress, review and the post-deploy check are steps the pipeline takes, so
 * there is no plain "Move to Ready" or other stage move here, only reopening a cancelled one. Exceptions go through Force
 * move to any stage (ADR-0057, optional reason; history marks it forced). Its errors show here.
 */
export function MoveControls({ ticket, aside }: { ticket: Ticket; aside?: ReactNode }) {
  return ticket.type === "epic" ? (
    <EpicMoveControls ticket={ticket} aside={aside} />
  ) : (
    <StageMoveControls ticket={ticket} aside={aside} />
  );
}

/**
 * An epic has no moves (ADR-0164): its stage follows its tickets. The one decision left is
 * closing an epic that waits for Andy's check (`needsCheck`, all its tickets Done).
 */
function EpicMoveControls({ ticket, aside }: { ticket: Ticket; aside?: ReactNode }) {
  const move = useMoveTicket({ projectId: ticket.projectId, ticketId: ticket.id });
  const waiting = ticket.needsCheck && ticket.stage === "ready_for_review";
  return (
    <section aria-label="Move" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {waiting ? (
          // Outline: the workflow strip's "Check it and move it to Done" is the filled one (AI-909).
          <ActionButton
            mutation={move}
            variables={{ to: "done", force: false, reason: null }}
            pending="Closing…"
            done={false}
            size="sm"
            variant="outline"
            className="max-sm:w-full"
          >
            Close epic
          </ActionButton>
        ) : (
          <span className="text-xs text-muted-foreground">
            Its state follows its tickets; it closes itself when the last one is Done.
          </span>
        )}
        {aside}
      </div>
    </section>
  );
}

function StageMoveControls({ ticket, aside }: { ticket: Ticket; aside?: ReactNode }) {
  const move = useMoveTicket({ projectId: ticket.projectId, ticketId: ticket.id });
  const upNext = useSetUpNext(ticket.projectId);
  const inUpNext = ticket.upNextRank !== null;
  // AI-181: Verifying (a post-deploy check) is offered only where the project deploys.
  const project = useProjects().data?.find((p) => p.id === ticket.projectId);
  const deploys = (project?.deployKind ?? "none") !== "none";
  const { allowed, forced } = moveOptions(ticket.stage, deploys);
  // Reopening a cancelled ticket stays a plain move: it returns to Ideas, where nothing runs.
  const reopen = ticket.stage === "cancelled" ? allowed : [];
  const [more, setMore] = useState(false);
  const [forcing, setForcing] = useState(false);
  const [to, setTo] = useState<Stage | "">("");
  const [reason, setReason] = useState("");

  return (
    <section aria-label="Move" className="space-y-2">
      {/* AI-375: the stage shows in the panel's status line; this row is the decision. */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          aria-expanded={more}
          aria-controls={`more-moves-${ticket.id}`}
          onClick={() => {
            // Collapsing Move… closes the force form with it, so the two never disagree.
            if (more) setForcing(false);
            setMore(!more);
          }}
        >
          Move…
        </Button>
        {aside}
      </div>

      {more && (
        <div id={`more-moves-${ticket.id}`} className="flex flex-wrap gap-2">
          {reopen.map((s) => (
            // The force form shares this write, so its error shows once, below.
            <ActionButton
              key={s}
              mutation={move}
              variables={{ to: s, force: false, reason: null }}
              pending="Moving…"
              done={false}
              showError={false}
              size="sm"
              variant="outline"
            >
              Move to {STAGE_LABELS[s]}
            </ActionButton>
          ))}
          {ticket.stage === "backlog" && (
            <ActionButton
              mutation={upNext}
              variables={{ ticketId: ticket.id, upNext: !inUpNext }}
              pending="Moving…"
              done={false}
              size="sm"
              variant="outline"
            >
              {inUpNext ? "Back to Ideas" : "Move to Up next"}
            </ActionButton>
          )}
          {!forcing && (
            <Button size="sm" variant="ghost" onClick={() => setForcing(true)}>
              Force move…
            </Button>
          )}
        </div>
      )}

      {more && forcing && (
        <form
          className="space-y-2 rounded-md border border-border p-3"
          // The Force move button starts the write; Enter in the reason clicks it (AI-1128).
          onSubmit={(e) => e.preventDefault()}
        >
          <PanelSelect
            label="Force to"
            placeholder="Pick a stage"
            value={to}
            options={forced.map((s) => ({ value: s, label: STAGE_LABELS[s] }))}
            onValueChange={(v) => setTo(v as Stage)}
          />
          <Field label="Reason (optional)">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <div className="flex gap-2">
            {/* Outline: the next move stays the panel's one primary button (design.md). */}
            {/* Shares the reopen buttons' write, so its error shows once, below. */}
            <ActionButton
              type="submit"
              mutation={move}
              variables={{ to: to || ticket.stage, force: true, reason: reason.trim() || null }}
              pending="Moving…"
              done={false}
              showError={false}
              size="sm"
              variant="outline"
              disabled={!to}
              onDone={() => {
                setForcing(false);
                setTo("");
                setReason("");
              }}
            >
              Force move
            </ActionButton>
            <Button type="button" size="sm" variant="ghost" onClick={() => setForcing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {move.error && <QueryError error={move.error} />}
    </section>
  );
}
