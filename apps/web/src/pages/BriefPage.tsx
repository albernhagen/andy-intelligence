import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import {
  BRIEF_PAGES,
  draftFromFound,
  fieldProblem,
  missingOn,
  sectionWordsOf,
  toAnswers,
  type BriefDraft,
} from "@/lib/brief-draft";
import { useBriefCurrent, useEditBrief } from "@/lib/brief-page-queries";
import { useProjects } from "@/lib/queries";
import { showsError } from "@/lib/live";
import { Markdown } from "@/components/Markdown";
import { PageHeader } from "@/components/PageHeader";
import { Loading, QueryError } from "@/components/Status";
import { wordsHelp } from "@/components/setup/BriefStep";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { toast } from "@/components/ui/toast";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";

/**
 * The project brief after onboarding (AI-484, ADR-0053) under `/p/<project>/brief`: shows
 * `docs/product/brief.md` from the repo's default branch, the context refine, plan, build and the
 * chats read, and edits it with the setup brief step's questions, word caps and list limits.
 * Saving opens a PR on the project's repo changing only the brief; while a brief PR is open the
 * page links it and holds further edits. Owner only, as the route is; MCP `read_brief` and
 * `edit_brief` are the same.
 */
export function BriefPage() {
  const { projectId = "" } = useParams({ strict: false });
  const projects = useProjects();
  const brief = useBriefCurrent(projectId);
  const [draft, setDraft] = useState<BriefDraft | null>(null);
  const project = projects.data?.find((p) => p.id === projectId);

  const header = (
    <PageHeader
      title="Brief"
      actions={
        <Link
          to="/p/$projectId/board/plan"
          params={{ projectId }}
          className="inline-flex items-center text-sm text-muted-foreground underline-offset-2 hover:underline max-sm:min-h-11"
        >
          Roadmap
        </Link>
      }
    />
  );

  if (brief.isPending || projects.isPending) return <Loading />;
  if (brief.data === undefined || showsError(brief))
    return (
      <section>
        {header}
        <QueryError error={brief.error} what="the brief" onRetry={() => void brief.refetch()} />
      </section>
    );
  const b = brief.data;
  if (!b.readable)
    return (
      <section>
        {header}
        <EmptyState title="Can't read the brief." description={`${b.problem}.`} />
      </section>
    );
  if (b.markdown === null)
    return (
      <section>
        {header}
        <EmptyState
          title="No brief on the default branch yet."
          description={
            b.pullRequest
              ? `Brief PR #${b.pullRequest.number} is open: merge it on GitHub and the brief shows here.`
              : "Write it in the project's setup path; it shows here once its PR merges."
          }
          action={
            b.pullRequest ? (
              <PrLink url={b.pullRequest.url} number={b.pullRequest.number} />
            ) : (
              <Button asChild className="h-11 sm:h-9">
                <Link to="/p/$projectId/setup" params={{ projectId }}>
                  Open setup
                </Link>
              </Button>
            )
          }
        />
      </section>
    );

  return (
    <section className="space-y-4">
      {header}
      {b.pullRequest && (
        <div className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <p>
            Brief PR #{b.pullRequest.number} is open. Merge or close it on GitHub to edit again;
            agents read the brief on {b.defaultBranch} until it merges.
          </p>
          <PrLink url={b.pullRequest.url} number={b.pullRequest.number} />
        </div>
      )}
      {draft ? (
        <BriefEditForm
          projectId={projectId}
          projectName={b.answers?.projectName ?? project?.name ?? ""}
          exact={b.exact}
          draft={draft}
          onDraft={setDraft}
          onClose={() => setDraft(null)}
        />
      ) : (
        <>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-muted-foreground">
              docs/product/brief.md on {b.defaultBranch} of {b.repo}. Refine reads all of it; plan
              and build read Architectural expectations.
            </p>
            <Button
              className="h-11 sm:h-9"
              disabled={b.pullRequest !== null}
              onClick={() => setDraft(draftFromFound(b.answers))}
            >
              Edit the brief
            </Button>
          </div>
          <article className="rounded-md border border-border p-4">
            <Markdown>{b.markdown}</Markdown>
          </article>
        </>
      )}
    </section>
  );
}

function PrLink({ url, number }: { url: string; number: number }) {
  return (
    <Button asChild variant="outline" className="h-11 shrink-0 sm:h-9">
      <a href={url} target="_blank" rel="noreferrer">
        Open PR #{number}
      </a>
    </Button>
  );
}

/** Every question of the setup brief step on one page, with its live caps (AI-419). */
function BriefEditForm({
  projectId,
  projectName,
  exact,
  draft,
  onDraft,
  onClose,
}: {
  projectId: string;
  projectName: string;
  exact: boolean;
  draft: BriefDraft;
  onDraft: (d: BriefDraft) => void;
  onClose: () => void;
}) {
  const edit = useEditBrief(projectId);
  const sectionWords = sectionWordsOf(draft);
  const blocked = BRIEF_PAGES.some(
    (p) =>
      missingOn(p, draft).length > 0 || p.questions.some((q) => fieldProblem(q, draft) !== null),
  );
  const answers = toAnswers(projectName, draft);
  const save = () => {
    if (blocked || !answers) return;
    edit.mutate(answers, {
      onSuccess: (result) => {
        if (result.status === "opened") {
          toast({
            title: `Opened brief PR #${result.pullRequest.number}`,
            description: "Merge it on GitHub; agents read the new brief from then on.",
          });
        } else {
          toast({ title: "The brief on the default branch already says this" });
        }
        onClose();
      },
    });
  };
  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      {!exact && (
        <p className="rounded-md border border-border p-3 text-sm">
          This brief was changed by hand, outside the form&apos;s template. Saving rewrites it in
          the template, so check every answer below first.
        </p>
      )}
      {BRIEF_PAGES.map((page) => (
        <fieldset key={page.title} className="space-y-3">
          <legend className="mb-2 font-medium">{page.title}</legend>
          {page.questions.map((q) => (
            <Field
              key={q.field}
              label={q.label}
              help={wordsHelp(q.optional ?? false, sectionWords[q.field])}
              error={
                fieldProblem(q, draft) ??
                (!q.optional && draft[q.field].trim() === "" ? "Required." : undefined)
              }
            >
              <MarkdownTextarea
                autoGrow
                value={draft[q.field]}
                placeholder={q.placeholder}
                rows={q.list || q.field === "idea" ? 3 : 2}
                className="text-base sm:text-sm"
                onChange={(e) => onDraft({ ...draft, [q.field]: e.target.value })}
              />
            </Field>
          ))}
        </fieldset>
      ))}
      {edit.error && <QueryError error={edit.error} />}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className="h-11 sm:h-9" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="submit"
          className="h-11 sm:h-9"
          disabled={blocked || !answers || edit.isPending}
        >
          {edit.isPending ? "Opening the PR…" : "Propose the change"}
        </Button>
      </div>
    </form>
  );
}
