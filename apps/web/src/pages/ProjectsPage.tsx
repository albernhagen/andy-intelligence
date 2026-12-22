import { useState } from "react";
import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { newRepoUrl, suggestProject } from "@andy/domain";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Loading, QueryError } from "@/components/Status";
import { loadScope } from "@/lib/scope";
import { useProjects } from "@/lib/queries";
import { useCreateProject } from "@/lib/project-settings-queries";
import { useRepoChoices } from "@/lib/github-queries";
import { showsError } from "@/lib/live";

/**
 * `/projects` (AI-46): settings moved to `/p/<project>/settings`, so this opens the current
 * project's (the one last used, else the first). With no projects yet it offers to create one.
 */
export function ProjectsPage() {
  const projects = useProjects();
  if (projects.isPending) return <Loading />;
  if (projects.data === undefined || showsError(projects))
    return (
      <QueryError
        error={projects.error}
        what="the projects"
        onRetry={() => void projects.refetch()}
      />
    );
  const remembered = loadScope();
  const current =
    projects.data.find((p) => remembered.kind === "project" && p.id === remembered.projectId) ??
    projects.data[0];
  if (current) {
    return <Navigate to="/p/$projectId/settings" params={{ projectId: current.id }} replace />;
  }
  return (
    <section className="space-y-6">
      <h2 className="text-lg font-medium">Projects</h2>
      <p className="text-muted-foreground">No projects yet.</p>
      <NewProjectForm />
    </section>
  );
}

/** `/projects/new`: the picker's "Add project". */
export function NewProjectPage() {
  return (
    <section className="space-y-6">
      <h2 className="text-lg font-medium">Add project</h2>
      <NewProjectForm />
    </section>
  );
}

/** Radix Select can't hold an empty value; this one opens the owner/name field. */
const OTHER = "__other__";
const REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

type Choice = NonNullable<ReturnType<typeof useRepoChoices>["data"]>["repos"][number];

/** The repo's limits Add project can check from the App's list (runbook managed-project.md). */
function limitsOf(r: Choice) {
  return [
    { label: "Public", ok: !r.private, fails: "the repo is private" },
    {
      label: "Default branch main",
      ok: r.defaultBranch === "main",
      fails: `the default branch is ${r.defaultBranch}`,
    },
  ];
}

const choiceNote = (r: Choice) =>
  r.project
    ? `Already in project ${r.project}`
    : limitsOf(r)
        .map((l) => (l.ok ? l.label : `✗ ${l.fails}`))
        .join(" · ");

/**
 * Creates a project and opens its setup path (AI-373), not an empty board. AI-562: the form
 * leads, with no terminal command above it. The repo comes from a picker of the repos the GitHub
 * App can see (Refresh re-reads them); picking one fills the name and key, which stay editable.
 * A repo that isn't listed: links to GitHub's new-repo page and the App's install page.
 */
function NewProjectForm() {
  const create = useCreateProject();
  const choices = useRepoChoices();
  const projects = useProjects();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [keyEdited, setKeyEdited] = useState(false);
  const [picked, setPicked] = useState("");
  const [typed, setTyped] = useState("");

  const data = choices.data;
  const repos = data?.repos ?? [];
  // A failed or empty read still lets Andy type the repo.
  const other = picked === OTHER || choices.isError || (data !== undefined && repos.length === 0);
  const repo = (other ? typed : picked).trim();
  const choice = repos.find((r) => r.fullName.toLowerCase() === repo.toLowerCase());
  const typedValid = REPO_PATTERN.test(repo);
  const [owner, repoName] = typedValid ? repo.split("/") : [];

  const fill = (fullName: string) => {
    const found = repos.find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
    const suggested =
      found?.suggested ??
      (REPO_PATTERN.test(fullName)
        ? suggestProject(
            fullName,
            (projects.data ?? []).map((p) => p.key),
          )
        : null);
    if (!suggested) return;
    if (!nameEdited) setName(suggested.name);
    if (!keyEdited) setKey(suggested.key);
  };

  const createUrl =
    owner && repoName && !choice ? newRepoUrl(owner, repoName) : (data?.newRepoUrl ?? null);
  const installUrl = data?.installUrl ?? null;

  return (
    <form
      className="max-w-xl space-y-4 rounded-md border border-border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate(
          { name: name.trim(), key: key.trim(), repos: repo ? [repo] : [] },
          {
            onSuccess: (p) =>
              void navigate({ to: "/p/$projectId/setup", params: { projectId: p.id } }),
          },
        );
      }}
    >
      <h3 className="font-medium">New project</h3>

      <div className="space-y-2 text-sm">
        <span id="repo-label" className="font-medium">
          GitHub repo
        </span>
        {data && !data.connected ? (
          <p className="text-muted-foreground">
            GitHub isn't connected, so there are no repos to pick.{" "}
            <Link to="/settings/github" className="underline">
              Connect GitHub
            </Link>{" "}
            first, or create the project without a repo.
          </p>
        ) : (
          <div className="flex items-center gap-2">
            <Select
              value={picked}
              onValueChange={(v) => {
                setPicked(v);
                if (v !== OTHER) fill(v);
              }}
              disabled={choices.isPending || repos.length === 0}
            >
              <SelectTrigger aria-labelledby="repo-label">
                <SelectValue
                  placeholder={
                    choices.isPending
                      ? "Reading the GitHub App's repos…"
                      : repos.length === 0
                        ? "The GitHub App sees no repos yet"
                        : "Pick a repo the GitHub App can see"
                  }
                />
              </SelectTrigger>
              <SelectContent>
                {repos.map((r) => (
                  <SelectItem
                    key={r.fullName}
                    value={r.fullName}
                    disabled={r.project !== null}
                    description={choiceNote(r)}
                  >
                    {r.fullName}
                  </SelectItem>
                ))}
                <SelectItem value={OTHER} description="Type owner/name">
                  A repo not listed
                </SelectItem>
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void choices.refetch()}
              disabled={choices.isFetching}
              aria-label="Refresh repos"
            >
              <RefreshCw
                aria-hidden
                className={choices.isFetching ? "size-4 animate-spin" : "size-4"}
              />
              Refresh
            </Button>
          </div>
        )}
        {choices.error && <QueryError error={choices.error} what="the GitHub App's repos" />}
        {other && (
          <Field label="Repo (owner/name)">
            <Input
              pattern="[A-Za-z0-9\-]+/[A-Za-z0-9._\-]+"
              value={typed}
              placeholder="owner/name"
              onChange={(e) => {
                setTyped(e.target.value);
                fill(e.target.value.trim());
              }}
            />
          </Field>
        )}
        <RepoStatus repo={repo} choice={choice} installUrl={installUrl} />
        <p className="text-muted-foreground">
          Not listed?{" "}
          {createUrl && (
            <>
              <a href={createUrl} target="_blank" rel="noreferrer noopener" className="underline">
                Create it on GitHub
              </a>{" "}
              (public; add a README so the App can open the platform files PR),{" "}
            </>
          )}
          {installUrl ? (
            <a href={installUrl} target="_blank" rel="noreferrer noopener" className="underline">
              install the GitHub App on it
            </a>
          ) : (
            "install the GitHub App on it"
          )}
          , then Refresh.
        </p>
      </div>

      <Field label="Name">
        <Input
          required
          value={name}
          onChange={(e) => {
            setNameEdited(true);
            setName(e.target.value);
          }}
        />
      </Field>
      <Field label="Key (ticket prefix, e.g. AI)">
        <Input
          required
          pattern="[A-Z][A-Z0-9]{0,9}"
          value={key}
          onChange={(e) => {
            setKeyEdited(true);
            setKey(e.target.value.toUpperCase());
          }}
        />
      </Field>
      {create.error && <QueryError error={create.error} />}
      <Button type="submit" disabled={create.isPending}>
        Create project
      </Button>
    </form>
  );
}

/** Beside the repo field: the picked repo's limits, or that the App can't see a typed one. */
function RepoStatus({
  repo,
  choice,
  installUrl,
}: {
  repo: string;
  choice: Choice | undefined;
  installUrl: string | null;
}) {
  if (!repo) return null;
  return (
    <p className="flex flex-wrap items-center gap-1.5" aria-live="polite">
      {choice ? (
        <>
          <Badge variant="success">App installed</Badge>
          {limitsOf(choice).map((l) => (
            <Badge key={l.label} variant={l.ok ? "success" : "danger"}>
              {l.ok ? `✓ ${l.label}` : `✗ ${l.label}: ${l.fails}`}
            </Badge>
          ))}
          {choice.project && <Badge variant="danger">Already in project {choice.project}</Badge>}
        </>
      ) : (
        <>
          <Badge variant="danger">The GitHub App can't see {repo}</Badge>
          {installUrl && (
            <a href={installUrl} target="_blank" rel="noreferrer noopener" className="underline">
              Install the GitHub App on it
            </a>
          )}
        </>
      )}
    </p>
  );
}
