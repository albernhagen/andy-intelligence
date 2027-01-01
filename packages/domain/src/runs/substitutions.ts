/**
 * Command substitutions in a CI script (AI-1557, ADR-0785): `$(go env GOPATH)/bin/staticcheck`,
 * Make's `$(shell …)` and `$(NAME)`, and backticks. Each reads as one `$`, the mark for "what this
 * stands for isn't known". One pass over the text, so a hostile script can't make it slow.
 */

/** One open substitution; the script itself is the outermost. */
interface Level {
  text: string;
  closes: "" | ")" | "`";
  /** Brackets open inside it that aren't its own. */
  brackets: number;
  quote: "" | "'" | '"';
}

const level = (closes: Level["closes"]): Level => ({ text: "", closes, brackets: 0, quote: "" });

/** The quote state after `c`; outside a substitution a quote ends with its line (`don't`). */
function quoteAfter({ quote, closes }: Level, c: string): Level["quote"] {
  if (c === "\n" && closes === "") return "";
  if (c !== "'" && c !== '"') return quote;
  return quote === "" ? c : quote === c ? "" : quote;
}

/** True when `c` closes the level; counts the brackets inside it on the way. */
function closesAt(at: Level, c: string): boolean {
  if (c !== at.closes) {
    if (c === "(" && at.quote === "") at.brackets++;
    return false;
  }
  if (c === "`") return true;
  return at.quote === "" && at.brackets-- === 0;
}

/**
 * `script` with each substitution as `$`, and what the substitutions run. One that never closes
 * can't be read: its text is kept, and a lone `$` says a command here is unknown.
 */
export function readSubstitutions(script: string): { text: string; inner: string[] } {
  const inner: string[] = [];
  const outer = level("");
  const open = [outer];
  let at = outer;
  for (let i = 0; i < script.length; i++) {
    const c = script.charAt(i);
    if (c === "\\") {
      at.text += c + script.charAt(++i);
    } else if (at.closes !== "" && closesAt(at, c)) {
      inner.push(at.text);
      open.pop();
      at = open.at(-1) ?? outer;
      at.text += "$";
    } else if ((c === "$" && script[i + 1] === "(") || (c === "`" && at.quote !== "'")) {
      if (c === "$") i++;
      at = level(c === "$" ? ")" : "`");
      open.push(at);
    } else {
      at.quote = quoteAfter(at, c);
      at.text += c;
    }
  }
  if (at === outer) return { text: outer.text, inner };
  return { text: [...open.map((l) => l.text), "$"].join("\n"), inner };
}
