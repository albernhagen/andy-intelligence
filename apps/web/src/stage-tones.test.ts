import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Stage } from "@andy/contracts";
import { STAGE_TONES } from "@/lib/tickets";

/**
 * AI-936: every stage has a colour, every colour is a token in both themes, and a lane header's
 * text stays readable (WCAG AA, 4.5:1) on its own lane tint.
 */
const CSS = readFileSync(join(__dirname, "index.css"), "utf8");

/** The `--name: oklch(l c h)` values in each theme block: light, OS dark, picked dark. */
function themes(): Map<string, [number, number, number]>[] {
  const at = (text: string, from = 0) => CSS.indexOf(text, from);
  const light = at(":root {");
  const osDark = at(':root:not([data-theme="light"])', light);
  const picked = at(':root[data-theme="dark"]', osDark);
  const blocks = [
    CSS.slice(light, osDark),
    CSS.slice(osDark, picked),
    CSS.slice(picked, at("@theme inline", picked)),
  ];
  return blocks.map((block) => {
    const vars = new Map<string, [number, number, number]>();
    for (const m of block.matchAll(/--([\w-]+):\s*oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/g))
      vars.set(m[1]!, [Number(m[2]), Number(m[3]), Number(m[4])]);
    return vars;
  });
}

/** Relative luminance of an OKLCH colour, clipped to sRGB. */
function luminance([l, c, h]: [number, number, number]): number {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clip = (x: number) => Math.min(1, Math.max(0, x));
  const r = clip(4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_);
  const g = clip(-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_);
  const bl = clip(-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_);
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

function contrast(x: [number, number, number], y: [number, number, number]): number {
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The token a tone's text class names: `text-stage-ready` → `stage-ready`. */
function token(tone: (typeof STAGE_TONES)[Stage]): string {
  return tone.text.replace(/^text-/, "");
}

describe("stage tones", () => {
  it("GivenEveryStage_WhenTheBoardDrawsIt_ThenItHasALaneTintTextDotAndEdge", () => {
    for (const stage of Stage.options) {
      const tone = STAGE_TONES[stage];
      const name = token(tone);
      expect(tone.lane).toContain(`bg-${name}-tint`);
      expect(tone.dot).toBe(`bg-${name}`);
      expect(tone.edge).toContain(`var(--${name})`);
    }
  });

  it("GivenEveryStageToken_WhenEitherThemeIsOn_ThenItIsDefined", () => {
    for (const vars of themes())
      for (const stage of Stage.options) {
        const name = token(STAGE_TONES[stage]);
        expect(vars.has(name), name).toBe(true);
        expect(vars.has(`${name}-tint`), `${name}-tint`).toBe(true);
      }
    expect(CSS).toContain("--color-stage-ready-tint: var(--stage-ready-tint);");
  });

  it("GivenALaneHeader_WhenItSitsOnItsTint_ThenItsTextMeetsAA", () => {
    for (const vars of themes())
      for (const stage of Stage.options) {
        const name = token(STAGE_TONES[stage]);
        const ratio = contrast(vars.get(name)!, vars.get(`${name}-tint`)!);
        expect(ratio, `${name} on its tint`).toBeGreaterThanOrEqual(4.5);
      }
  });
});
