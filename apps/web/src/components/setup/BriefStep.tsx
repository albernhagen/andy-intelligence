import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Loading, QueryError } from "@/components/Status";
import { toast } from "@/components/ui/toast";
import {
  BRIEF_PAGES,
  draftFrom,
  fromAgentDraft,
  loadDraft,
  loadDraftRun,
  loadNotes,
  loadOpenedBrief,
  fieldProblem,
  missingOn,
  sectionWordsOf,
  saveDraft,
  saveDraftRun,
  saveNotes,
  saveOpenedBrief,
  toAnswers,
  type BriefDraft,
  type OpenedBrief,
  type SectionWords,
} from "@/lib/brief-draft";
import { useBriefChat, useBriefDraft, useSubmitBrief } from "@/lib/setup-queries";
import { BriefChatPage } from "./BriefChat";
import { NotesPage } from "./BriefNotes";
import { MainButton, StepCard } from "./StepCard";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";

/**
 * Step 2 (AI-373): the brief, asked a page at a time and submitted through the same route and
 * service as MCP `submit_brief`: a PR on the project's repo that Andy merges. Discovery's answers
 * pre-fill a new draft; the draft is kept in this browser as he types.
 */
export function BriefStep({
  projectId,
  projectName,
  prefill,
  onDone,
}: {
  projectId: string;
  projectName: string;
  prefill: Partial<Record<string, string>>;
  /** "Save and finish later": back to the board. */
  onDone: () => void;
}) {
  const [draft, setDraft] = useState<BriefDraft>(() => loadDraft(projectId) ?? draftFrom(prefill));
  /** -1: the notes page (AI-412); 0 to 3: the form's pages. */
  // A form already started opens on the form; a new one on the notes page.
  const [page, setPage] = useState(() =>
    Object.values(loadDraft(projectId) ?? {}).some((v) => v.trim() !== "") ? 0 : -1,
  );
  const [notes, setNotes] = useState(() => loadNotes(projectId));
  const [draftRun, setDraftRun] = useState<string | null>(() => loadDraftRun(projectId));
  const agentDraft = useBriefDraft(projectId, draftRun !== null);
  // AI-421: chat with Claude when it's on; the draft-brief agent otherwise, or when Andy picks it.
  const chat = useBriefChat(projectId);
  const [agentMode, setAgentMode] = useState(false);
  const [opened, setOpened] = useState<OpenedBrief | null>(() => loadOpenedBrief(projectId));
  const [editing, setEditing] = useState(false);
  const submit = useSubmitBrief(projectId);
  useEffect(() => saveDraft(projectId, draft), [projectId, draft]);
  useEffect(() => saveNotes(projectId, notes), [projectId, notes]);
  useEffect(() => saveDraftRun(projectId, draftRun), [projectId, draftRun]);

  if (opened && !editing)
    return (
      <StepCard
        step="brief"
        meta="waiting for your merge"
        title="Merge the brief to go on"
        hint="The plan step reads the brief from the default branch, so it starts once this PR merges."
        actions={
          <>
            <Button
              variant="outline"
              className="h-11 sm:h-9"
              onClick={() => {
                setEditing(true);
                setPage(0);
              }}
            >
              Edit the brief
            </Button>
            <Button asChild className="h-11 sm:h-9">
              <a href={opened.url} target="_blank" rel="noreferrer">
                Open PR #{opened.number}
              </a>
            </Button>
          </>
        }
      >
        <p className="text-sm">
          Brief PR #{opened.number} is open on the project&apos;s repo. Merge it on GitHub; this
          step ticks itself off when the brief is on the default branch.
        </p>
      </StepCard>
    );

  const useDraft = (answers: Parameters<typeof fromAgentDraft>[1]) => {
    setDraft((d) => fromAgentDraft(d, answers));
    setPage(0);
  };
  const chatOn = chat.data?.status.on === true;
  // Which notes page shows waits for the chat's state, so it doesn't swap under Andy's typing.
  if (page === -1 && chat.isPending) return <Loading />;
  if (page === -1 && chatOn && !agentMode && draftRun === null)
    return (
      <BriefChatPage
        projectId={projectId}
        notes={notes}
        onNotes={setNotes}
        messages={chat.data?.chat?.messages ?? []}
        draft={chat.data?.draft ?? null}
        onUse={useDraft}
        onSkip={() => setPage(0)}
        onDone={onDone}
        onAgent={() => setAgentMode(true)}
        onRedraftRun={setDraftRun}
      />
    );

  if (page === -1)
    return (
      <NotesPage
        chatOff={chat.data && !chat.data.status.on ? chat.data.status.reason : null}
        onChat={chatOn && agentMode ? () => setAgentMode(false) : undefined}
        projectId={projectId}
        notes={notes}
        onNotes={setNotes}
        draftRun={draftRun}
        onDraftRun={setDraftRun}
        agentDraft={agentDraft.data?.draft ?? null}
        agentDraftError={agentDraft.error}
        onUse={useDraft}
        onSkip={() => setPage(0)}
        onDone={onDone}
      />
    );

  const current = BRIEF_PAGES[page]!;
  const last = page === BRIEF_PAGES.length - 1;
  const missing = missingOn(current, draft);
  // AI-419: word caps checked live, per section, so nothing surprises Andy at submit.
  const sectionWords = sectionWordsOf(draft);
  const problems = current.questions.filter((q) => fieldProblem(q, draft) !== null);
  const blocked = missing.length > 0 || problems.length > 0;
  const answers = last ? toAnswers(projectName, draft) : null;
  const next = () => {
    if (blocked) return;
    if (!last) return setPage(page + 1);
    if (!answers) return;
    submit.mutate(answers, {
      onSuccess: (result) => {
        if (result.status === "opened") {
          saveOpenedBrief(projectId, result.pullRequest);
          setOpened(result.pullRequest);
          setEditing(false);
          toast({
            title: `Opened brief PR #${result.pullRequest.number}`,
            description: "Merge it on GitHub, then plan milestones.",
          });
        } else {
          toast({ title: "The brief on the default branch already says this" });
        }
        // The draft stays until the brief is on the default branch (SetupPage clears it then),
        // so "Edit the brief" after a reload still has every answer.
      },
    });
  };

  return (
    <StepCard
      step="brief"
      meta={`page ${page + 2} of ${BRIEF_PAGES.length + 1} · about 3 minutes`}
      title={current.title}
      onSubmit={!blocked && !submit.isPending ? next : undefined}
      hint={
        agentDraft.data?.draft
          ? "Saved as you type. The PR also adds the draft's research summary as docs/product/research.md."
          : "Saved as you type. The plan step reads this brief once its PR merges."
      }
      actions={
        <>
          <Button variant="outline" className="h-11 sm:h-9" onClick={() => setPage(page - 1)}>
            Back
          </Button>
          <MainButton onClick={next} disabled={blocked || submit.isPending}>
            {last ? "Propose the brief" : "Next"}
          </MainButton>
        </>
      }
    >
      {current.questions.map((q) => {
        const props = {
          value: draft[q.field],
          placeholder: q.placeholder,
          onChange: (e: { target: { value: string } }) =>
            setDraft((d) => ({ ...d, [q.field]: e.target.value })),
          className: "text-base sm:text-sm",
        };
        return (
          <Field
            key={q.field}
            label={q.label}
            help={wordsHelp(q.optional ?? false, sectionWords[q.field])}
            error={fieldProblem(q, draft) ?? undefined}
          >
            {/* AI-419: every answer grows with its text, so a drafted one reads in full. */}
            <MarkdownTextarea autoGrow {...props} rows={q.list || q.field === "idea" ? 3 : 2} />
          </Field>
        );
      })}
      {submit.error && <QueryError error={submit.error} />}
    </StepCard>
  );
}

/** "Vision: 94 of 200 words", shared by a section's answers; "Optional · " first if it is. */
export function wordsHelp(optional: boolean, w: SectionWords): string {
  const count = `${w.title}: ${w.words} of ${w.maxWords} words`;
  return optional ? `Optional · ${count}` : count;
}
