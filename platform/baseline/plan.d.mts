// Types for plan.mjs, so the API's TypeScript can import it (AI-113).
import type {
  DeployKind,
  Environments,
  RecordOverrides,
  Rendered,
  RenderedFile,
} from "./files.mjs";
import type { SectionResult } from "./github.mjs";

export const HELD_BY_APP: RegExp;
export const RECORD_PATH: string;
export const MAX_SETTING_LINES: number;
export interface ReportEntry {
  path: string;
  note: string;
}
export interface BaselinePlan {
  files: RenderedFile[];
  applied: ReportEntry[];
  differs: ReportEntry[];
  skipped: ReportEntry[];
  held: ReportEntry[];
  /** AI-1345: managed files that match but pin platform actions at an older commit. */
  repin?: ReportEntry[];
}
export function planBaselinePr(
  rendered: Rendered,
  target: Map<string, string | null>,
  opts: {
    source: string;
    sha: string;
    ref: string;
    date: string;
    deployKind?: DeployKind;
    environments?: Environments;
    /** false (update PRs, ADR-0202): managed workflows and agent settings are planned like any managed file. */
    holdWorkflows?: boolean;
    /** AI-585: paths off or kept local in the project's baseline config: never written or reported. */
    skip?: string[];
    /** AI-585: what `.andy/baseline.json` should mirror; a record that differs is reported. */
    overrides?: RecordOverrides | null;
  },
): BaselinePlan;
export function heldToAdd(rendered: Rendered, exists: (path: string) => boolean): RenderedFile[];
export function baselineReleaseNote(ref: string): string;
export function baselinePrSections(ref: string): string;
export function pathsToRead(rendered: Rendered): string[];
export function renderReport(r: {
  repo: string;
  source: string;
  sha: string;
  ref: string;
  plan: BaselinePlan;
  settings: { results: SectionResult[] } | { error: string };
  /** The installation's accepted access (AI-563): links the page to accept `workflows` when held. */
  appAccess?: { workflows: boolean; acceptUrl: string } | null;
}): string;
