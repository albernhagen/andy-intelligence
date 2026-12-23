import {
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useState,
  type ReactNode,
} from "react";
import { ProjectKeysProvider } from "@/components/TicketKey";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { Check, ChevronDown, ChevronsUpDown, Ellipsis, Layers, Plus, Settings } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PhonePauseButton } from "@/components/DispatchControls";
import { BlockingBanner } from "@/components/BlockingBanner";
import { LiveUpdatesBanner } from "@/components/LiveUpdatesBanner";
import { NewVersionBanner } from "@/components/NewVersionBanner";
import { QuotaBanner } from "@/components/QuotaBanner";
import { QuotaGauge, QuotaMeters } from "@/components/QuotaGauge";
import { Kbd } from "@/components/ui/kbd";
import { useWaitingCounts, waitingLabel } from "@/components/useWaitingCounts";
import { useProjects } from "@/lib/queries";
import { useBaselineConfig } from "@/lib/baseline-queries";
import { tabTitle, waitingInScope } from "@/lib/tab-title";
import {
  ALL,
  loadScope,
  saveScope,
  scopeFromPath,
  scopeKey,
  scopePath,
  projectSettingsPath,
  sectionFromPath,
  type Scope,
  type Section,
} from "@/lib/scope";
import { destinations, settingsLinks, type NavItem } from "@/lib/shell-routes";
import {
  PROJECT_SETTINGS_SECTIONS,
  deviationLabel,
  projectSettingsSection,
} from "@/lib/project-settings-sections";
import { THEMES, useTheme, type Theme } from "@/lib/theme";
import { useIsPhone } from "@/lib/use-phone";
import { KeyboardShortcuts } from "@/components/KeyboardShortcuts";
import { KeyTile, ProjectMark } from "@/components/ProjectMark";
import { cn } from "@/lib/utils";
import { LogoMark } from "@/components/Logo";
import { WriteProgress } from "@/components/WriteProgress";
import { NewButton, NewDialog } from "@/components/NewDialog";
import { ChatButton, PageChat, useChatPage } from "@/components/ChatDrawer";

/** Extra header controls from outside the router (the signed-in App adds Sign out). */
export const HeaderEndContext = createContext<ReactNode>(null);

/**
 * The one layout for every screen (design.md). Desktop: a left sidebar with the project picker,
 * New ticket, the five destinations (AI-775), the settings pages (AI-528), the quota and the
 * command palette (AI-370). Phone: a header with New ticket and the menu, and a bottom bar with the
 * same five destinations (AI-173, AI-775). The scope comes from the URL; screens
 * outside a scope (settings) show the remembered one.
 */
/** The shell, with the project keys free text may link as tickets (AI-475). */
export function AppShell() {
  return (
    <ProjectKeysProvider>
      <ShellLayout />
    </ProjectKeysProvider>
  );
}

function ShellLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const urlScope = scopeFromPath(pathname);
  const scope = urlScope ?? loadScope();
  const section = sectionFromPath(pathname);

  useEffect(() => {
    const seen = scopeFromPath(pathname);
    if (seen) saveScope(seen);
  }, [pathname]);

  const phone = useIsPhone();
  const headerEnd = useContext(HeaderEndContext);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // The New dialog (AI-632).
  const [newOpen, setNewOpen] = useState(false);
  const openNew = () => {
    // A shortcut pressed while it is open must not restart it mid-flow (PR 693 review).
    if (newOpen) return;
    setNewOpen(true);
  };
  const openNewTicket = openNew;
  const [phoneChatOpen, setPhoneChatOpen] = useState(false);
  const links = destinations(scope, section);
  const settings = settingsLinks(scope, pathname);
  const shortcuts = (
    <>
      <TabTitle scope={scope} pathname={pathname} />
      <KeyboardShortcuts
        scope={scope}
        section={section}
        paletteOpen={paletteOpen}
        setPaletteOpen={setPaletteOpen}
        openNew={openNew}
      />
      <NewDialog open={newOpen} onOpenChange={setNewOpen} scope={scope} />
    </>
  );

  if (phone)
    return (
      <div className="min-h-screen">
        {/* Safe-area insets keep the header clear of the iPhone status bar when installed. */}
        <header className="flex h-[calc(3rem+env(safe-area-inset-top))] items-center gap-2 border-b border-border px-3 pt-[env(safe-area-inset-top)]">
          <LogoMark label="andy-intelligence" />
          <ProjectPicker scope={scope} section={section ?? "inbox"} />
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <QuotaGauge />
            <PhonePauseButton scope={scope} />
            <NeedsYouCount />
            <PhoneNewTicket onClick={openNewTicket} />
            <PhoneMenu
              settings={settings}
              headerEnd={headerEnd}
              onChat={() => setPhoneChatOpen(true)}
            />
          </div>
        </header>
        <PageChat open={phoneChatOpen} onClose={() => setPhoneChatOpen(false)} />
        <WriteProgress />
        <NewVersionBanner />
        <LiveUpdatesBanner scope={scope} />
        <BlockingBanner />
        <QuotaBanner />
        <main className="px-4 py-4 pb-[calc(5rem+env(safe-area-inset-bottom))]">
          <Outlet />
        </main>
        <PhoneNav links={links} />
        {shortcuts}
      </div>
    );

  return (
    <div className="flex min-h-screen">
      <Sidebar
        scope={scope}
        section={section}
        pathname={pathname}
        links={links}
        settings={settings}
        headerEnd={headerEnd}
        openPalette={() => setPaletteOpen(true)}
        openNewTicket={openNewTicket}
      />
      <div className="min-w-0 flex-1">
        <WriteProgress />
        <NewVersionBanner />
        <LiveUpdatesBanner scope={scope} />
        <BlockingBanner />
        <QuotaBanner />
        <main className="px-4 py-4 sm:px-6">
          <Outlet />
        </main>
      </div>
      {shortcuts}
    </div>
  );
}

/**
 * The browser tab names the page and scope, led by the Needs-you count in that scope (AI-553), so
 * open tabs tell apart and a waiting item shows without opening one. The same count as the inbox
 * badge, so it moves with live updates.
 */
function TabTitle(props: { scope: Scope; pathname: string }) {
  const waiting = waitingInScope(useWaitingCounts(), props.scope);
  const title = tabTitle(props.pathname, waiting);
  useEffect(() => {
    document.title = title;
  }, [title]);
  return null;
}

/** A settings screen: the sidebar's Settings group opens on one (AI-528). */
const isSettingsPath = (pathname: string) =>
  /^\/settings\//.test(pathname) || /^\/p\/[^/]+\/settings\/?$/.test(pathname);

/**
 * The desktop sidebar (AI-370; mockup `screen-shell.png`). Plain links and buttons in reading
 * order, so Tab walks it top to bottom and Enter opens; the current page is `aria-current`.
 */
function Sidebar(props: {
  scope: Scope;
  section: Section | null;
  pathname: string;
  links: NavItem[];
  settings: NavItem[];
  headerEnd: ReactNode;
  openPalette: () => void;
  openNewTicket: () => void;
}) {
  const { scope, section, pathname, links, settings, headerEnd, openPalette, openNewTicket } =
    props;
  const counts = useWaitingCounts();
  const inboxCount = waitingInScope(counts, scope);
  return (
    <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col overflow-y-auto border-r border-border bg-muted px-2 py-3">
      {/* AI-862: no brand row; the picker names the project once, with its mark. */}
      <ProjectPicker scope={scope} section={section ?? "inbox"} wide />
      <div className="mx-2 mt-2 flex items-center gap-1">
        <NewButton className="flex-1" onClick={openNewTicket} />
        <ChatButton />
      </div>
      <nav aria-label="Main" aria-busy={!counts} className="mt-2 flex flex-col gap-0.5">
        {links.map((l) => (
          <SideLink key={l.label} item={l} count={l.label === "Inbox" ? inboxCount : null} />
        ))}
      </nav>
      <SettingsGroup scope={scope} pathname={pathname} settings={settings} />
      <div className="mt-auto space-y-3 px-2 pt-6">
        <QuotaMeters />
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={openPalette}
            aria-keyshortcuts="Meta+K Control+K"
            className="-ml-2 flex h-8 flex-1 items-center justify-between gap-2 rounded-md px-2 text-xs text-muted-foreground hover:bg-raised hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span className="whitespace-nowrap">Search and commands</span>
            <Kbd>⌘K</Kbd>
          </button>
          <PreferencesMenu headerEnd={headerEnd} />
        </div>
      </div>
    </aside>
  );
}

const SETTINGS_OPEN_KEY = "andy.sidebar.settingsOpen";

/** Whether the Settings group was left open; open when nothing (or blocked storage) says. */
function loadSettingsOpen(): boolean {
  try {
    return window.localStorage.getItem(SETTINGS_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

function saveSettingsOpen(open: boolean): void {
  try {
    window.localStorage.setItem(SETTINGS_OPEN_KEY, open ? "1" : "0");
  } catch {
    // Not remembering is fine; the group just opens next time.
  }
}

/**
 * The settings pages, on every screen (AI-528): this project's settings sections, each a deep
 * link by hash, then the pages for all projects. Collapsible; it opens on a settings screen and
 * otherwise stays as Andy left it.
 */
function SettingsGroup(props: { scope: Scope; pathname: string; settings: NavItem[] }) {
  const { scope, pathname, settings } = props;
  const hash = useRouterState({ select: (s) => s.location.hash });
  const onSettings = isSettingsPath(pathname);
  const [open, setOpen] = useState(loadSettingsOpen);
  const listId = useId();
  useEffect(() => {
    if (onSettings) setOpen(true);
  }, [onSettings, pathname]);
  const toggle = () => {
    setOpen(!open);
    saveSettingsOpen(!open);
  };
  const projectId = scope.kind === "project" ? scope.projectId : null;
  const onProjectSettings =
    projectId !== null && pathname.replace(/\/$/, "") === projectSettingsPath(projectId);
  const currentSection = onProjectSettings ? projectSettingsSection(hash) : null;
  // AI-586: Baseline shows how many items deviate from the baseline.
  const deviations = useBaselineConfig(projectId ?? "", projectId !== null && open).data
    ?.deviations;
  const global = settings.filter((l) => l.to.startsWith("/settings/"));
  return (
    // AI-862: a rule sets Settings apart from the main links; its links sit nested under it.
    <nav aria-label="Settings" className="mt-3 flex flex-col gap-0.5 border-t border-border pt-3">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={toggle}
        className="flex h-8 items-center gap-2 rounded-md px-2 text-sm font-medium text-muted-foreground hover:bg-raised hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <Settings aria-hidden className="size-4" />
        <span className="flex-1 text-left">Settings</span>
        <ChevronDown
          aria-hidden
          className={cn("size-3.5 transition-transform", !open && "-rotate-90")}
        />
      </button>
      {open && (
        <div id={listId} className="ml-4 flex flex-col gap-0.5 border-l border-border pl-2">
          {projectId && (
            <>
              <SubGroupLabel first>This project</SubGroupLabel>
              {PROJECT_SETTINGS_SECTIONS.map((s) => (
                <SideLink
                  key={s.id}
                  item={{
                    label: s.title,
                    to: projectSettingsPath(projectId),
                    current: s.id === currentSection,
                  }}
                  hash={s.id}
                  nested
                  {...(s.id === "baseline" && deviations
                    ? { count: deviations, countLabel: deviationLabel(deviations) }
                    : {})}
                />
              ))}
              <SubGroupLabel>All projects</SubGroupLabel>
            </>
          )}
          {global.map((l) => (
            <SideLink key={l.to} item={l} nested />
          ))}
        </div>
      )}
    </nav>
  );
}

/**
 * A heading inside the Settings group: whose settings the links below are. Sentence case in the
 * body colour so it reads as a heading, not as faint small caps (AI-862).
 */
function SubGroupLabel({ children, first }: { children: ReactNode; first?: boolean }) {
  return (
    <p className={cn("heading-group truncate px-2 pb-0.5", first ? "pt-1" : "pt-3")}>{children}</p>
  );
}

/** A sidebar row: label, and a Needs-you count when there is one. */
function SideLink({
  item,
  count,
  countLabel,
  mark,
  hash,
  nested,
}: {
  item: NavItem;
  /** A settings link under a group heading: a shorter, smaller row (AI-862). */
  nested?: boolean;
  /** A section on the page (AI-528: project settings), so the link opens it. */
  hash?: string;
  count?: number | null;
  /** What `count` counts, for screen readers; default: waiting. */
  countLabel?: string;
  /** A project's mark before its name (AI-393). */
  mark?: ReactNode;
}) {
  return (
    <Link
      to={item.to}
      // Cast: the router reads an undefined hash or option as none; only its types refuse undefined.
      hash={hash as string}
      // The router marks a link current on its path alone; a section link is current only on its
      // own hash, so every section isn't marked at once (AI-528).
      activeOptions={(hash ? { includeHash: true } : undefined) as { includeHash: true }}
      aria-current={item.current ? "page" : undefined}
      aria-label={count ? `${item.label} ${countLabel ?? waitingLabel(count)}` : undefined}
      className={cn(
        "flex items-center justify-between gap-2 rounded-md px-2 text-muted-foreground hover:bg-raised hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
        nested ? "h-7 text-sm" : "h-8 text-sm font-medium",
        // The current page in the selected state with its accent edge (AI-936).
        item.current &&
          "bg-selected text-selected-foreground shadow-[inset_2px_0_0_var(--selected-edge)] hover:bg-selected hover:text-selected-foreground",
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        {mark}
        <span className="truncate">{item.label}</span>
      </span>
      {!!count && (
        <span aria-hidden className="text-xs font-medium text-attention tabular-nums">
          {count}
        </span>
      )}
    </Link>
  );
}

/**
 * Phone navigation (AI-775): the same five destinations as the sidebar, in a bottom bar in thumb
 * reach with 44px targets. Below the ticket panel (z-30), so a panel opened full-screen covers it
 * until closed.
 */
function PhoneNav({ links }: { links: NavItem[] }) {
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-20 flex border-t border-border bg-raised px-1 pb-[env(safe-area-inset-bottom)]"
    >
      {links.map(({ label, to, current, icon: Icon }) => (
        <Link
          key={label}
          to={to}
          aria-current={current ? "page" : undefined}
          className={cn(
            "flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-2xs",
            current ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {Icon && <Icon aria-hidden className="size-5" />}
          <span className="max-w-full truncate">{label}</span>
        </Link>
      ))}
    </nav>
  );
}

const PHONE_HEADER_BUTTON =
  "inline-flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring";

/** New on a phone (AI-632, AI-775, AI-916): the + in the header, as the bottom bar holds the five. */
function PhoneNewTicket({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="New"
      className={cn(PHONE_HEADER_BUTTON, "text-primary")}
    >
      <Plus aria-hidden className="size-5" />
    </button>
  );
}

/**
 * The phone's menu (AI-775): Chat in a project (AI-645; the header has no room for its button),
 * the settings pages, the theme and Sign out.
 */
function PhoneMenu({
  settings,
  headerEnd,
  onChat,
}: {
  settings: NavItem[];
  headerEnd: ReactNode;
  onChat: () => void;
}) {
  const navigate = useNavigate();
  const chat = useChatPage() !== null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Menu"
        className={cn(
          PHONE_HEADER_BUTTON,
          settings.some((l) => l.current) ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <Ellipsis aria-hidden className="size-5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {chat && (
          <DropdownMenuItem className="min-h-11" onSelect={onChat}>
            Chat
          </DropdownMenuItem>
        )}
        {settings.map((l) => (
          <DropdownMenuItem
            key={l.label}
            className="min-h-11"
            aria-current={l.current ? "page" : undefined}
            onSelect={() => void navigate({ to: l.to })}
          >
            {l.label}
          </DropdownMenuItem>
        ))}
        <ThemeItems className="min-h-11" />
        <SignOutItem headerEnd={headerEnd} className="min-h-11" />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Desktop: the theme and Sign out, at the sidebar's foot (AI-370). The settings pages are in the
 * sidebar's Settings group (AI-528), so this menu doesn't list them again.
 */
function PreferencesMenu({ headerEnd }: { headerEnd: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Theme and sign out"
          className="text-muted-foreground"
        >
          <Settings aria-hidden className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start">
        <ThemeItems first />
        <SignOutItem headerEnd={headerEnd} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The theme switch (ADR-0151): system, light or dark; applied at once and remembered here. */
function ThemeItems({ className, first }: { className?: string; first?: boolean }) {
  const [theme, setTheme] = useTheme();
  return (
    <>
      {!first && <DropdownMenuSeparator />}
      <DropdownMenuLabel>Theme</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        aria-label="Theme"
        value={theme}
        onValueChange={(v) => setTheme(v as Theme)}
      >
        {THEMES.map((t) => (
          <DropdownMenuRadioItem key={t.value} value={t.value} className={className}>
            {t.label}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  );
}

/** The signed-in app's Sign out (HeaderEndContext), as the last menu item. */
function SignOutItem({ headerEnd, className }: { headerEnd: ReactNode; className?: string }) {
  if (!isValidElement(headerEnd)) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem asChild className={cn("w-full justify-start", className)}>
        {headerEnd}
      </DropdownMenuItem>
    </>
  );
}

/**
 * The one project picker (AI-630): top of the desktop sidebar, in the phone header. Each project
 * with its Needs-you count, All projects, Add project. Picking one keeps the current screen.
 */
function ProjectPicker(props: { scope: Scope; section: Section; wide?: boolean }) {
  const { scope, section, wide } = props;
  const projects = useProjects();
  const navigate = useNavigate();
  const counts = useWaitingCounts();
  const current =
    scope.kind === "project" ? projects.data?.find((p) => p.id === scope.projectId) : undefined;
  const go = (to: Scope) => void navigate({ to: scopePath(to, section) });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn(
            "h-11 gap-2 px-2 font-medium sm:h-8",
            wide ? "w-full justify-start hover:bg-raised" : "-ml-2",
          )}
        >
          {scope.kind === "all" ? (
            <>
              <Layers aria-hidden className="size-4 text-muted-foreground" />
              All projects
            </>
          ) : (
            <>
              {current ? (
                <ProjectMark project={current} />
              ) : (
                <KeyTile projectKey={scope.projectId.toUpperCase()} />
              )}{" "}
              <span className={cn("truncate max-sm:sr-only", !wide && "max-w-48")}>
                {current?.name ?? scope.projectId}
              </span>
            </>
          )}
          <ChevronsUpDown
            aria-hidden
            className={cn("size-3.5 text-muted-foreground", wide && "ml-auto")}
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Projects</DropdownMenuLabel>
        {projects.data?.map((p) => {
          const to: Scope = { kind: "project", projectId: p.id };
          return (
            <PickerItem
              key={p.id}
              selected={scopeKey(scope) === scopeKey(to)}
              waiting={counts?.byProject.get(p.id) ?? 0}
              onSelect={() => go(to)}
            >
              <ProjectMark project={p} /> <span className="truncate">{p.name}</span>
            </PickerItem>
          );
        })}
        {projects.data?.length === 0 && (
          <p className="px-2 py-1 text-xs text-muted-foreground">No projects yet.</p>
        )}
        <DropdownMenuSeparator />
        <PickerItem
          selected={scope.kind === "all"}
          waiting={counts?.total ?? 0}
          onSelect={() => go(ALL)}
        >
          <Layers aria-hidden className="size-4 text-muted-foreground" />
          All projects
        </PickerItem>
        <DropdownMenuItem onSelect={() => void navigate({ to: "/projects/new" })}>
          <Plus aria-hidden className="size-4 text-muted-foreground" />
          Add project
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PickerItem(props: {
  selected: boolean;
  waiting: number;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenuItem onSelect={props.onSelect} aria-current={props.selected ? "true" : undefined}>
      {props.children}
      <span className="ml-auto flex items-center gap-2 pl-4">
        {props.waiting > 0 && (
          <Badge variant="attention" aria-label={waitingLabel(props.waiting)}>
            {props.waiting}
          </Badge>
        )}
        <Check aria-hidden className={cn("size-4", !props.selected && "invisible")} />
      </span>
    </DropdownMenuItem>
  );
}

/** A project's key, e.g. "AI": the tenant mark beside its name. */
/**
 * What waits on Andy across every project: one per inbox card (AI-347), plus waiting drafts and
 * plans (AI-478); opens that inbox.
 */
function NeedsYouCount() {
  const total = useWaitingCounts()?.total ?? null;
  return (
    <Link
      to={scopePath(ALL, "inbox")}
      title={total === null ? undefined : waitingLabel(total)}
      className={cn(
        "inline-flex h-11 items-center gap-1.5 whitespace-nowrap sm:h-7 rounded-md px-2 text-xs font-medium tabular-nums",
        total ? "bg-attention/20 text-attention" : "text-muted-foreground hover:bg-muted",
      )}
    >
      {/* On a phone only the count shows; the header has no room for the label (AI-775). */}
      <span className="max-sm:sr-only">Needs you</span> <span>{total ?? "–"}</span>
    </Link>
  );
}
