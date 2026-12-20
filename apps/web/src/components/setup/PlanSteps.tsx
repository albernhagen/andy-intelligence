import { ChatOffNote } from "@/components/ChatOffNote";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { PLAN_CHAT_LIMITS, type PlanChat, type ProjectPlan, type Run } from "@andy/contracts";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Segmented } from "@/components/ui/segmented";
import { PlanQuestions } from "@/components/ProjectPlan";
import { Loading, QueryError } from "@/components/Status";
import { toast } from "@/components/ui/toast";
import {
  PlanParkError,
  plannedLabels,
  useApprovePlan,
  usePlanChat,
  useSendBackPlan,
  useSendPlanChat,
  useStartPlanTask,
} from "@/lib/setup-queries";
import { MainButton, StepCard } from "./StepCard";
import { useMilestones } from "@/lib/queries";
import { Markdown, InlineMarkdown } from "@/components/Markdown";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";

/**
 * Steps 3 and 4 (AI-373): plan the milestones, then approve them, each one approved or parked.
 * With chat on (AI-432, ADR-0179) Claude plans in seconds and Andy asks for changes in place; the
 * plan-project agent task is the fallback. All plan text is untrusted: plain text, never markdown.
 */

/** Step 3: Claude (chat on) or a plan-project agent task proposes milestones from the brief. */
export function PlanStep(props: {
  projectId: string;
  briefMerged: boolean;
  /** The plan Andy sent back, so the step says why a new one is needed. */
  rejected: ProjectPlan | null;
}) {
  const chat = usePlanChat(props.projectId);
  const [agentMode, setAgentMode] = useState(false);
  // Which step shows waits for the chat's state, so it doesn't swap under Andy's typing.
  if (chat.isPending) return <Loading />;
  if (chat.data?.status.on && !agentMode)
    return <PlanChatStep {...props} onAgent={() => setAgentMode(true)} />;
  return (
    <PlanAgentStep
      {...props}
      chatOff={chat.data && !chat.data.status.on ? chat.data.status.reason : null}
      onChat={chat.data?.status.on ? () => setAgentMode(false) : undefined}
    />
  );
}

/** A reply as it streams, or the wait before its first words. */
function Streaming({ text, waiting }: { text: string; waiting: string }) {
  return (
    <div className="break-words rounded-md bg-muted p-2 text-sm" role="status" aria-live="polite">
      {text ? <Markdown breaks>{text}</Markdown> : waiting}
    </div>
  );
}

/** Why a turn left no new plan, with the way on. */
function TurnProblem({ reason, children }: { reason: string; children?: React.ReactNode }) {
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm">
      <p>Claude couldn&apos;t answer: {reason}. Your message wasn&apos;t lost; send it again.</p>
      {children && <div>{children}</div>}
    </div>
  );
}

/** Step 3 with chat on: one streamed turn plans the milestones from the merged brief. */
function PlanChatStep({
  projectId,
  briefMerged,
  rejected,
  onAgent,
}: {
  projectId: string;
  briefMerged: boolean;
  rejected: ProjectPlan | null;
  /** Switches the step to the plan-project agent (the fallback). */
  onAgent: () => void;
}) {
  const chat = useSendPlanChat(projectId);
  const [note, setNote] = useState("");
  const canSend = briefMerged && !chat.sending;
  const go = () => {
    if (canSend) void chat.send(note.trim());
  };
  const failed = chat.result && chat.result.kind !== "done" ? chat.result.reason : null;
  // A turn that ended without a plan: its reply and why, so Andy can send again.
  const noPlan = chat.result?.kind === "done" && !chat.result.plan ? chat.result : null;
  return (
    <StepCard
      step="plan"
      meta="a few seconds, on the Claude API"
      title="Plan milestones with Claude"
      onSubmit={canSend ? go : undefined}
      hint={
        briefMerged
          ? "One paid Claude turn, within your spend caps. You ask for changes in the next step."
          : "Merge the Product page's pull request first: Claude plans from the brief on the default branch."
      }
      actions={
        <MainButton onClick={go} disabled={!canSend}>
          {chat.sending ? "Planning…" : "Plan with Claude"}
        </MainButton>
      }
    >
      {rejected ? (
        <p className="text-sm">
          You sent the last plan back: <InlineMarkdown>{rejected.reason ?? ""}</InlineMarkdown>.
          Claude plans again from the brief; say below what should change.
        </p>
      ) : (
        <p className="text-sm">
          Claude reads the brief and proposes milestones in order, each with who it serves, its
          expected return and the cheapest test. Nothing is created until you approve.
        </p>
      )}
      <Field label="Anything Claude should know first?" help="Optional. Cmd+Enter sends.">
        <MarkdownTextarea
          autoGrow
          value={note}
          rows={2}
          maxLength={PLAN_CHAT_LIMITS.message}
          placeholder="e.g. Keep it to four milestones; billing comes last"
          onChange={(e) => setNote(e.target.value)}
          disabled={chat.sending}
          className="text-base sm:text-sm"
        />
      </Field>
      {chat.streaming && (
        <Streaming text={chat.streaming.text} waiting="Claude is reading the brief…" />
      )}
      {noPlan && (
        <p className="whitespace-pre-wrap text-sm" role="status">
          {noPlan.reply} ({noPlan.planProblem ?? "no plan yet"}.)
        </p>
      )}
      {failed && (
        <TurnProblem reason={failed}>
          <Button variant="outline" className="h-11 sm:h-9" onClick={onAgent}>
            Use the plan agent instead
          </Button>
        </TurnProblem>
      )}
      {chat.error ? <QueryError error={chat.error} /> : null}
    </StepCard>
  );
}

/** Step 3 without chat: a plan-project agent task reads the merged brief and proposes milestones. */
function PlanAgentStep({
  projectId,
  briefMerged,
  rejected,
  chatOff,
  onChat,
}: {
  projectId: string;
  briefMerged: boolean;
  rejected: ProjectPlan | null;
  /** Why chat with Claude is off (AI-432); null when it's on or not known yet. */
  chatOff: string | null;
  /** Back to the chat, when Andy switched to the agent from it. */
  onChat?: () => void;
}) {
  const start = useStartPlanTask(projectId);
  const [run, setRun] = useState<Run | null>(null);
  const go = () => start.mutate(undefined, { onSuccess: setRun });
  if (run)
    return (
      <StepCard
        step="plan"
        meta="the plan agent is working"
        title="Planning milestones from your brief"
        hint="This step ticks itself off when the plan arrives; it waits in your inbox too."
        actions={
          <Button asChild variant="outline" className="h-11 sm:h-9">
            <Link to="/p/$projectId/runs/$runId" params={{ projectId, runId: run.id }}>
              Watch the agent task
            </Link>
          </Button>
        }
      >
        <p className="text-sm">
          Agent task · plan-project started. It reads the brief and proposes milestones, each with
          its case; you approve them in the next step.
        </p>
      </StepCard>
    );
  return (
    <StepCard
      step="plan"
      meta="a few minutes, on Claude quota"
      title="Plan milestones"
      onSubmit={briefMerged && !start.isPending ? go : undefined}
      hint={
        briefMerged
          ? "Uses Claude quota. One plan-project task at a time."
          : "Merge the Product page's pull request first: the plan agent reads the brief from the default branch."
      }
      actions={
        <MainButton onClick={go} disabled={!briefMerged || start.isPending}>
          Start the plan agent
        </MainButton>
      }
    >
      {rejected ? (
        <p className="text-sm">
          You sent the last plan back: <InlineMarkdown>{rejected.reason ?? ""}</InlineMarkdown>. A
          new plan-project task plans again from the brief.
        </p>
      ) : (
        <p className="text-sm">
          A plan-project agent task reads the brief and proposes milestones in order, each with who
          it serves, its expected return and the cheapest test. Nothing is created until you
          approve.
        </p>
      )}
      {chatOff && (
        <ChatOffNote
          projectId={projectId}
          reason={chatOff}
          gain="to plan in seconds; the agent takes a few minutes"
        />
      )}
      {onChat && (
        <div>
          <Button variant="ghost" className="h-11 sm:h-9" onClick={onChat}>
            Back to planning with Claude
          </Button>
        </div>
      )}
      {start.error && <QueryError error={start.error} />}
    </StepCard>
  );
}

type Choice = "approve" | "park";

/** "Approve 2, park 1": the main button says exactly what it will do. */
export function approveLabel(choices: readonly Choice[]): string {
  const parked = choices.filter((c) => c === "park").length;
  const approved = choices.length - parked;
  return parked === 0 ? `Approve ${approved}` : `Approve ${approved}, park ${parked}`;
}

/** Step 4: each milestone approved or parked, or the whole plan sent back with a note. */
export function ApproveStep({ projectId, plan }: { projectId: string; plan: ProjectPlan }) {
  const milestones = plan.proposal.milestones;
  // AI-748: adopted items show the existing milestone's name; new ones the number they will get.
  const existing = useMilestones(projectId).data;
  const labels = plannedLabels(plan, existing);
  const creating = labels.filter((l) => !l.adopted).length;
  // Choices belong to one proposal: a plan Claude changed starts again from "approve" each.
  const [picked, setPicked] = useState<{ at: string; choices: Choice[] }>({ at: "", choices: [] });
  const choices: Choice[] =
    picked.at === plan.proposedAt ? picked.choices : milestones.map(() => "approve");
  const setChoices = (next: Choice[]) => setPicked({ at: plan.proposedAt, choices: next });
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const approve = useApprovePlan(projectId);
  const sendBack = useSendBackPlan(projectId);
  const resuming = plan.status === "approving";
  // AI-432: with chat on, Andy asks Claude for changes here instead of sending the plan back.
  const view = usePlanChat(projectId);
  const chat = useSendPlanChat(projectId);
  const chatOn = view.data?.status.on === true && !resuming;
  const [change, setChange] = useState("");
  const canAsk = chatOn && change.trim() !== "" && !chat.sending;
  const ask = async () => {
    if (!canAsk) return;
    const result = await chat.send(change.trim());
    if (result?.kind === "done") setChange("");
  };
  const lastReply = view.data?.chat?.messages.findLast((m) => m.role === "assistant")?.text;
  const failed = chat.result && chat.result.kind !== "done" ? chat.result.reason : null;
  const problem = chat.result?.kind === "done" ? chat.result.planProblem : null;
  const busy = approve.isPending || sendBack.isPending || chat.sending;
  const go = () => {
    const parked = choices.flatMap((c, i) => (c === "park" ? [i] : []));
    approve.mutate(
      { parked },
      {
        onSuccess: (r) =>
          toast({
            title: `Approved ${milestones.length - r.parked.length} milestones`,
            description:
              r.parked.length > 0
                ? `Parked on the roadmap: ${r.parked.join(", ")}.`
                : "Each is on the roadmap with its epic.",
          }),
      },
    );
  };

  return (
    <StepCard
      step="approve"
      meta={proposedMeta(plan, view.data?.chat ?? null, milestones.length)}
      title="Approve the plan"
      // Cmd+Enter sends a typed change before it approves, so a half-asked change isn't lost.
      onSubmit={busy ? undefined : canAsk ? () => void ask() : go}
      actions={
        <>
          {!resuming && !noting && (!chatOn || failed) && (
            <Button variant="outline" className="h-11 sm:h-9" onClick={() => setNoting(true)}>
              Send back with a note
            </Button>
          )}
          <MainButton onClick={go} disabled={busy || noting}>
            {resuming
              ? `Finish approval: ${plan.epicIds.length} of ${creating} done`
              : approveLabel(choices)}
          </MainButton>
        </>
      }
      hint={
        plan.proposal.summary ? <InlineMarkdown>{plan.proposal.summary}</InlineMarkdown> : undefined
      }
    >
      <ol
        aria-label="Milestones"
        className="divide-y divide-border rounded-md border border-border"
      >
        {milestones.map((m, i) => {
          const named = labels[i] ?? { label: m.title, adopted: false, parked: false };
          return (
            <li key={i} className="flex flex-wrap items-start justify-between gap-2 p-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-medium">{named.label}</p>
                {named.adopted && (
                  <p className="text-xs text-muted-foreground">
                    {named.parked
                      ? "Adopts this parked milestone: approval approves it and creates no new epic."
                      : "Adopts this existing milestone: approval creates no new epic for it."}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  <InlineMarkdown>{m.goal}</InlineMarkdown> {m.slices.length} tickets.
                </p>
                {m.case && (
                  // ADR-0149: approving the plan approves its milestones, so each case shows here.
                  <p className="text-xs text-muted-foreground">
                    Serves: {m.case.serves}. Expected return: {m.case.expectedReturn} Cheapest test:{" "}
                    {m.case.cheapestTest}
                  </p>
                )}
              </div>
              {!resuming && (
                <Segmented
                  label={named.label}
                  value={choices[i]!}
                  options={[
                    { value: "approve", label: "Approve" },
                    { value: "park", label: "Park" },
                  ]}
                  onChange={(c) => setChoices(choices.map((x, j) => (j === i ? c : x)))}
                  className="rounded-md border border-border p-0.5"
                />
              )}
            </li>
          );
        })}
      </ol>
      {!resuming && <PlanQuestions projectId={projectId} plan={plan} />}
      {chatOn && (
        <div className="space-y-2">
          {chat.streaming ? (
            <Streaming text={chat.streaming.text} waiting="Claude is thinking…" />
          ) : (
            lastReply && (
              <p className="whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-sm">
                <span className="sr-only">Claude: </span>
                {lastReply}
              </p>
            )
          )}
          {failed && <TurnProblem reason={failed} />}
          {problem && (
            <p className="text-sm text-muted-foreground" role="status">
              {problem}.
            </p>
          )}
          {chat.error ? <QueryError error={chat.error} /> : null}
          <Field
            label="Ask Claude for changes"
            help="Optional. Claude updates the plan above in seconds. Cmd+Enter sends."
          >
            <MarkdownTextarea
              autoGrow
              value={change}
              rows={2}
              maxLength={PLAN_CHAT_LIMITS.message}
              placeholder="e.g. Merge the last two; move sharing before weekly totals"
              onChange={(e) => setChange(e.target.value)}
              disabled={chat.sending}
              className="text-base sm:text-sm"
            />
          </Field>
          <div className="flex justify-end">
            <Button
              variant="outline"
              className="h-11 sm:h-9"
              disabled={!canAsk}
              onClick={() => void ask()}
            >
              {chat.sending ? "Sending…" : "Send to Claude"}
            </Button>
          </div>
        </div>
      )}
      {noting && (
        <div className="space-y-2">
          <Field label="What should the next plan change?">
            <MarkdownTextarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="text-base sm:text-sm"
              rows={3}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" className="h-11 sm:h-9" onClick={() => setNoting(false)}>
              Cancel
            </Button>
            <Button
              variant="outline"
              className="h-11 sm:h-9"
              disabled={busy || note.trim() === ""}
              onClick={() =>
                sendBack.mutate(note.trim(), {
                  onSuccess: () => toast({ title: "Sent the plan back with your note" }),
                })
              }
            >
              Send back
            </Button>
          </div>
        </div>
      )}
      {/* A park error is the toast's (useApprovePlan); shown here too, it was said twice. */}
      {approve.error && !(approve.error instanceof PlanParkError) && (
        <QueryError error={approve.error} />
      )}
      {sendBack.error && <QueryError error={sendBack.error} />}
    </StepCard>
  );
}

/**
 * Who proposed the plan, for the Approve step. An agent run proposes as `agent:<run>`; a chat turn
 * proposes as the owner who sent it. An owner can also submit a plan with no chat (MCP), and a
 * failed billed turn stores a conversation with no messages: neither is Claude's plan.
 */
function proposedMeta(plan: ProjectPlan, chat: PlanChat | null, count: number): string {
  if (plan.proposedBy.startsWith("agent:"))
    return `the plan agent proposed ${count} milestones from your brief`;
  if (chat && chat.messages.length > 0)
    return `Claude proposed ${count} milestones from your brief`;
  return `${count} milestones proposed from your brief`;
}
