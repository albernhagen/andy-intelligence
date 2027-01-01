import { useId, useState, type ReactNode } from "react";
import { DeploymentUrl, DeployWorkflowFile, type Project } from "@andy/contracts";
import { PickerRow } from "@/components/SettingRow";
import { ActionButton } from "@/components/ui/action-button";
import { Input } from "@/components/ui/input";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { DEPLOY_KIND_OPTIONS, SETTING_LABELS } from "@/lib/settings-labels";
import { useOnboarding } from "@/lib/setup-queries";

/**
 * How the project ships (ADR-0114, AI-387: M6.21): Verifying, verify runs and releases read it.
 * Own workflow (AI-1517, ADR-0763) needs a file, so picking it only opens its fields; their button
 * saves the kind with them. The other kinds save at once, as every picker here does.
 */
export function DeployKindControl({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const [picked, setPicked] = useState(false);
  const saved = project.deployKind;
  // A save, a revert or an MCP change of the kind drops the pick: the picker shows what is stored.
  const [seen, setSeen] = useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setPicked(false);
  }
  const own = picked || saved === "own-workflow";
  return (
    <PickerRow
      label={SETTING_LABELS.deployKind}
      description="How this project ships. Cloud Run turns on the Post-deploy check step and promote or rollback."
      value={own ? "own-workflow" : saved}
      options={DEPLOY_KIND_OPTIONS}
      disabled={update.isPending}
      onValueChange={(deployKind) => {
        setPicked(deployKind === "own-workflow");
        if (deployKind !== "own-workflow" && deployKind !== saved) update.mutate({ deployKind });
        // Nothing to save: a refusal from the fields just closed or opened no longer applies.
        else update.reset();
      }}
      state={update}
    >
      {own && (
        // Keyed by the saved values: a save, a revert or an MCP change shows what is stored.
        <OwnWorkflowFields
          key={`${project.deployWorkflow} ${project.deployUrl}`}
          project={project}
          update={update}
        />
      )}
    </PickerRow>
  );
}

/**
 * What saving the fields writes: only what changed, so a new live URL alone needs no look at the
 * file on GitHub. Empty while a field is wrong; an empty file is missing, not wrong.
 */
function ownWorkflowChanges(project: Project, file: string, url: string) {
  const name = DeployWorkflowFile.safeParse(file.trim());
  const live = DeploymentUrl.nullable().safeParse(url.trim() || null);
  const fileProblem = name.success || file === "" ? null : "A file name, e.g. deploy-prod.yml";
  const urlProblem = live.success ? null : "An https address, e.g. https://app.example.com";
  const changes: Parameters<ReturnType<typeof useUpdateProject>["mutate"]>[0] = {};
  if (name.success && live.success) {
    if (project.deployKind !== "own-workflow") changes.deployKind = "own-workflow";
    if (name.data !== project.deployWorkflow) changes.deployWorkflow = name.data;
    if (live.data !== project.deployUrl) changes.deployUrl = live.data;
  }
  return { changes, fileProblem, urlProblem };
}

function OwnWorkflowFields({
  project,
  update,
}: {
  project: Project;
  update: ReturnType<typeof useUpdateProject>;
}) {
  const [typedFile, setTypedFile] = useState<string | null>(null);
  const [typedUrl, setTypedUrl] = useState<string | null>(null);
  // With no file saved, start from the workflow the setup page found deploying on push.
  const setup = useOnboarding(project.id, project.deployWorkflow === null);
  const file = typedFile ?? project.deployWorkflow ?? setup.data?.deployWorkflowFound ?? "";
  const url = typedUrl ?? project.deployUrl ?? "";
  const { changes, fileProblem, urlProblem } = ownWorkflowChanges(project, file, url);
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <p className="text-xs text-muted-foreground">
        Turns on release records, a check after each deploy and a fix ticket when a deploy fails.
        Promote and rollback stay off.
      </p>
      <Field
        label={SETTING_LABELS.deployWorkflow}
        hint="A file in .github/workflows that runs on push to the default branch. Saving checks it on GitHub."
        placeholder="deploy-prod.yml"
        value={file}
        onChange={setTypedFile}
        disabled={update.isPending}
        problem={fileProblem}
      />
      <Field
        label={`${SETTING_LABELS.deployUrl} (optional)`}
        hint="Checked after each deploy if it is a public https host name with no port. Without it there is no health check."
        placeholder="https://app.example.com"
        value={url}
        onChange={setTypedUrl}
        disabled={update.isPending}
        problem={urlProblem}
      />
      {/* The row's own heading shows "Saved" and its error line shows a refusal. */}
      <ActionButton
        mutation={update}
        variables={changes}
        pending="Saving…"
        done={false}
        showError={false}
        size="sm"
        disabled={Object.keys(changes).length === 0}
      >
        Save own workflow
      </ActionButton>
    </div>
  );
}

function Field(props: {
  label: string;
  hint: ReactNode;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  problem: string | null;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">
        {props.label}
      </label>
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        {props.hint}
      </p>
      <Input
        id={id}
        spellCheck={false}
        aria-describedby={`${id}-hint`}
        aria-invalid={Boolean(props.problem)}
        className="font-mono text-xs max-sm:text-base"
        placeholder={props.placeholder}
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value)}
      />
      {props.problem && (
        <p role="alert" className="text-xs text-destructive">
          {props.problem}
        </p>
      )}
    </div>
  );
}
