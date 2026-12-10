import { CheckCommands } from "@andy/contracts";

/**
 * The settings box's text as check commands (AI-670): one per non-blank line, checked with the
 * same rules the server applies, so the reason shows before saving.
 */
export function parseCheckCommands(text: string): { commands: string[] } | { error: string } {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const parsed = CheckCommands.safeParse(lines);
  if (parsed.success) return { commands: parsed.data };
  const issue = parsed.error.issues[0];
  const line = typeof issue?.path[0] === "number" ? `Line ${issue.path[0] + 1}: ` : "";
  return { error: `${line}${issue?.message ?? "invalid check commands"}` };
}
