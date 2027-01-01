/**
 * Pipes in a CI script (AI-1557, ADR-0785): in `git ls-files '*.sh' | grep -v vendor | xargs
 * shellcheck` the check is the last stage, so each stage is read as a command of its own.
 */

/** A quoted text, an escaped character or a pipe (`|&` too); the rest in the longest plain runs. */
const PIECE = /\\.|"(?:\\.|[^"\\])*"|'[^']*'|\|&?|[^"'\\|]+|./g;
/** Programs that only cut, sort or save what an earlier stage printed. */
const OUTPUT_FILTERS = new Set(
  "awk cat column cut egrep fgrep grep head jq less sed sort tail tee tr uniq wc".split(" "),
);
/** `xargs` and its own flags; those listed take their value as the next word. */
const XARGS =
  /^\s*xargs(?=\s|$)((?:\s+(?:-\w*[EILPadns]\s+\S+|--(?:max-\w+|delimiter|arg-file)\s+\S+|-\S+))*)/;

/** The stages of one command line. A pipe in quotes (`grep -E 'a|b'`) starts none. */
export function stagesOf(command: string): string[] {
  const stages = [""];
  for (const [piece] of command.matchAll(PIECE)) {
    if (piece.startsWith("|")) stages.push("");
    else stages.push((stages.pop() ?? "") + piece);
  }
  return stages.map(withoutXargs);
}

/** The command `xargs` starts, with `$` for the words it adds; nothing when it only prints them. */
function withoutXargs(stage: string): string {
  const found = XARGS.exec(stage);
  if (!found) return stage;
  const [own, flags = ""] = found;
  const command = stage.slice(own.length).replace(/\s\d?[<>].*$/, "");
  if (command.trim() === "") return "";
  // `-I % make %` puts the words where the `%` is.
  const mark = /\s-I\s*["']?([^\s"']+)/.exec(flags)?.[1] ?? "{}";
  return command.includes(mark) ? command.replaceAll(mark, "$$") : `${command} $`;
}

/** Whether a stage after the first, in its normal form, only handles what is printed. */
export const isOutputFilter = (command: string): boolean =>
  OUTPUT_FILTERS.has(command.split(" ")[0] ?? "");
