import { useEffect, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import type { Milestone, Ticket } from "@andy/contracts";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";
import { saveLastProject, useProjectChoice } from "@/components/NewProjectField";
import {
  BreakdownStep,
  DescribeEpic,
  DescribeMilestone,
  InterviewStep,
  useToastMilestone,
} from "@/components/NewPlanSteps";
import { RefineStep, StartStep, useToastCreated } from "@/components/NewTicketSteps";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Segmented } from "@/components/ui/segmented";
import { useCreateTicket, useTickets } from "@/lib/queries";
import type { Scope } from "@/lib/scope";
import type { NewKind } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

/**
 * The desktop sidebar's New button (AI-632; AI-682 adds milestone and epic), on every screen,
 * with its `c` hint (a phone has New in its bottom bar). Outline, not filled: the screen's own
 * next step keeps the one primary (design.md); the indigo `+` and its place at the top make it
 * easy to find. It opens on a ticket, the common case; the dialog switches kind.
 */
export function NewButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-keyshortcuts="c"
      className={cn("justify-between", className)}
      onClick={onClick}
    >
      <span className="flex items-center gap-2">
        <Plus aria-hidden className="size-4 text-primary" />
        New ticket
      </span>
      <Kbd>c</Kbd>
    </Button>
  );
}

/** Epics a new ticket can go under: open, not archived, in key order. */
export function openEpics(tickets: readonly Ticket[]): Ticket[] {
  return tickets
    .filter(
      (t) => t.type === "epic" && !t.archived && t.stage !== "done" && t.stage !== "cancelled",
    )
    .sort((a, b) => keyNumber(a.key) - keyNumber(b.key));
}

const keyNumber = (key: string) => Number(key.split("-").pop());

type Step = "describe" | "refine" | "start" | "plan";
const STEPS: Record<NewKind, readonly { id: Step; label: string }[]> = {
  ticket: [
    { id: "describe", label: "Describe" },
    { id: "refine", label: "Refine" },
    { id: "start", label: "Start" },
  ],
  milestone: [
    { id: "describe", label: "Describe" },
    { id: "plan", label: "Interview" },
  ],
  epic: [
    { id: "describe", label: "Describe" },
    { id: "plan", label: "Breakdown" },
  ],
};
const KINDS = [
  { value: "ticket", label: "Ticket" },
  { value: "milestone", label: "Milestone" },
  { value: "epic", label: "Epic" },
] as const satisfies readonly { value: NewKind; label: string }[];
const TITLES: Record<NewKind, string> = {
  ticket: "New ticket",
  milestone: "New milestone",
  epic: "New epic",
};

/**
 * New (AI-632, AI-682), from any screen: a ticket, a milestone or an epic, each into the planning
 * step it already has. Every write is a call MCP also makes.
 * - Ticket: 1 Describe: a title is enough (ADR-0058); **Save to Ideas** ends there. 2 Refine: the
 *   refine chat on the new ticket, still in Ideas so auto-refine can't race it (ADR-0187
 *   amended). 3 Start: where it goes next, defaulted from the project's automation settings
 *   (`create_ticket`, `refine_chat`, `refine_chat_apply`, `promote`, `build`).
 * - Milestone: 1 Describe and approve (`create_milestone`, `set_milestone_status`). 2 its
 *   interview with Claude, which proposes its epics and tickets (`milestone_interview*`).
 * - Epic: 1 Describe and pick its milestone (`create_ticket` type epic, `set_epic_milestone`).
 *   2 its breakdown (`start_epic_breakdown`, `approve_epic_breakdown`).
 */
export function NewDialog({
  open,
  onOpenChange,
  scope,
  initialKind = "ticket",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: Scope;
  initialKind?: NewKind;
}) {
  const [kind, setKind] = useState<NewKind>(initialKind);
  const [step, setStep] = useState<Step>("describe");
  const [created, setCreated] = useState<Ticket | null>(null);
  const [milestone, setMilestone] = useState<Milestone | null>(null);
  const toastCreated = useToastCreated();
  const toastMilestone = useToastMilestone();
  // Each open starts a fresh dialog on the kind it was opened for.
  useEffect(() => {
    if (open) {
      setKind(initialKind);
      setStep("describe");
      setCreated(null);
      setMilestone(null);
    }
  }, [open, initialKind]);

  const finish = () => onOpenChange(false);
  // Closed after the ticket, epic or milestone exists: say where it is.
  const changeOpen = (next: boolean) => {
    if (!next && created) toastCreated(created);
    if (!next && milestone) toastMilestone(milestone);
    onOpenChange(next);
  };
  const steps = STEPS[kind];
  const heading = created
    ? `${TITLES[kind]} · ${created.key}`
    : milestone
      ? `${TITLES[kind]} · ${milestone.name}`
      : TITLES[kind];
  const wide = step === "plan";

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        className={cn("max-h-[90vh] overflow-y-auto", wide ? "sm:max-w-3xl" : "sm:max-w-2xl")}
      >
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
          <DialogDescription asChild>
            <ol aria-label="Steps" className="flex gap-3 text-xs">
              {steps.map((s, i) => (
                <li
                  key={s.id}
                  aria-current={s.id === step ? "step" : undefined}
                  className={s.id === step ? "font-medium text-foreground" : undefined}
                >
                  {i + 1} {s.label}
                </li>
              ))}
            </ol>
          </DialogDescription>
        </DialogHeader>
        {open && step === "describe" && (
          <Segmented label="What to create" value={kind} options={KINDS} onChange={setKind} />
        )}
        {open && step === "describe" && kind === "ticket" && (
          <DescribeStep
            scope={scope}
            cancel={finish}
            onSaved={(ticket) => {
              toastCreated(ticket, "In Ideas.");
              finish();
            }}
            onNext={(ticket) => {
              setCreated(ticket);
              setStep("refine");
            }}
          />
        )}
        {open && step === "describe" && kind === "milestone" && (
          <DescribeMilestone
            scope={scope}
            cancel={finish}
            onCreated={(m) => {
              if (m.status === "approved") {
                setMilestone(m);
                setStep("plan");
              } else {
                toastMilestone(m, "Not reviewed: approve it on its page to plan it.");
                finish();
              }
            }}
          />
        )}
        {open && step === "describe" && kind === "epic" && (
          <DescribeEpic
            scope={scope}
            cancel={finish}
            onCreated={(epic) => {
              setCreated(epic);
              setStep("plan");
            }}
          />
        )}
        {open && step === "refine" && created && (
          <RefineStep created={created} onNext={() => setStep("start")} />
        )}
        {open && step === "start" && created && <StartStep created={created} onDone={finish} />}
        {open && step === "plan" && milestone && (
          <InterviewStep
            milestone={milestone}
            onDone={() => {
              toastMilestone(milestone);
              setMilestone(null);
              finish();
            }}
          />
        )}
        {open && step === "plan" && created && kind === "epic" && (
          <BreakdownStep
            created={created}
            onDone={() => {
              toastCreated(created);
              setCreated(null);
              finish();
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Step 1: project, title, description, epic. Either button creates the ticket in Ideas. */
function DescribeStep(props: {
  scope: Scope;
  cancel: () => void;
  onSaved: (ticket: Ticket) => void;
  onNext: (ticket: Ticket) => void;
}) {
  const { projectId, field, error } = useProjectChoice(props.scope);
  const create = useCreateTicket();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [epicId, setEpicId] = useState("");
  // Which button submitted: Save to Ideas ends here, Next goes on to Refine.
  const [then, setThen] = useState<"save" | "next">("next");

  // An epic from another project never goes with the ticket.
  useEffect(() => setEpicId(""), [projectId]);

  const canSubmit = projectId !== "" && title.trim() !== "" && !create.isPending;

  return (
    <form
      aria-label="New ticket"
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        const by = e.nativeEvent.submitter?.getAttribute("value");
        const next = by === "save" ? "save" : "next";
        setThen(next);
        create.mutate(
          { projectId, title: title.trim(), body, parentId: epicId || null, upNext: false },
          {
            onSuccess: (ticket) => {
              saveLastProject(projectId);
              if (next === "save") props.onSaved(ticket);
              else props.onNext(ticket);
            },
          },
        );
      }}
    >
      {field}
      <Field label="Title">
        <Input
          required
          autoFocus
          autoComplete="off"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </Field>
      <Field label="Description (optional)">
        <MarkdownTextarea value={body} onChange={(e) => setBody(e.target.value)} />
      </Field>
      {projectId && <EpicField projectId={projectId} value={epicId} onChange={setEpicId} />}
      <p className="text-xs text-muted-foreground">
        A title is enough. Next, Claude refines it with you in seconds; or save it to Ideas now.
      </p>
      {error}
      {create.error && <QueryError error={create.error} />}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={props.cancel}>
          Cancel
        </Button>
        <Button type="submit" variant="outline" value="save" disabled={!canSubmit}>
          Save to Ideas
        </Button>
        <Button type="submit" value="next" disabled={!canSubmit}>
          {create.isPending && then === "next" ? "Creating…" : "Next: refine"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** The project's open epics; hidden while it has none. */
function EpicField(props: { projectId: string; value: string; onChange: (id: string) => void }) {
  const tickets = useTickets(props.projectId);
  const epics = useMemo(() => openEpics(tickets.data ?? []), [tickets.data]);
  if (epics.length === 0) return null;
  return (
    <Field label="Epic (optional)">
      <Select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        <option value="">No epic</option>
        {epics.map((e) => (
          <option key={e.id} value={e.id}>
            {e.key}: {e.title}
          </option>
        ))}
      </Select>
    </Field>
  );
}
