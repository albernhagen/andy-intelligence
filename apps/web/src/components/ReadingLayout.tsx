import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { List } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The reading layout (AI-739; AI-765 design, "Layout and buttons"): every content-heavy page uses
 * it, so they read and act the same way. A 168 px outline on the left that stays in view, lists
 * every section with its marks and highlights the one on screen; the text column capped at 760 px.
 * Below `lg` the outline sits behind a Sections button. Each section has its own URL (`#id`).
 * Sections are `DocSection`s; long text folds with `FoldableText`, long lists with `useFold`.
 */

export interface OutlineGroup {
  /** "Brief"; omit for a plain list. */
  label?: string;
  items: readonly OutlineItem[];
}

export interface OutlineItem {
  /** The section's element id, linked as `#id`. */
  id: string;
  label: string;
  /** A short mark after the label: "Empty". */
  mark?: string;
}

export function ReadingLayout({
  outline,
  children,
}: {
  outline: readonly OutlineGroup[];
  children: ReactNode;
}) {
  const ids = outline.flatMap((g) => g.items.map((i) => i.id));
  // Scroll to the named section first, so the highlight's first measure sees where it landed.
  useScrollToNamedSection(ids);
  const onScreen = useSectionOnScreen(ids);
  return (
    <div className="lg:grid lg:grid-cols-[10.5rem_minmax(0,47.5rem)] lg:gap-8">
      <nav
        aria-label="Sections"
        className="hidden lg:sticky lg:top-4 lg:block lg:self-start"
        data-outline
      >
        {outline.map((g, i) => (
          <div key={g.label ?? i} className="mb-3">
            {g.label && <p className="heading-group px-2 pb-1">{g.label}</p>}
            <ul className="space-y-0.5">
              {g.items.map((item) => (
                <li key={item.id}>
                  <a
                    href={`#${item.id}`}
                    {...(item.mark && { "aria-label": `${item.label}, ${item.mark}` })}
                    aria-current={item.id === onScreen ? "location" : undefined}
                    className={cn(
                      "flex h-8 items-center gap-2 rounded-md px-2 text-sm",
                      "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      item.id === onScreen
                        ? "bg-selected font-medium text-foreground"
                        : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                    )}
                  >
                    <span className="truncate">{item.label}</span>
                    {item.mark && <span className="ml-auto text-xs">{item.mark}</span>}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="min-w-0 space-y-8">
        <SectionsMenu outline={outline} />
        {children}
      </div>
    </div>
  );
}

/** Below `lg`: the outline behind one button, so the column keeps the full width. */
function SectionsMenu({ outline }: { outline: readonly OutlineGroup[] }) {
  return (
    <div className="lg:hidden">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size="sm" className="h-11 sm:h-8">
            <List aria-hidden className="size-4" />
            Sections
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {outline.map((g, i) => (
            <div key={g.label ?? i}>
              {g.label && <DropdownMenuLabel>{g.label}</DropdownMenuLabel>}
              {g.items.map((item) => (
                <DropdownMenuItem
                  key={item.id}
                  className="min-h-11 sm:min-h-8"
                  onSelect={() => {
                    window.location.hash = item.id;
                  }}
                >
                  {item.label}
                  {item.mark && (
                    <span className="ml-auto pl-3 text-xs text-muted-foreground">{item.mark}</span>
                  )}
                </DropdownMenuItem>
              ))}
            </div>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * A link to a section (`/p/ai/product#features`) opens there: the sections render only once the
 * read lands, after the browser looked for the anchor, so scroll to it once they exist.
 */
function useScrollToNamedSection(ids: readonly string[]) {
  const key = ids.join(" ");
  useEffect(() => {
    const named = decodeURIComponent(window.location.hash.slice(1));
    if (named && key.split(" ").includes(named)) document.getElementById(named)?.scrollIntoView();
  }, [key]);
}

/**
 * The section being read, for the outline's highlight: the last one whose top has passed the
 * upper fifth of the view. Near the page's end the later sections can't reach that line, so the
 * one the URL names wins while it is on screen and the scroll room left can't lift it there.
 */
function useSectionOnScreen(ids: readonly string[]): string | null {
  const [onScreen, setOnScreen] = useState<string | null>(ids[0] ?? null);
  const key = ids.join(" ");
  useEffect(() => {
    const list = key.split(" ").filter(Boolean);
    let frame = 0;
    const update = () => {
      frame = 0;
      const line = window.innerHeight / 5;
      let current = list[0] ?? null;
      for (const id of list) {
        const top = document.getElementById(id)?.getBoundingClientRect().top;
        if (top !== undefined && top <= line) current = id;
      }
      // Scroll room left below: a named section still on screen that this room can't lift to the
      // line is as far up as it goes, so it wins (not only at the exact end: late content below
      // can add a few pixels of room without moving anything).
      const room = document.documentElement.scrollHeight - window.innerHeight - window.scrollY;
      const named = decodeURIComponent(window.location.hash.slice(1));
      const namedTop = list.includes(named)
        ? document.getElementById(named)?.getBoundingClientRect().top
        : undefined;
      if (
        namedTop !== undefined &&
        namedTop >= 0 &&
        namedTop < window.innerHeight &&
        namedTop - room > line
      )
        current = named;
      setOnScreen(current);
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("hashchange", schedule);
    // Sections that finish rendering after the first pass (markdown, late reads) move the others
    // without a scroll event; re-measure when the page's size changes, so the highlight follows.
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    resized?.observe(document.body);
    return () => {
      resized?.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("hashchange", schedule);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [key]);
  return onScreen;
}

/**
 * One section of a reading page: its heading with the section's actions at the right end (small
 * outline buttons), a meta line (its file, when it last changed), then its body.
 */
export function DocSection({
  id,
  title,
  meta,
  actions,
  children,
}: {
  id: string;
  title: string;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-16 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 id={`${id}-title`} className="heading-section">
          {title}
        </h3>
        {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {meta && <p className="text-xs text-muted-foreground">{meta}</p>}
      {children}
    </section>
  );
}

/**
 * Whether a foldable block is open, remembered in this browser per `id` (AI-765 "Layout and
 * buttons": the choice is remembered).
 */
export function useFold(id: string): [boolean, () => void] {
  const storageKey = `andy.fold.${id}`;
  const [open, setOpen] = useState(() => readOpen(storageKey));
  const toggle = () => {
    setOpen(!open);
    writeOpen(storageKey, !open);
  };
  return [open, toggle];
}

/** "Show all (34 rows)" or "Show less", under the folded block. */
export function FoldButton({
  open,
  onToggle,
  label,
}: {
  open: boolean;
  onToggle: () => void;
  /** What "Show all" says: "Show all (34 rows)". */
  label: string;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="mt-1 h-11 px-2 text-muted-foreground sm:h-8"
      aria-expanded={open}
      onClick={onToggle}
    >
      {open ? "Show less" : label}
    </Button>
  );
}

/**
 * Long text folds: past the clip height it shows its start and Show all. It decides from the
 * rendered height, not the source, so the button always changes what shows. While folded the
 * block is `inert`: nothing hidden under the clip takes focus.
 */
export function FoldableText({ id, children }: { id: string; children: ReactNode }) {
  const [open, toggle] = useFold(id);
  const box = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (el) setOverflows(el.scrollHeight > FOLD_HEIGHT_PX + 1);
  }, [children]);
  const folded = overflows && !open;
  return (
    <div>
      <div
        ref={box}
        inert={folded}
        className={cn(
          folded &&
            "max-h-72 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]",
        )}
      >
        {children}
      </div>
      {overflows && <FoldButton open={open} onToggle={toggle} label="Show all" />}
    </div>
  );
}

/** `max-h-72`: about 12 lines of 13 px body text. */
const FOLD_HEIGHT_PX = 288;

function readOpen(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "open";
  } catch {
    return false;
  }
}

function writeOpen(key: string, open: boolean) {
  try {
    if (open) window.localStorage.setItem(key, "open");
    else window.localStorage.removeItem(key);
  } catch {
    // Storage off: the choice lasts until the page reloads.
  }
}
