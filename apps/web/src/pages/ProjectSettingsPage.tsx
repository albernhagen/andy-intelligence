import { useEffect, useId, type ReactNode } from "react";
import { Link, useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import {
  AUTO_PLAN_LIMITS,
  EPIC_RUNS_AT_ONCE_DEFAULT,
  LIVE_WEEKLY_REVIEW_TYPES,
  MergeModeChoice,
  type Project,
  type WeeklyReviewType,
} from "@andy/contracts";
import { suggestedMergeMode } from "@andy/domain";
import { LayerOrderHint } from "@/components/RouteLayers";
import { BaselineConfigTable } from "@/components/BaselineConfigTable";
import { BaselineStatus } from "@/components/BaselineStatus";
import { LogoSettings } from "@/components/LogoSettings";
import { ProjectMark } from "@/components/ProjectMark";
import { ClearQuotaIdle } from "@/components/ClearQuotaIdle";
import { AutopilotActivity } from "@/components/AutopilotActivity";
import { AutonomySetting } from "@/components/AutonomySetting";
import { ToleranceSetting } from "@/components/ToleranceSetting";
import { ConfigHistory } from "@/components/ConfigHistory";
import { DispatchControls } from "@/components/DispatchControls";
import { ArchitectureSeed } from "@/components/ArchitectureSeed";
import { SetupChecklist } from "@/components/SetupChecklist";
import { SpendCaps } from "@/components/spend/SpendCaps";
import { ProjectRouting } from "@/components/routing/ProjectRouting";
import { Loading, QueryError } from "@/components/Status";
import { DefaultWorkerSelect } from "@/components/WorkerControls";
import { CheckCommandsControl } from "@/components/CheckCommandsControl";
import { E2eCommandControl } from "@/components/E2eCommandControl";
import { AlertIdentityControl } from "@/components/AlertIdentityControl";
import {
  PickerRow,
  SaveError,
  SettingHeading,
  SettingRow,
  SwitchRow,
} from "@/components/SettingRow";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { OptionCards } from "@/components/ui/option-cards";
import { useProjects, useSetupChecklist } from "@/lib/queries";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { useBaselineConfig } from "@/lib/baseline-queries";
import { showsError } from "@/lib/live";
import { dateOnly } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  DEPLOY_KIND_OPTIONS,
  ENVIRONMENT_OPTIONS,
  MERGE_MODE_OPTIONS,
  PROJECT_PRIORITY_OPTIONS,
  SETTING_LABELS,
} from "@/lib/settings-labels";
import {
  PROJECT_SETTINGS_SECTIONS,
  deviationLabel,
  projectSettingsSection,
  movedOutSection,
  renamedSection,
  type ProjectSettingsSectionId,
} from "@/lib/project-settings-sections";

/**
 * One project's settings (AI-46), rebuilt on the "settings with section nav" template (AI-372):
 * its sections in the sidebar's Settings group (AI-528; a strip on a phone), one section shown, picked by the URL's hash (`#limits`) so a
 * section can be linked. Every control saves on change through PATCH /api/projects/{id}, the
 * same rules MCP's set_* tools use, and confirms at the control. Builds has no MCP setter
 * (ADR-0063); `get_project_settings` reads all of them. Models (AI-435; named Routing until
 * AI-507, whose old `#routing` hash still opens it) is the exception: its
 * editor collects changes and saves them together, like Settings → Default models. Changes lists every
 * change with Revert (M4.12).
 */

const SECTIONS = PROJECT_SETTINGS_SECTIONS;
type SectionId = ProjectSettingsSectionId;

export function ProjectSettingsPage() {
  const { projectId } = useParams({ strict: false });
  const projects = useProjects();
  const hash = useRouterState({ select: (s) => s.location.hash });
  const navigate = useNavigate();
  const renamed = renamedSection(hash.replace(/^#/, ""));
  const movedOut = movedOutSection(hash);
  // An old hash redirects in place, so the address bar and any copied link name the section now;
  // one that left for an all-projects page (AI-1238: #notifications) opens that page.
  useEffect(() => {
    if (movedOut) void navigate({ href: movedOut, replace: true });
    else if (renamed) void navigate({ to: ".", hash: renamed, replace: true });
  }, [renamed, movedOut, navigate]);
  if (projects.isPending) return <Loading />;
  if (projects.data === undefined || showsError(projects))
    return (
      <QueryError
        error={projects.error}
        what="the projects"
        onRetry={() => void projects.refetch()}
      />
    );
  const project = projects.data.find((p) => p.id === projectId);
  if (!project) return <p className="text-muted-foreground">Project not found.</p>;

  const current = SECTIONS.find((s) => s.id === projectSettingsSection(hash))!;
  return (
    <div className="space-y-4">
      <SectionNav project={project} current={current.id} />
      <div role="region" aria-label="Settings" className="min-w-0 space-y-3">
        <header className="space-y-0.5">
          <h3 className="flex items-baseline gap-2 text-lg font-semibold">
            {current.title}
            {current.id === "baseline" && <DeviationCount projectId={project.id} />}
          </h3>
          <p className="text-sm text-muted-foreground">{current.what}</p>
        </header>
        <Section id={current.id} project={project} />
      </div>
    </div>
  );
}

/**
 * The page's heading and, on a phone only, its section links as a strip that scrolls. Wider
 * screens list the sections in the sidebar's Settings group instead (AI-528), so they aren't shown
 * twice.
 */
function SectionNav({ project, current }: { project: Project; current: SectionId }) {
  const setup = useSetupChecklist(project.id).data;
  const left = setup && !setup.complete ? setup.items.filter((i) => i.status !== "done").length : 0;
  const deviations = useBaselineConfig(project.id).data?.deviations ?? 0;
  return (
    <div className="min-w-0 space-y-2">
      <h2 className="flex items-center gap-2 text-xs text-muted-foreground">
        <ProjectMark project={project} />
        <span>
          {project.key}: {project.name} settings
        </span>
      </h2>
      <nav aria-label="Settings sections" className="relative overflow-x-auto sm:hidden">
        <ul className="flex gap-0.5">
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <Link
                to="/p/$projectId/settings"
                params={{ projectId: project.id }}
                hash={s.id}
                resetScroll={false}
                aria-current={s.id === current ? "page" : undefined}
                className={cn(
                  "flex h-11 items-center justify-between gap-2 whitespace-nowrap rounded-md border border-transparent px-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  s.id === current && "border-selected-edge bg-selected text-foreground",
                )}
              >
                {s.title}
                {s.id === "setup" && left > 0 && (
                  <span className="text-2xs font-medium text-attention tabular-nums">
                    {left} left
                  </span>
                )}
                {s.id === "baseline" && deviations > 0 && (
                  <span className="text-2xs font-medium text-attention tabular-nums">
                    {deviationLabel(deviations)}
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

function Section({ id, project }: { id: SectionId; project: Project }) {
  switch (id) {
    case "setup":
      return (
        <section aria-label="Setup" className="space-y-4">
          {project.repos.length > 0 && (
            <p className="text-sm text-muted-foreground">
              Repos: {project.repos.join(", ")} · {/* AI-484: the brief after onboarding. */}
              <Link
                to="/p/$projectId/product"
                params={{ projectId: project.id }}
                className="underline underline-offset-2 hover:text-foreground"
              >
                Read the brief on Product
              </Link>
            </p>
          )}
          <SetupChecklist projectId={project.id} />
          <ArchitectureSeed projectId={project.id} />
        </section>
      );
    case "baseline":
      return (
        // AI-1408: each repo's state and actions first, what the project follows below.
        <div className="space-y-4">
          <BaselineStatus projectId={project.id} />
          <BaselineConfigTable projectId={project.id} />
        </div>
      );
    case "logo":
      return <LogoSettings project={project} />;
    case "automation":
      return (
        <Rows label="Automation">
          <AutonomySetting project={project} />
          {/* AI-1466: who reads a PR before it merges is a choice of its own, never under Advanced. */}
          <MergeModePicker project={project} />
          <ToleranceSetting project={project} />
          <BuildsSwitch project={project} />
          <AdvancedSwitches>
            <AutoRefineSwitch project={project} />
            <AutoPlanSwitch project={project} />
            <AutoBuildSwitch project={project} />
            <AutoBumpSwitch project={project} />
            <AutoCatchUpSwitch project={project} />
            <AutopilotSwitch project={project} />
            <MilestonesInOrderSwitch project={project} />
            {LIVE_WEEKLY_REVIEW_TYPES.map((type) => (
              <WeeklyReviewSwitch key={type} project={project} type={type} />
            ))}
          </AdvancedSwitches>
          <AutopilotActivity projectId={project.id} />
        </Rows>
      );
    case "limits":
      return (
        <Rows label="Limits">
          <DispatchControls project={project}>
            <ClearQuotaIdle />
          </DispatchControls>
          <ProjectPriorityPicker project={project} />
          <ParallelBuildsSwitch project={project} />
          <EpicRunsAtOnce project={project} />
          <DailyQuestionCap project={project} />
          <div className="py-2.5">
            <SpendCaps projectId={project.id} />
          </div>
        </Rows>
      );
    case "defaults":
      return (
        <Rows label="Defaults">
          <div className="pb-1">
            <LayerOrderHint />
          </div>
          <DefaultWorkerSelect project={project} />
          <DeployKindPicker project={project} />
          <EnvironmentsPicker project={project} />
          <AlertIdentityControl key={`alert:${project.alertIdentity}`} project={project} />
          <CheckCommandsControl key={project.checkCommands.join("\n")} project={project} />
          <E2eCommandControl key={project.e2eCommand} project={project} />
        </Rows>
      );
    case "models":
      return <ProjectRouting projectId={project.id} />;
    case "changes":
      return <ConfigHistory projectId={project.id} />;
  }
}

/** One section's settings, a row each; each still saves the moment it changes. */
function Rows({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="space-y-0">
      {children}
    </section>
  );
}

/**
 * Advanced: single switches (AI-776): every switch an Autonomy level sets, plus the tuning ones
 * no level sets, in one closed group under the level. Changing one here can make the level Custom.
 */
function AdvancedSwitches({ children }: { children: ReactNode }) {
  return (
    <details className="border-b border-border py-2.5">
      <summary className="cursor-pointer text-sm font-medium">Advanced: single switches</summary>
      <div className="mt-1 border-l border-border pl-3">{children}</div>
    </details>
  );
}

/**
 * Project priority (AI-1061, ADR-0603): who gets a freed agent task slot first when slots across
 * projects are short. The next dispatch decision reads the saved value.
 */
function ProjectPriorityPicker({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <PickerRow
      label={SETTING_LABELS.dispatchPriority}
      description="When every agent task slot across projects is taken, a freed slot goes to the highest priority first, taking turns inside one. A project waiting over 30 minutes goes first."
      value={project.dispatchPriority}
      options={PROJECT_PRIORITY_OPTIONS}
      disabled={update.isPending}
      onValueChange={(dispatchPriority) => update.mutate({ dispatchPriority })}
      state={update}
    />
  );
}

/** Off by default: the switch for building several tickets of one epic at once (AI-846). */
function ParallelBuildsSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={SETTING_LABELS.parallelBuilds}
      description="Tickets of one epic may build at the same time, up to the limit below."
      checked={project.parallelBuilds}
      disabled={update.isPending}
      onCheckedChange={(parallelBuilds) => update.mutate({ parallelBuilds })}
      state={update}
    />
  );
}

/**
 * Runs at once per epic: 1 up to the project's agent tasks at once, plus the default
 * (always allowed, so a revert to it works under a lower dial) (AI-846).
 */
function EpicRunsAtOnce({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const id = useId();
  const dial = project.runsAtOnce;
  const max = Math.max(dial, EPIC_RUNS_AT_ONCE_DEFAULT);
  const range =
    dial >= EPIC_RUNS_AT_ONCE_DEFAULT
      ? `1 to ${dial}, this project's agent tasks at once`
      : `1 to ${dial}, this project's agent tasks at once, or the default ${EPIC_RUNS_AT_ONCE_DEFAULT}`;
  return (
    <SettingRow
      label={SETTING_LABELS.epicRunsAtOnce}
      htmlFor={id}
      description={`Runs one epic may have at once (${range}).`}
      state={update}
    >
      <Input
        id={id}
        key={project.epicRunsAtOnce}
        type="number"
        min={1}
        max={max}
        className="w-16 tabular-nums max-sm:h-11 max-sm:text-base"
        defaultValue={project.epicRunsAtOnce}
        disabled={update.isPending}
        onBlur={(e) => {
          const value = Number(e.target.value);
          if (Number.isInteger(value) && value !== project.epicRunsAtOnce) {
            update.mutate({ epicRunsAtOnce: value });
          }
        }}
      />
    </SettingRow>
  );
}

/** Refine questions the project takes per rolling 24 hours; extras become assumptions (ADR-0075). */
function DailyQuestionCap({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const id = useId();
  return (
    <SettingRow
      label={SETTING_LABELS.dailyQuestionCap}
      htmlFor={id}
      description="Refine questions this project asks per rolling 24 hours (0 to 50); extras become assumptions."
      state={update}
    >
      <Input
        id={id}
        key={project.dailyQuestionCap}
        type="number"
        min={0}
        max={50}
        className="w-16 tabular-nums max-sm:h-11 max-sm:text-base"
        defaultValue={project.dailyQuestionCap}
        disabled={update.isPending}
        onBlur={(e) => {
          const value = Number(e.target.value);
          if (Number.isInteger(value) && value !== project.dailyQuestionCap) {
            update.mutate({ dailyQuestionCap: value });
          }
        }}
      />
    </SettingRow>
  );
}

/** On: refine starts on its own for tickets entering Up next and answered ones (ADR-0075). */
function AutoRefineSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={SETTING_LABELS.autoRefine}
      description="Refine starts on its own for tickets entering Up next and answered ones."
      checked={project.autoRefine}
      disabled={update.isPending}
      onCheckedChange={(autoRefine) => update.mutate({ autoRefine })}
      state={update}
    />
  );
}

/**
 * On: planning chains itself (AI-546): the current milestones' epics and each epic's tickets are
 * drafted on their own, at most 8 a day; drafts wait in Needs-you. Off: draft each by hand.
 */
function AutoPlanSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={SETTING_LABELS.autoPlan}
      description={`Once a milestone is approved and current${project.milestonesInOrder ? " (the first one not done)" : ""}, its epics are drafted if it has none, and each epic with no tickets gets its tickets drafted: at most ${AUTO_PLAN_LIMITS.perDay} drafts a day. Drafts wait in Needs-you for your answers and approval. Off: press Draft tickets on each epic.`}
      checked={project.autoPlan}
      disabled={update.isPending}
      onCheckedChange={(autoPlan) => update.mutate({ autoPlan })}
      state={update}
    />
  );
}

/** What each weekly review checks, as its switch says (AI-588). */
const WEEKLY_REVIEW_TEXT: Record<WeeklyReviewType, { label: string; checks: string }> = {
  architecture: {
    label: "Weekly architecture review",
    checks:
      "checks the code against its architecture docs, ADRs and agent rules (code that no longer matches the docs, missing ADRs, vendor details leaking past ports)",
  },
  design: { label: "Weekly design review", checks: "reviews the web UI's design" },
  product: { label: "Weekly product review", checks: "reviews what shipped against the brief" },
  audit: {
    label: "Weekly merged PR audit",
    checks:
      "reads up to 3 of the week's merged PRs against their tickets and files each problem it finds as a ticket in Ideas",
  },
};

/**
 * On (the default): a read-only agent task reviews the repo once a week and its findings land in
 * the system review record (AI-588, ADR-0221). Off: no weekly review of this type.
 */
function WeeklyReviewSwitch({ project, type }: { project: Project; type: WeeklyReviewType }) {
  const update = useUpdateProject(project.id);
  const text = WEEKLY_REVIEW_TEXT[type];
  return (
    <SwitchRow
      label={text.label}
      description={`Once a week a read-only agent task ${text.checks}; its findings are stored as that week's review. At most 2 tries a week. Off: no ${text.label.toLowerCase()} on this project.`}
      checked={project.systemReviews[type]}
      disabled={update.isPending}
      onCheckedChange={(on) =>
        update.mutate({ systemReviews: { ...project.systemReviews, [type]: on } })
      }
      state={update}
    />
  );
}

/**
 * Autopilot (AI-717, ADR-0247): on, the platform takes the recommended action itself on routine
 * Needs-you items, logged below with Undo. On by default.
 */
function AutopilotSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={SETTING_LABELS.autopilot}
      description="Takes the recommended choice on routine Needs-you items for you: config proposals, failed tasks started again once something changed, moves to Done, complete drafts. At most 10 a day, each listed under Autopilot activity with Undo. Anything that spends money, touches secrets or cloud settings, merges a file only you merge, or has no recommendation still waits for you. Off: everything waits for you."
      checked={project.autopilot}
      disabled={update.isPending}
      onCheckedChange={(autopilot) => update.mutate({ autopilot })}
      state={update}
    />
  );
}

/**
 * On: each security alert group with a fix starts its bump ticket in Up next on its own (AI-518),
 * one open per package, at most 3 a day. Off: the inbox row's Start bump is the trigger.
 */
function AutoBumpSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={SETTING_LABELS.autoBump}
      description="A high or critical security alert with a fixed version starts its bump ticket in Up next on its own: one per package, at most 3 a day. Off: start each from Needs-you."
      checked={project.autoBump}
      disabled={update.isPending}
      onCheckedChange={(autoBump) => update.mutate({ autoBump })}
      state={update}
    />
  );
}

/**
 * On: each platform manual update that applies to the project's repos opens its ticket in Up next on
 * its own (AI-522), once each, at most 3 a day. Off: Baseline's Start manual update is the trigger.
 */
function AutoCatchUpSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={SETTING_LABELS.autoCatchUp}
      description="When a platform change needs this project's repos adapted by hand, its manual update ticket opens in Up next on its own: once per change, at most 3 a day. Off: open each from Platform files."
      checked={project.autoCatchUp}
      disabled={update.isPending}
      onCheckedChange={(autoCatchUp) => update.mutate({ autoCatchUp })}
      state={update}
    />
  );
}

/**
 * On: build runs may start at all, by hand or on their own (ADR-0063). Turn on only after the live
 * sandbox proof (runbook agent-runs.md §9); who and when are recorded and shown.
 */
function BuildsSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const when = project.buildEnabledAt ? dateOnly(project.buildEnabledAt) : null;
  return (
    <SwitchRow
      label={SETTING_LABELS.buildEnabled}
      description="Build tasks may start at all, by hand or on their own. Turning it on doesn't start auto-build: pick an Autonomy level that builds, or turn on Auto-build under Advanced. Set here only, never over MCP."
      note={
        project.buildEnabledBy &&
        when && (
          <span title={`by ${project.buildEnabledBy}`}>
            ({project.buildEnabled ? "on" : "off"} since {when})
          </span>
        )
      }
      checked={project.buildEnabled}
      disabled={update.isPending}
      onCheckedChange={(buildEnabled) => update.mutate({ buildEnabled })}
      state={update}
    />
  );
}

/** On: Ready tickets are built on their own, top of the order first (ADR-0063); needs Builds on. */
function AutoBuildSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={SETTING_LABELS.autoBuild}
      description="Ready tickets are built on their own, top of the order first. Needs Builds on."
      checked={project.autoBuild}
      disabled={update.isPending || !project.buildEnabled}
      onCheckedChange={(autoBuild) => update.mutate({ autoBuild })}
      state={update}
    />
  );
}

/**
 * On: refine and build take only the first approved milestone that isn't done, in roadmap order
 * (AI-482); later milestones' tickets wait, and their status line names the one ahead.
 */
function MilestonesInOrderSwitch({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={SETTING_LABELS.milestonesInOrder}
      description="Refine and build work on one milestone at a time, in roadmap order. Later milestones wait until the one ahead is done."
      checked={project.milestonesInOrder}
      disabled={update.isPending}
      onCheckedChange={(milestonesInOrder) => update.mutate({ milestonesInOrder })}
      state={update}
    />
  );
}

/** How the project ships (ADR-0114, AI-387: M6.21): Verifying, verify runs and releases read it. */
function DeployKindPicker({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  // Own workflow can't be picked yet (AI-1515), so it has no card: a project on it shows none picked.
  const { "own-workflow": _notYet, ...choices } = DEPLOY_KIND_OPTIONS;
  return (
    <PickerRow
      label={SETTING_LABELS.deployKind}
      description="How this project ships. Cloud Run turns on the Post-deploy check step and promote or rollback."
      value={project.deployKind === "own-workflow" ? undefined : project.deployKind}
      options={choices}
      disabled={update.isPending}
      onValueChange={(deployKind) => update.mutate({ deployKind })}
      state={update}
    />
  );
}

/**
 * Where the project's releases go (ADR-0050, AI-160: M6.2); read only when the deploy kind is
 * Cloud Run (ADR-0114), so with no deploys it says it is not in use. Still editable either way.
 */
function EnvironmentsPicker({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <PickerRow
      label={SETTING_LABELS.environments}
      description={
        project.deployKind === "none"
          ? "Not in use: this project does not deploy. Set Deploy kind to Cloud Run to use it."
          : "Where releases go. Merges deploy to the first environment, where they are verified."
      }
      value={project.environments}
      options={ENVIRONMENT_OPTIONS}
      disabled={update.isPending}
      onValueChange={(environments) => update.mutate({ environments })}
      state={update}
    />
  );
}

/**
 * The merge mode (ADR-0124) as cards, strictest to loosest, each with what merges without Andy,
 * what still waits for him and the risk that accepts (AI-1466). Not set (a project stored before the setting): no card is
 * picked, the gate merges nothing until Andy picks one (ADR-0134), and ADR-0124's mapping is
 * marked "Suggested".
 */
function MergeModePicker({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const saved = project.mergeMode;
  const suggested = saved === null ? suggestedMergeMode(project) : null;
  return (
    <div className="space-y-2 border-b border-border py-2.5">
      <SettingHeading
        label={SETTING_LABELS.mergeMode}
        description={
          saved === null
            ? `Not set: the merge check merges nothing. Suggested: ${MERGE_MODE_OPTIONS[suggested!].label} (from the old auto-merge setting).`
            : "Whether PRs in this project may merge without you reading them, and which ones. It covers every PR the platform merges: agents', sessions' and dependency updates."
        }
        state={update}
      />
      <OptionCards
        label={SETTING_LABELS.mergeMode}
        value={saved ?? undefined}
        disabled={update.isPending}
        onValueChange={(mode) => update.mutate({ mergeMode: mode })}
        className="lg:grid-cols-3"
        options={MergeModeChoice.options.map((mode) => {
          const o = MERGE_MODE_OPTIONS[mode];
          return {
            value: mode,
            label: o.label,
            badge: mode === suggested ? <Badge variant="attention">Suggested</Badge> : undefined,
            description: (
              <span className="flex flex-col gap-2">
                <span>{o.description}</span>
                <span className="border-t border-dashed border-border pt-1.5 text-foreground">
                  You merge: {o.youMerge}
                </span>
                <span>
                  <span className="text-foreground">Risk:</span> {o.risk}
                </span>
              </span>
            ),
          };
        })}
      />
      <div className="flex justify-between gap-2 text-2xs text-muted-foreground">
        <span aria-hidden className="max-sm:hidden">
          ← Strictest
        </span>
        <span className="text-center">Loosen it only here; over MCP it can only be tightened.</span>
        <span aria-hidden className="max-sm:hidden">
          Loosest →
        </span>
      </div>
      <SaveError state={update} />
    </div>
  );
}

/** Baseline's header count (AI-586): items off or kept local; nothing while it follows. */
function DeviationCount({ projectId }: { projectId: string }) {
  const n = useBaselineConfig(projectId).data?.deviations ?? 0;
  if (n === 0) return null;
  return <span className="text-sm font-medium text-attention">{deviationLabel(n)}</span>;
}
