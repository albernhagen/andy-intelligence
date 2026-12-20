import { useState, type ReactNode } from "react";
import type { Stage, Ticket } from "@andy/contracts";
import { isForwardMove } from "@andy/domain";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { PanelSelect } from "@/components/PanelSelect";
import { QueryError } from "@/components/Status";
import { useMoveTicket, useProjects, useSetUpNext } from "@/lib/queries";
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
 * Stage moves (ARCHITECTURE §4.1). The page's one filled button is the workflow strip's (AI-909):
 * every move here sits under "Move…": the allowed moves (Ready only once the Ready checklist is
 * met), Up next, and Andy's forced move to any other stage (ADR-0057, optional reason; history
 * marks it forced). The API enforces the rules (e.g. DoR for Backlog → Ready); its errors show here.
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
 * closing an epic that waits for Andy's check (all its tickets Done, and `needsCheck` on or its
 * e2e run not passed yet: AI-858). The server refuses it while its last e2e run failed.
 */
function EpicMoveControls({ ticket, aside }: { ticket: Ticket; aside?: ReactNode }) {
  const move = useMoveTicket({ projectId: ticket.projectId, ticketId: ticket.id });
  const waiting = ticket.stage === "ready_for_review";
  return (
    <section aria-label="Move" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {waiting ? (
          // Outline: the workflow strip's "Check it and move it to Done" is the filled one (AI-909).
          <Button
            size="sm"
            variant="outline"
            className="max-sm:w-full"
            disabled={move.isPending}
            onClick={() => move.mutate({ to: "done", force: false, reason: null })}
          >
            Close epic
          </Button>
        ) : (
          <span className="text-xs text-muted-foreground">
            Its state follows its tickets; it closes itself when the last one is Done.
          </span>
        )}
        {aside}
      </div>
      {move.error && <QueryError error={move.error} />}
    </section>
  );
}

function StageMoveControls({ ticket, aside }: { ticket: Ticket; aside?: ReactNode }) {
  const move = useMoveTicket({ projectId: ticket.projectId, ticketId: ticket.id });
  const upNext = useSetUpNext(ticket.projectId);
  const inUpNext = ticket.upNextRank !== null;
  // AI-181: Verifying is a normal move only where the project deploys.
  const project = useProjects().data?.find((p) => p.id === ticket.projectId);
  const deploys = (project?.deployKind ?? "none") !== "none";
  const { allowed, forced } = moveOptions(ticket.stage, deploys);
  // AI-909: Backlog → Ready is offered only once the Ready checklist is met (the API refuses it
  // otherwise); refine fills it, or Force move overrides it.
  const others = allowed.filter(
    (s) => !(ticket.stage === "backlog" && s === "ready" && ticket.dorStatus !== "met"),
  );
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
          {others.map((s) => (
            <Button
              key={s}
              size="sm"
              variant="outline"
              disabled={move.isPending}
              onClick={() => move.mutate({ to: s, force: false, reason: null })}
            >
              Move to {STAGE_LABELS[s]}
            </Button>
          ))}
          {ticket.stage === "backlog" && (
            <Button
              size="sm"
              variant="outline"
              disabled={upNext.isPending}
              onClick={() => upNext.mutate({ ticketId: ticket.id, upNext: !inUpNext })}
            >
              {inUpNext ? "Back to Ideas" : "Move to Up next"}
            </Button>
          )}
          {!forcing && (
            <Button size="sm" variant="ghost" onClick={() => setForcing(true)}>
              Force move…
            </Button>
          )}
        </div>
      )}

      {upNext.error && <QueryError error={upNext.error} />}
      {more && forcing && (
        <form
          className="space-y-2 rounded-md border border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!to) return;
            move.mutate(
              { to, force: true, reason: reason.trim() || null },
              {
                onSuccess: () => {
                  setForcing(false);
                  setTo("");
                  setReason("");
                },
              },
            );
          }}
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
            <Button type="submit" size="sm" variant="outline" disabled={move.isPending || !to}>
              Force move
            </Button>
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
