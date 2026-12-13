import { useEffect, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import type { Milestone, NewWorkSort, Ticket } from "@andy/contracts";
import { fallbackSort } from "@andy/domain";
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
import { ApiError } from "@/lib/api";
import { useCreateTicket, useSortNewWork, useTickets } from "@/lib/queries";
import type { Scope } from "@/lib/scope";
import type { NewKind, NewStart } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

/**
 * The desktop sidebar's New button (AI-632, AI-682, AI-916), on every screen, with its `c` hint
 * (a phone has the + in its header). Outline, not filled: the screen's own next step keeps the
 * one primary (design.md); the indigo `+` and its place at the top make it easy to find. It opens
 * on one description box; Claude decides the kind.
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
        New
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

type Step = "describe" | "confirm" | "refine" | "start" | "plan";
const STEPS: Record<NewKind, readonly { id: Step; label: string }[]> = {
  ticket: [
    { id: "describe", label: "Describe" },
    { id: "confirm", label: "Confirm" },
    { id: "refine", label: "Refine" },
    { id: "start", label: "Start" },
  ],
  milestone: [
    { id: "describe", label: "Describe" },
    { id: "confirm", label: "Confirm" },
    { id: "plan", label: "Interview" },
  ],
  epic: [
    { id: "describe", label: "Describe" },
    { id: "confirm", label: "Confirm" },
    { id: "plan", label: "Breakdown" },
  ],
};
const KINDS = [
  { value: "ticket", label: "Ticket" },
  { value: "epic", label: "Epic" },
  { value: "milestone", label: "Milestone" },
] as const satisfies readonly { value: NewKind; label: string }[];
const TITLES: Record<NewKind, string> = {
  ticket: "New ticket",
  milestone: "New milestone",
  epic: "New epic",
};
/** What each kind means, under the switch: the glossary's sizes, in a line. */
const KIND_HINTS: Record<NewKind, string> = {
  ticket: "One change an agent builds in one pull request.",
  epic: "One outcome that takes several tickets.",
  milestone: "A larger goal that spans several epics.",
};

/** The description, sorted (AI-916): its project and Claude's draft, or the fallback. */
interface Sorted {
  projectId: string;
  draft: NewWorkSort;
}

/**
 * New (AI-632, AI-682, AI-916), from any screen. Andy describes the work once; one chat turn
 * sorts it into a ticket, an epic or a milestone and drafts its fields (`sort_new_work`). The
 * next step says which kind and why, with a one-click switch, over that kind's own short form,
 * prefilled; from there each kind goes into the planning step it already has. Every write is a
 * call MCP also makes.
 * - Ticket: confirm (a title is enough, ADR-0058; **Save to Ideas** ends there), then the refine
 *   chat on the new ticket, still in Ideas so auto-refine can't race it (ADR-0233), then where it
 *   goes next, defaulted from the project's automation settings (`create_ticket`, `refine_chat`,
 *   `refine_chat_apply`, `promote`, `build`).
 * - Milestone: confirm and approve (`create_milestone`, `set_milestone_status`), then its
 *   interview with Claude, which proposes its epics and tickets (`milestone_interview*`).
 * - Epic: confirm and pick its milestone (`create_ticket` type epic, `set_epic_milestone`), then
 *   its breakdown (`start_epic_breakdown`, `approve_epic_breakdown`).
 * `m` and `e` open straight on a milestone or an epic, skipping the description.
 */
export function NewDialog({
  open,
  onOpenChange,
  scope,
  initialKind = "any",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: Scope;
  initialKind?: NewStart;
}) {
  const startKind: NewKind = initialKind === "any" ? "ticket" : initialKind;
  const startStep: Step = initialKind === "any" ? "describe" : "confirm";
  const [kind, setKind] = useState<NewKind>(startKind);
  const [step, setStep] = useState<Step>(startStep);
  const [sorted, setSorted] = useState<Sorted | null>(null);
  const [created, setCreated] = useState<Ticket | null>(null);
  const [milestone, setMilestone] = useState<Milestone | null>(null);
  const toastCreated = useToastCreated();
  const toastMilestone = useToastMilestone();
  // Each open starts fresh, on the description or the kind it was opened for.
  useEffect(() => {
    if (open) {
      setKind(startKind);
      setStep(startStep);
      setSorted(null);
      setCreated(null);
      setMilestone(null);
    }
  }, [open, startKind, startStep]);

  const finish = () => onOpenChange(false);
  // Closed after the ticket, epic or milestone exists: say where it is.
  const changeOpen = (next: boolean) => {
    if (!next && created) toastCreated(created);
    if (!next && milestone) toastMilestone(milestone);
    onOpenChange(next);
  };
  const steps = STEPS[kind];
  const heading =
    step === "describe"
      ? "New"
      : created
        ? `${TITLES[kind]} · ${created.key}`
        : milestone
          ? `${TITLES[kind]} · ${milestone.name}`
          : TITLES[kind];
  const wide = step === "plan";
  const draft = sorted?.draft;
  const project = sorted?.projectId;

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        className={cn("max-h-[90vh] overflow-y-auto", wide ? "sm:max-w-3xl" : "sm:max-w-2xl")}
      >
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
          <DialogDescription asChild>
            <ol aria-label="Steps" className="flex gap-3 text-xs">
              {(step === "describe" ? steps.slice(0, 1) : steps).map((s, i) => (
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
          <DescribeWork
            scope={scope}
            cancel={finish}
            onSorted={(next) => {
              setSorted(next);
              setKind(next.draft.kind);
              setStep("confirm");
            }}
          />
        )}
        {open && step === "confirm" && (
          <KindChoice kind={kind} draft={draft ?? null} onChange={setKind} />
        )}
        {open && step === "confirm" && kind === "ticket" && (
          <DescribeStep
            key={kind}
            scope={scope}
            project={project}
            initial={draft && { title: draft.title, body: draft.body || draft.outcome }}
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
        {open && step === "confirm" && kind === "milestone" && (
          <DescribeMilestone
            key={kind}
            scope={scope}
            project={project}
            initial={draft && { title: draft.title, outcome: draft.outcome }}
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
        {open && step === "confirm" && kind === "epic" && (
          <DescribeEpic
            key={kind}
            scope={scope}
            project={project}
            initial={draft && { title: draft.title, outcome: draft.outcome }}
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

/**
 * Step 1 (AI-916): the project and one box. Continue sorts it with one chat turn; if the call
 * itself fails, it goes on as a ticket and says why, so New never blocks on Claude.
 */
function DescribeWork(props: {
  scope: Scope;
  cancel: () => void;
  onSorted: (sorted: Sorted) => void;
}) {
  const { projectId, field, error } = useProjectChoice(props.scope);
  const sort = useSortNewWork();
  const [text, setText] = useState("");
  const canSubmit = projectId !== "" && text.trim() !== "" && !sort.isPending;

  return (
    <form
      aria-label="Describe the work"
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        const typed = text.trim();
        sort.mutate(
          { projectId, text: typed },
          {
            onSuccess: (draft) => props.onSorted({ projectId, draft }),
            // A refusal (bad text, no access, no project) stays here with its error; any other
            // failure (network, timeout, rate limit, server) goes on as a ticket, so New never
            // blocks on Claude.
            onError: (err) => {
              if (refused(err)) return;
              props.onSorted({
                projectId,
                draft: fallbackSort(typed, `couldn't sort it (${errorText(err)}).`),
              });
            },
          },
        );
      }}
    >
      {field}
      <Field label="What do you want done?">
        <MarkdownTextarea
          required
          autoFocus
          rows={5}
          placeholder="A bug, a feature, or a bigger goal, in your own words"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      <p className="text-xs text-muted-foreground">
        Claude decides whether it&apos;s a ticket, an epic or a milestone, then takes you through
        only what that needs.
      </p>
      {error}
      {refused(sort.error) && <QueryError error={sort.error} />}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={props.cancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          {sort.isPending ? "Sorting…" : "Continue"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** The sort route's own refusals: retrying can't help, so step 1 shows them. */
const refused = (err: unknown): err is ApiError =>
  err instanceof ApiError && [400, 403, 404].includes(err.status);

const errorText = (err: unknown) => (err instanceof Error ? err.message : "request failed");

/**
 * Step 2's head (AI-916): what Claude decided and why, and the switch that overrides it in one
 * click. Opened on a kind (`m`, `e`): the switch alone.
 */
function KindChoice(props: {
  kind: NewKind;
  draft: NewWorkSort | null;
  onChange: (kind: NewKind) => void;
}) {
  const { draft, kind } = props;
  return (
    <div className="grid gap-2">
      {draft && (
        <p aria-label="Why this kind" className="text-sm">
          {draft.by === "claude" ? (
            <>
              <span className="font-medium">Claude sorted this as {article(draft.kind)}</span>
              <span className="text-muted-foreground">: {draft.reason}</span>
            </>
          ) : (
            <span className="text-muted-foreground">{draft.reason}</span>
          )}
        </p>
      )}
      <Segmented label="Kind" value={kind} options={KINDS} onChange={props.onChange} />
      <p className="text-xs text-muted-foreground">{KIND_HINTS[kind]}</p>
    </div>
  );
}

const article = (kind: NewKind) => (kind === "epic" ? "an epic" : `a ${kind}`);

/** Ticket step 2: project (unless step 1 picked it), title, description, epic; creates it in Ideas. */
function DescribeStep(props: {
  scope: Scope;
  project?: string;
  initial?: { title: string; body: string };
  cancel: () => void;
  onSaved: (ticket: Ticket) => void;
  onNext: (ticket: Ticket) => void;
}) {
  const { projectId, field, error } = useProjectChoice(props.scope, props.project);
  const create = useCreateTicket();
  const [title, setTitle] = useState(props.initial?.title ?? "");
  const [body, setBody] = useState(props.initial?.body ?? "");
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
        Next, Claude refines it with you in seconds; or save it to Ideas now.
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
