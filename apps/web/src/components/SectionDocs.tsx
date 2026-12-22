import { useState } from "react";
import { Search } from "lucide-react";
import type { FeatureDoc, GlossaryGroup } from "@andy/contracts";
import { InlineMarkdown, Markdown, safeUrl } from "@/components/Markdown";
import { FoldButton, FoldableText, useFold } from "@/components/ReadingLayout";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { DOC_COPY } from "@/lib/product-pages";

/**
 * AI-1010: the Product page's Features and Glossary sections when each is backed by a folder.
 * Features: one row per feature doc (title, How it works, How to use), filtered by a typed word;
 * a doc not in the expected format is listed by file name, marked. Glossary: each group's title
 * and its terms with their meanings, in the glossary's order (a group with no terms: its intro). Repo text, through the safe
 * markdown renderer.
 */

/** Feature rows shown before Show all; a filter shows every match. */
const FOLD_FEATURES = 8;

/** True when `word` is in the feature's title, file name or text, any case. */
export function featureMatches(f: FeatureDoc, word: string): boolean {
  const w = word.trim().toLowerCase();
  if (!w) return true;
  return [f.title ?? "", f.name, f.howItWorks, f.howToUse].some((t) => t.toLowerCase().includes(w));
}

export function FeatureList({
  id,
  features,
  fileHref,
}: {
  id: string;
  features: readonly FeatureDoc[];
  fileHref: (path: string) => string;
}) {
  const [word, setWord] = useState("");
  const [open, toggle] = useFold(id);
  const matches = features.filter((f) => featureMatches(f, word));
  const filtering = word.trim() !== "";
  const shown = open || filtering ? matches : matches.slice(0, FOLD_FEATURES);
  return (
    <div className="space-y-2">
      <div className="relative">
        <Search
          className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          type="search"
          aria-label={DOC_COPY.featuresFilter}
          placeholder={DOC_COPY.featuresFilterHint}
          value={word}
          maxLength={100}
          onChange={(e) => setWord(e.target.value)}
          className="h-11 pl-7 text-base sm:h-8 sm:w-64 sm:text-sm"
        />
      </div>
      {matches.length === 0 ? (
        <p className="text-sm text-muted-foreground">{DOC_COPY.noFeatureMatch(word.trim())}</p>
      ) : (
        <ul
          className="divide-y divide-border rounded-md border border-border"
          aria-label="Features"
        >
          {shown.map((f) => (
            <FeatureRow key={f.path} feature={f} href={fileHref(f.path)} />
          ))}
        </ul>
      )}
      {!filtering && matches.length > FOLD_FEATURES && (
        <FoldButton open={open} onToggle={toggle} label={`Show all (${matches.length} rows)`} />
      )}
    </div>
  );
}

function FeatureRow({ feature: f, href }: { feature: FeatureDoc; href: string }) {
  const safe = safeUrl(href);
  const name = f.title ?? f.name;
  return (
    <li className="space-y-1 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {safe ? (
          <a
            href={safe}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-11 items-center font-medium underline-offset-2 hover:underline sm:min-h-8"
          >
            {name}
          </a>
        ) : (
          <span className="font-medium">{name}</span>
        )}
        {!f.wellFormed && (
          <Badge variant="attention" title={DOC_COPY.notFeatureFormatHint}>
            {DOC_COPY.notFeatureFormat}
          </Badge>
        )}
      </div>
      {f.howItWorks && <Labelled label={DOC_COPY.howItWorks} text={f.howItWorks} />}
      {f.howToUse && <Labelled label={DOC_COPY.howToUse} text={f.howToUse} />}
    </li>
  );
}

function Labelled({ label, text }: { label: string; text: string }) {
  return (
    <p className="text-muted-foreground">
      <span className="font-medium text-foreground">{label}: </span>
      <InlineMarkdown>{text}</InlineMarkdown>
    </p>
  );
}

export function GlossaryList({ id, groups }: { id: string; groups: readonly GlossaryGroup[] }) {
  return (
    <FoldableText id={id}>
      <div className="space-y-4">
        {groups.map((g) => (
          <div key={g.path} className="space-y-1">
            <h4 className="heading-group">{g.title}</h4>
            {/* Intros mostly hold notes for maintainers; shown only where a group has no terms. */}
            {g.terms.length === 0 && g.intro && (
              <div className="text-sm text-muted-foreground">
                <Markdown>{g.intro}</Markdown>
              </div>
            )}
            <dl className="space-y-1 text-sm" aria-label={g.title}>
              {g.terms.map((t) => (
                <div key={t.path}>
                  <dt className="font-medium">{t.term}</dt>
                  <dd className="text-muted-foreground">
                    <Markdown>{t.meaning}</Markdown>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
    </FoldableText>
  );
}
