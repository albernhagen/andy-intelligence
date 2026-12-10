/**
 * The prompt lines that name a project's check commands (AI-670, ADR-0240). Build, fix and sync
 * procedures say "run the project's checks"; these lines say which. Owner-set and validated
 * (`CheckCommand`), so they sit outside the untrusted ticket data.
 */
export function checkCommandLines(checks: readonly string[]): string[] {
  return [
    "The project's checks, run from the repository root in this order (all must pass):",
    ...checks.map((c) => `- \`${c}\``),
  ];
}
