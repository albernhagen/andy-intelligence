/**
 * Reads one string field out of a JSON object as the object streams in, piece by piece (AI-461).
 * The field must be the object's first key: `{"reply":"…", …}`. `feed` returns the text decoded
 * since the last call, so a reply inside structured output can be shown while it is written.
 * Anything else (another first key, a non-string value) yields nothing: the caller still has the
 * whole object at the end.
 */

/** Pieces kept while looking for the field's opening quote; past it the object isn't ours. */
const SEEK_MAX_CHARS = 256;

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

const isHighSurrogate = (unit: string) => unit >= "\ud800" && unit <= "\udbff";

export class JsonStringField {
  private state: "seek" | "string" | "done" = "seek";
  /** Unread input: the object's start while seeking, then an escape cut by a piece's end. */
  private pending = "";
  /** A high surrogate waiting for its pair, so no piece ends on half a character. */
  private held = "";
  private readonly opening: RegExp;

  constructor(field: string) {
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.opening = new RegExp(`^\\s*\\{\\s*"${escaped}"\\s*:\\s*"`);
  }

  /** The field's text decoded from `piece`; empty before the field starts and after it ends. */
  feed(piece: string): string {
    if (this.state === "done") return "";
    let input = this.pending + piece;
    this.pending = "";
    if (this.state === "seek") {
      const match = this.opening.exec(input);
      if (!match) {
        if (input.length > SEEK_MAX_CHARS) this.state = "done";
        else this.pending = input;
        return "";
      }
      this.state = "string";
      input = input.slice(match[0].length);
    }

    let out = this.held;
    this.held = "";
    let i = 0;
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === '"') {
        this.state = "done";
        return out;
      }
      if (ch !== "\\") {
        out += ch;
        i += 1;
        continue;
      }
      const next = input[i + 1];
      if (next === undefined) break;
      if (next === "u") {
        const hex = input.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        const code = /^[0-9a-fA-F]{4}$/.test(hex) ? Number.parseInt(hex, 16) : 0xfffd;
        out += String.fromCharCode(code);
        i += 6;
        continue;
      }
      out += ESCAPES[next] ?? next;
      i += 2;
    }
    this.pending = input.slice(i);
    const last = out.at(-1);
    if (last !== undefined && isHighSurrogate(last)) {
      this.held = last;
      out = out.slice(0, -1);
    }
    return out;
  }
}
