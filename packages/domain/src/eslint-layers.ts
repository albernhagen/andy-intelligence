import type {
  CodeHost,
  ProposedEslintLayer,
  ProposedPullRequest,
  WorkTracker,
} from "@andy/contracts";
import { appPrBody } from "./app-pr-note";

/**
 * The layers PR (AI-828). The starter `eslint.config.js` starts with `layers: []`, so a managed
 * TypeScript repo can run with no layer rule. The weekly architecture review proposes layers from
 * the architecture doc; this opens them as one PR by the App. Only the validated entries (globs and
 * a one-line message, `ProposedEslintLayer`) are written, each as a JSON string literal; no other
 * review text reaches the file. Never throws: the review's findings are stored either way.
 */

export const ESLINT_CONFIG_PATH = "eslint.config.js";
/**
 * Every layers PR's head branch starts with this; one open PR blocks a second. Under `architecture/`
 * because the review agents only review App PRs on their allowed prefixes (ADR-0206).
 */
export const LAYERS_BRANCH_PREFIX = "architecture/eslint-layers-";
/** Layers PRs opened per instance per rolling hour (ADR-0028, ADR-0191). */
export const LAYERS_PRS_PER_HOUR = 5;
const HOUR_MS = 60 * 60_000;

/**
 * What the config says about layers. `no_preset`: not the strict preset (out of scope);
 * `empty`: one `layers: []`, the only form a PR fills; `named`: at least one layer;
 * `unclear`: no `layers` key or more than one, so nothing is guessed.
 */
export type EslintLayersState = "no_preset" | "empty" | "named" | "unclear";

/** Reads the `layers` option of an `eslint.config.js`. Pure. */
export function eslintLayersState(source: string): EslintLayersState {
  if (!/\bstrictPreset\s*\(/.test(source)) return "no_preset";
  const keys = source.match(/\blayers\s*:/g) ?? [];
  if (keys.length !== 1) return "unclear";
  return /\blayers\s*:\s*\[\s*\]/.test(source) ? "empty" : "named";
}

const list = (values: readonly string[]) => `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;

/** The `layers` entries as config source, at `indent`. Pure. */
export function renderLayers(layers: readonly ProposedEslintLayer[], indent: string): string {
  const inner = `${indent}  `;
  const field = `${inner}  `;
  const entries = layers.map((l) =>
    [
      `${inner}{`,
      `${field}files: ${list(l.files)},`,
      ...(l.ignores && l.ignores.length > 0 ? [`${field}ignores: ${list(l.ignores)},`] : []),
      `${field}forbid: ${list(l.forbid)},`,
      `${field}message: ${JSON.stringify(l.message)},`,
      `${inner}},`,
    ].join("\n"),
  );
  return `layers: [\n${entries.join("\n")}\n${indent}]`;
}

/** The config with its one `layers: []` filled; null unless the state is `empty`. Pure. */
export function withProposedLayers(
  source: string,
  layers: readonly ProposedEslintLayer[],
): string | null {
  if (layers.length === 0 || eslintLayersState(source) !== "empty") return null;
  return source.replace(
    /^([ \t]*)(.*?)\blayers\s*:\s*\[\s*\]/m,
    (_m, indent: string, before: string) => `${indent}${before}${renderLayers(layers, indent)}`,
  );
}

export type LayersProposalResult =
  | { status: "opened"; pullRequest: ProposedPullRequest }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

export type LayersCodeHost = Pick<
  CodeHost,
  "getRepo" | "readFile" | "listOpenPullRequests" | "proposeFile"
>;

const PR_NOTE = {
  risks:
    "Lint config only: a layer that is too strict fails lint on files that were fine before; fix the globs on this branch before merging.",
  howVerified:
    "The entries were checked against the layer schema and written as plain strings; this repo's lint and checks run on this PR.",
  whatChanged:
    "The ESLint config gets layer rules from the architecture doc, so imports that cross a layer fail lint.",
  howItWorks:
    "The weekly architecture review found no layers in eslint.config.js and proposed them from the doc; Andy Intelligence wrote only those entries into the layers option and opened this PR.",
};

export class EslintLayersService {
  private readonly opened: number[] = [];

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly codeHost: LayersCodeHost | null,
    private readonly now: () => Date,
    /** Test seam: the branch name's random tail. */
    private readonly suffix: () => string = () => crypto.randomUUID().slice(0, 8),
  ) {}

  /** Opens the layers PR for the project's repo, or says why not. Never throws. */
  async propose(
    projectId: string,
    layers: readonly ProposedEslintLayer[],
  ): Promise<LayersProposalResult> {
    let result: LayersProposalResult;
    try {
      result = await this.tryPropose(projectId, layers);
    } catch (err) {
      result = { status: "failed", reason: errorText(err) };
    }
    log(result.status === "failed" ? "WARNING" : "INFO", `layers PR ${result.status}`, {
      projectId,
      ...(result.status === "opened"
        ? { pullRequest: result.pullRequest.number }
        : { reason: result.reason }),
    });
    return result;
  }

  private async tryPropose(
    projectId: string,
    layers: readonly ProposedEslintLayer[],
  ): Promise<LayersProposalResult> {
    const skipped = (reason: string): LayersProposalResult => ({ status: "skipped", reason });
    const failed = (reason: string): LayersProposalResult => ({ status: "failed", reason });
    if (layers.length === 0) return skipped("no layers proposed");
    if (!this.codeHost) return failed("GitHub is not connected");
    const project = await this.tracker.getProject(projectId);
    const repoName = project?.repos[0];
    if (!project || !repoName) return skipped("the project has no repo");
    const repo = await this.codeHost.getRepo(repoName);
    if (!repo) return failed(`the App isn't installed on ${repoName}`);
    const source = await this.codeHost.readFile(
      repo.fullName,
      ESLINT_CONFIG_PATH,
      repo.defaultBranch,
    );
    if (source === null) return skipped(`no ${ESLINT_CONFIG_PATH}`);
    const next = withProposedLayers(source, layers);
    if (next === null) return skipped(`${ESLINT_CONFIG_PATH} layers: ${eslintLayersState(source)}`);
    const open = await this.codeHost.listOpenPullRequests(repo.fullName, LAYERS_BRANCH_PREFIX);
    if (open === null) return failed(`the App isn't installed on ${repo.fullName}`);
    if (open[0]) return skipped(`layers PR #${open[0].number} is already open`);
    const at = this.now();
    if (!this.takeSlot(at.getTime()))
      return failed(`at most ${LAYERS_PRS_PER_HOUR} layers PRs an hour`);
    const stamp = at.toISOString().replace(/\D/g, "").slice(0, 14);
    const pullRequest = await this.codeHost
      .proposeFile(repo.fullName, {
        branch: `${LAYERS_BRANCH_PREFIX}${projectId}-${stamp}-${this.suffix()}`,
        path: ESLINT_CONFIG_PATH,
        content: next,
        message: `${project.key}: ESLint layers from the architecture doc`,
        title: `${project.key}: ESLint layers from the architecture doc`,
        body: appPrBody(
          PR_NOTE,
          `The weekly architecture review (AI-828) found \`layers: []\` in \`${ESLINT_CONFIG_PATH}\` and proposed ${layers.length} layer(s) from the architecture doc. Only those entries are written. Andy reviews and merges.`,
        ),
      })
      .catch((err: unknown) => {
        this.opened.pop();
        throw err;
      });
    if (!pullRequest) {
      this.opened.pop();
      return failed(`the App isn't installed on ${repo.fullName}`);
    }
    return { status: "opened", pullRequest };
  }

  private takeSlot(nowMs: number): boolean {
    while (this.opened[0] !== undefined && this.opened[0] <= nowMs - HOUR_MS) this.opened.shift();
    if (this.opened.length >= LAYERS_PRS_PER_HOUR) return false;
    this.opened.push(nowMs);
    return true;
  }
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

function log(severity: string, message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "eslint-layers", ...fields }));
}
