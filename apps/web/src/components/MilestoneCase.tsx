import { useState } from "react";
import type { RemainingEstimate } from "@andy/domain";
import {
  MILESTONE_CASE_LINE_MAX,
  type CostTotals,
  type MilestoneCase as Case,
} from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { formatCostTotals, formatRemaining } from "@/components/TicketCostLine";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { Field, Textarea } from "@/components/ui/input";
import { useSetMilestoneCase } from "@/lib/queries";

/**
 * A milestone's case beside its status control (ADR-0149, AI-365): who it serves, the expected
 * return, the cheapest way to test it, its effort (derived on the server from its tickets) and
 * what its tickets' agent tasks have cost so far (AI-456).
 * The owner writes or edits it here; each save goes through the milestone route, so the API
 * refuses anyone else and logs the change. With no case it says so, and approving still works.
 */

export interface Effort {
  tickets: number;
  sizes: { S: number; M: number; L: number; unsized: number };
}

const LINES: { key: keyof Case; label: string; hint: string }[] = [
  { key: "serves", label: "Serves", hint: "Who gains from it" },
  { key: "expectedReturn", label: "Expected return", hint: "What they gain, and how you'll know" },
  { key: "cheapestTest", label: "Cheapest test", hint: "How to test it's worth it first" },
];

/** "5 tickets: 2 S, 2 M, 1 unsized"; sizes with none are left out. */
export function effortText({ tickets, sizes }: Effort): string {
  if (tickets === 0) return "No tickets yet";
  const parts = (["S", "M", "L", "unsized"] as const)
    .filter((s) => sizes[s] > 0)
    .map((s) => `${sizes[s]} ${s}`);
  return `${tickets} ${tickets === 1 ? "ticket" : "tickets"}: ${parts.join(", ")}`;
}

export function MilestoneCaseView({
  projectId,
  milestone: m,
}: {
  projectId: string;
  milestone: {
    id: string;
    name: string;
    case: Case | null;
    effort: Effort;
    cost?: CostTotals & { partial: boolean };
    estimate?: RemainingEstimate;
  };
}) {
  const [editing, setEditing] = useState(false);
  return (
    <section aria-label={`Case for ${m.name}`} className="space-y-2 text-sm">
      {editing ? (
        <CaseForm projectId={projectId} milestone={m} onDone={() => setEditing(false)} />
      ) : m.case ? (
        <dl className="grid gap-x-3 gap-y-1 sm:grid-cols-[max-content_1fr]">
          {LINES.map((l) => (
            <div key={l.key} className="contents">
              <dt className="text-muted-foreground">{l.label}</dt>
              <dd className="min-w-0 break-words">{m.case![l.key]}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-muted-foreground">No case written yet. You can still approve it.</p>
      )}
      <p>
        <span className="text-muted-foreground">Effort </span>
        {effortText(m.effort)}
      </p>
      {m.cost && m.cost.completedRuns > 0 && (
        <p aria-label={`Cost of ${m.name}`}>{formatCostTotals(m.cost, m.cost.partial)}</p>
      )}
      {m.estimate && formatRemaining(m.estimate) && (
        <p aria-label={`Estimate for ${m.name}`}>
          {formatRemaining(m.estimate)}, from finished tickets of the same size at API prices
        </p>
      )}
      {!editing && (
        <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>
          {m.case ? "Edit case" : "Write case"}
        </Button>
      )}
    </section>
  );
}

function CaseForm({
  projectId,
  milestone: m,
  onDone,
}: {
  projectId: string;
  milestone: { id: string; name: string; case: Case | null };
  onDone: () => void;
}) {
  const set = useSetMilestoneCase(projectId);
  const [draft, setDraft] = useState<Case>(
    m.case ?? { serves: "", expectedReturn: "", cheapestTest: "" },
  );
  const complete = LINES.every((l) => draft[l.key].trim().length > 0);
  return (
    <form className="space-y-2" onSubmit={(e) => e.preventDefault()}>
      {LINES.map((l) => (
        <Field key={l.key} label={l.label}>
          <Textarea
            className="min-h-12"
            placeholder={l.hint}
            maxLength={MILESTONE_CASE_LINE_MAX}
            value={draft[l.key]}
            onChange={(e) => setDraft({ ...draft, [l.key]: e.target.value })}
          />
        </Field>
      ))}
      <div className="flex flex-wrap gap-2">
        <ActionButton
          type="submit"
          size="sm"
          mutation={set}
          variables={{ milestoneId: m.id, case: draft }}
          disabled={!complete}
          pending="Saving…"
          done={false}
          showError={false}
          onDone={onDone}
        >
          Save case
        </ActionButton>
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>
          Cancel
        </Button>
        {m.case && (
          // Save and Remove share this write, so its error shows once, below.
          <ActionButton
            mutation={set}
            variables={{ milestoneId: m.id, case: null }}
            pending="Removing…"
            done={false}
            showError={false}
            onDone={onDone}
            variant="ghost"
            size="sm"
          >
            Remove case
          </ActionButton>
        )}
      </div>
      {set.error && <QueryError error={set.error} />}
    </form>
  );
}
