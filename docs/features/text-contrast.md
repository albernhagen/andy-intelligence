# Text contrast check

Every screen of the web app is checked for readable text (AI-1242): WCAG AA, 4.5:1 for body text and 3:1 for large text, in light and dark.

**How it works:** each screen's desktop case in `apps/web/e2e/coverage.spec.ts` takes its image, then runs axe-core's `color-contrast` rule only (`@axe-core/playwright`, pinned), switches the page to dark and runs it again. It adds no page load, about 1 s a screen. A violation fails the e2e run like any other assertion, naming the element, its colours and its ratio. Screenshots still never fail it (ADR-0176).

**How to use:** nothing to turn on. When it names an element, fix the colour token in `apps/web/src/index.css`, or drop the opacity that dims the text. If the fix needs a design change, add the element's selector to `EXCLUDED` in `apps/web/e2e/contrast.ts` with a comment naming its follow-up ticket.

**Managed projects:** the agent rules template asks a web app's screen specs to run the same rule in light and dark (ARCHITECTURE §8.1).

**Out of scope:** other axe rules, non-text contrast (borders, focus rings, icons) and phone widths.
