import { AGENT_TOKEN_SECRET, type OnboardingCheck, type OnboardingStep } from "@andy/contracts";
import type { AgentTokenFact } from "./agent-token-sync";

/**
 * The reviewer-token and agent-environment steps' parts once the control plane holds the Claude
 * token (AI-565, ADR-0212): checks on the two secrets' names and the runbook links for a missing
 * token or App permission. Split from `onboarding.ts` for size; pure like it.
 */

/** The runbook steps Andy follows for the agent token, linked from the setup steps. */
const GITHUB_APP_RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/github-app.md";
export const AGENT_TOKEN_RUNBOOK = {
  grant: `${GITHUB_APP_RUNBOOK}#10-grant-secrets-and-environments-write-adr-0212`,
  store: `${GITHUB_APP_RUNBOOK}#11-store-the-claude-token-adr-0212`,
} as const;

const STORE_LABEL = "The control plane holds the Claude token";
const SECRET_LABEL = `Review agents' ${AGENT_TOKEN_SECRET} set`;
const ENV_SECRET_LABEL = `Environment secret ${AGENT_TOKEN_SECRET} set`;
const done = (label: string): OnboardingCheck => ({ label, status: "done", detail: null });
const unknown = (label: string, detail: string): OnboardingCheck => ({
  label,
  status: "unknown",
  detail,
});
const notYet = (label: string, detail: string): OnboardingCheck => ({
  label,
  status: "not_yet",
  detail,
});

type Secrets =
  | { kind: "read"; value: { repo: boolean; environment: boolean; review?: boolean } }
  | { kind: "unknown"; error: string };

type StepSpec = Omit<OnboardingStep, "status" | "marked" | "label" | "owner">;

function agentTokenParts(input: {
  /** Null: the sync isn't configured (or the repo is the platform source repo). */
  tok: AgentTokenFact | null;
  /** The two secrets' presence; undefined when the repo wasn't read. */
  secrets: Secrets | undefined;
  envExists: boolean;
  /** The older proof: a review agent finished a review. */
  reviewCheck: OnboardingCheck;
}) {
  const { tok, secrets, envExists, reviewCheck } = input;
  const stored = tok?.token === "stored";
  const storeChecks: OnboardingCheck[] =
    !tok || stored
      ? []
      : tok.token === "not_stored"
        ? [
            notYet(
              STORE_LABEL,
              "add it once (runbook github-app.md §11): every project repo then gets it",
            ),
          ]
        : [
            unknown(
              STORE_LABEL,
              tok.token === "not_checked"
                ? "the token copy hasn't run yet: it runs every 30 minutes"
                : "the control plane couldn't read its token: the token copy's log says why",
            ),
          ];
  /** Why a secret is still missing, by what the last write said. */
  const missingDetail = (grant: "Secrets" | "Environments") => {
    if (!tok || !stored) return "run token, or store the token once (runbook github-app.md §11)";
    if (tok.problem === "error") return "the last write failed: the control plane retries hourly";
    const lacks =
      grant === "Secrets"
        ? tok.problem === "secrets_permission"
        : tok.problem === "environments_permission";
    return lacks
      ? `the GitHub App lacks ${grant}: write: grant it (runbook github-app.md §10)`
      : "the control plane writes it within 30 minutes";
  };
  const reviewerChecks: OnboardingCheck[] = !secrets
    ? [reviewCheck]
    : secrets.kind === "unknown"
      ? // A finished review proves the secret works; otherwise say why it can't be read.
        reviewCheck.status === "done"
        ? [reviewCheck]
        : [...storeChecks, unknown(SECRET_LABEL, secrets.error), reviewCheck]
      : // AI-1274: the review environment's secret counts, since the repo secret goes once it's set.
        secrets.value.repo || secrets.value.review
        ? [done(SECRET_LABEL)]
        : [...storeChecks, notYet(SECRET_LABEL, missingDetail("Secrets"))];
  const envSecretChecks: OnboardingCheck[] =
    // Unreadable: the step stays "both", so Andy's mark stands for the secret as before.
    !secrets || !envExists || secrets.kind === "unknown"
      ? []
      : secrets.value.environment
        ? [done(ENV_SECRET_LABEL)]
        : [...storeChecks, notYet(ENV_SECRET_LABEL, missingDetail("Environments"))];
  /** The step's link: the runbook while the token or a grant is missing, else `fallback`. */
  const tokenLink = (
    fallback: OnboardingStep["link"],
    grant: "secrets" | "environments",
  ): OnboardingStep["link"] => {
    if (!tok) return fallback;
    if (!stored)
      return { label: "Store the Claude token (runbook)", url: AGENT_TOKEN_RUNBOOK.store };
    return tok.problem === `${grant}_permission`
      ? { label: "Grant the App's permission (runbook)", url: AGENT_TOKEN_RUNBOOK.grant }
      : fallback;
  };
  return { stored, reviewerChecks, envSecretChecks, tokenLink };
}

/** The reviewer-token and agent-environment steps, decided from the token's state (AI-565). */
export function agentTokenSteps(input: {
  tok: AgentTokenFact | null;
  secrets: Secrets | undefined;
  envExists: boolean;
  reviewCheck: OnboardingCheck;
  /** The environment's own checks (exists, main only). */
  envChecks: OnboardingCheck[];
  /** `token <repo>` with the platform files CLI, for when the control plane can't write. */
  tokenCommand: string;
  secretsLink: OnboardingStep["link"];
  envLink: OnboardingStep["link"];
}): { reviewer_token: StepSpec; agent_environment: StepSpec } {
  const { tok, secrets } = input;
  const { stored, reviewerChecks, envSecretChecks, tokenLink } = agentTokenParts(input);
  const S = AGENT_TOKEN_SECRET;
  return {
    reviewer_token: {
      key: "reviewer_token",
      instruction: stored
        ? `${S} for the review agents, in the review environment (the repo secret until the control plane removes it). The control plane holds the Claude token and writes it within 30 minutes of the repo joining a project or the token changing. Nothing to run.`
        : tok
          ? `${S} for the review agents, in the review environment (the repo secret until the control plane removes it). Store the Claude token once in the control plane (runbook github-app.md §11) and every project repo gets this secret within 30 minutes. For this repo alone, run token instead. Never paste the token into chat.`
          : `Repo secret ${S}, which the review agents read. Onboard set it; to set it alone, run token: it reads the ${S} variable or your Keychain, else runs claude setup-token and asks for the token in a hidden prompt. Never paste it into chat. The app never reads the secret: it counts the step done once a review agent has run on a pull request, and until then you can mark it done.`,
      commands: stored ? [] : [{ label: "Set the token secrets", text: input.tokenCommand }],
      link: tokenLink(input.secretsLink, "secrets"),
      how: "live",
      checks: reviewerChecks,
    },
    agent_environment: {
      key: "agent_environment",
      instruction: stored
        ? `Environment agent, deployment branches main only, with its own ${S}: agent runs read it there, so a PR branch can't. The App creates it when the platform files PR merges, and the control plane writes the token into it within 30 minutes. Nothing to run.`
        : tok
          ? `Environment agent, deployment branches main only, with its own ${S}: agent runs read it there, so a PR branch can't. The App creates it when the platform files PR merges; store the Claude token once in the control plane (runbook github-app.md §11) and it is written into it within 30 minutes. Nothing to run.`
          : `Environment agent, deployment branches main only, with its own ${S}: agent runs read it there, so a PR branch can't. Onboard set it up; alone, token creates the environment, allows main only and stores the token.`,
      // AI-564: with the control plane's token sync, the App and the sync do it all: no command.
      commands: tok
        ? []
        : [{ label: "Set up the environment and its token", text: input.tokenCommand }],
      link: tokenLink(input.envLink, "environments"),
      // The secret's name is readable once the App holds Environments: no mark needed then.
      how: secrets?.kind === "read" ? "live" : "both",
      checks: [...input.envChecks, ...envSecretChecks],
    },
  };
}
