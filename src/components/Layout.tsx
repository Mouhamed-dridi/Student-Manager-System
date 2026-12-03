import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import ErrorBoundary from "@/components/ErrorBoundary";
import { ChevronDown, Menu } from "lucide-react";
import { Button } from "@/components/ui/button";
import MobileNavDrawer from "@/components/MobileNavDrawer";
import { Separator } from "@/components/ui/separator";
import {
  isSectionActive,
  isSectionExpanded,
  menuItems,
  toggleSectionOpen,
  type MenuKey,
} from "@/components/sectionMenu";
import { cn } from "@/lib/utils";
import DashboardPage from "@/pages/dashboard/DashboardPage";
import StudentsPage from "@/pages/students/StudentsPage";
import TeachersPage from "@/pages/teachers/TeachersPage";
import PayPage from "@/pages/pay/PayPage";
import PaymentHistoryPage from "@/pages/pay/PaymentHistoryPage";
import PaymentTrashPage from "@/pages/pay/PaymentTrashPage";
import AbsenceView from "@/pages/absence/AbsenceView";
import AbsenceBilletsView from "@/pages/absence/AbsenceBilletsView";
import AdminPlanificationMain from "@/pages/planification/AdminPlanificationMain";
import BranchesPage from "@/pages/branches/BranchesPage";
import PublicationsPage from "@/pages/publications/PublicationsPage";
import NewsCenterPage from "@/pages/publications/NewsCenterPage";
import EventsPage from "@/pages/events/EventsPage";
import EventHistoryPage from "@/pages/events/EventHistoryPage";
import type { AppEvent } from "@/lib/api";
import UserManagementPage from "@/pages/users/UserManagementPage";
import GeneralTrashPage from "@/pages/trash/GeneralTrashPage";
import SettingsPage from "@/pages/settings/SettingsPage";
import { BackupExportPage } from "@/pages/settings/BackupExportPage";
import UserAvatar from "@/components/UserAvatar";
import HeaderBackButton from "@/components/HeaderBackButton";
import LogoutButton from "@/components/LogoutButton";
import ExitGuard from "@/components/ExitGuard";
import ViewHistoryProvider from "@/hooks/ViewHistoryProvider";
import { useViewHistory } from "@/hooks/viewHistory";
import { clearSession } from "@/lib/session";
import { useAuthDisplayName } from "@/lib/authDisplay";
import { brandTitle, useBranding } from "@/lib/branding";
import { useI18n } from "@/lib/i18n";

function LayoutShell() {
  const { t } = useI18n();
  // Sections live in the in-app history stack instead of local state: that is
  // what the header's back arrow walks, and it keeps the sidebar highlight and
  // the rendered page in step with the stack.
  const { currentSection, pushSection } = useViewHistory();
  const active = currentSection.key as MenuKey;
  // Which collapsible sidebar sections are open, keyed by parent menu key.
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    pay: true,
  });
  // The event the "New Event" form is editing, or null to create a new one.
  // Lifted here because the sidebar swaps between the form and the history
  // page without a router change: Edit sets this, then jumps to the form.
  const [editingEvent, setEditingEvent] = useState<AppEvent | null>(null);
  // Confirmation shown on Event History after the form saves and redirects.
  const [eventNotice, setEventNotice] = useState<string | null>(null);
  // The mobile navigation drawer. Sections are state (not routes), so the
  // drawer closes from its own click handlers instead of a location effect.
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const navigate = useNavigate();
  const branding = useBranding();
  const displayName = useAuthDisplayName("Admin");

  useEffect(() => {
    if (!eventNotice) return;
    const timeout = window.setTimeout(() => setEventNotice(null), 4000);
    return () => window.clearTimeout(timeout);
  }, [eventNotice]);

  const handleSectionClick = (
    item: (typeof menuItems)[number],
    onNavigate?: () => void,
  ) => {
    const sectionActive = isSectionActive(item, active);
    setOpenSections((prev) => toggleSectionOpen(prev, item.key, sectionActive));
    if (!sectionActive) {
      pushSection(item.key, t(item.label));
      // Entering Events from elsewhere always starts a new event, not an edit.
      if (item.key === "events") setEditingEvent(null);
      onNavigate?.();
    }
  };

  const pages: Record<MenuKey, React.ReactNode> = {
    dashboard: <DashboardPage />,
    students: <StudentsPage />,
    teachers: <TeachersPage />,
    pay: <PayPage />,
    "pay-history": <PaymentHistoryPage />,
    "pay-trash": <PaymentTrashPage />,
    absence: <AbsenceView />,
    "absence-billets": <AbsenceBilletsView />,
    planification: <AdminPlanificationMain />,
    branches: <BranchesPage />,
    publications: <PublicationsPage />,
    "news-center": <NewsCenterPage />,
    events: (
      <EventsPage
        initialEvent={editingEvent}
        onSaved={(saved, wasUpdate) => {
          // Saving hands the admin straight to the history list, where the row
          // now appears, instead of leaving them on a cleared form.
          setEventNotice(
            t('"{title}" was {action}.', {
              title: saved.title,
              action: wasUpdate ? t("updated") : t("created"),
            }),
          );
          setEditingEvent(null);
          pushSection("event-history", t("Event History"));
        }}
        onClose={() => {
          setEditingEvent(null);
          pushSection("event-history", t("Event History"));
        }}
      />
    ),
    "event-history": (
      <EventHistoryPage
        notice={eventNotice}
        onEdit={(event) => {
          setEditingEvent(event);
          pushSection("events", t("New Event"));
        }}
      />
    ),
    users: <UserManagementPage />,
    trash: <GeneralTrashPage />,
    "backup-export": <BackupExportPage />,
    settings: <SettingsPage />,
  };

  const handleLogout = () => {
    clearSession();
    navigate("/login");
  };

  // Rendered twice (fixed sidebar on desktop, Sheet drawer on mobile).
  // `onNavigate` closes the drawer after a section is actually selected; a
  // click that only collapses an open parent keeps it open.
  const renderNav = (onNavigate?: () => void) => (
    <>
      {menuItems.map((item) => {
        if (item.children) {
          const sectionActive = isSectionActive(item, active);
          const expanded = isSectionExpanded(openSections, item, active);
          return (
            <div key={item.key}>
              <button
                onClick={() => handleSectionClick(item, onNavigate)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                  sectionActive
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
              >
                <item.icon className="h-4 w-4" />
                {t(item.label)}
                <ChevronDown
                  className={cn(
                    "ml-auto h-4 w-4 transition-transform",
                    expanded && "rotate-180",
                  )}
                />
              </button>
              {expanded && (
                <div className="mt-0.5 space-y-0.5">
                  {item.children.map((child) => (
                    <button
                      key={child.key}
                      onClick={() => {
                        pushSection(child.key, t(child.label));
                        onNavigate?.();
                      }}
                      className={cn(
                        "flex w-full items-center gap-3 rounded-md py-1.5 pr-3 pl-10 text-sm font-medium whitespace-nowrap transition-colors",
                        active === child.key
                          ? "bg-accent text-accent-foreground"
                          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                    >
                      {t(child.label)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        }
        return (
          <button
            key={item.key}
            onClick={() => {
              pushSection(item.key, t(item.label));
              onNavigate?.();
            }}
            className={cn(
              "flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
              active === item.key
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            <item.icon className="h-4 w-4" />
            {t(item.label)}
          </button>
        );
      })}
    </>
  );

  return (
    <div className="flex h-screen bg-background">
      {/* Sidebar — desktop only */}
      <aside className="hidden w-60 shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground lg:flex">
        <div className="flex min-h-14 flex-col justify-center px-4">
          <span className="truncate text-lg font-semibold leading-tight">
            {branding.systemName}
          </span>
          {branding.universityName && (
            <span className="truncate text-xs text-muted-foreground">
              {branding.universityName}
            </span>
          )}
        </div>
        <Separator />
        <nav className="flex-1 space-y-1 overflow-y-auto p-2">
          {renderNav()}
        </nav>
      </aside>

      <MobileNavDrawer
        open={mobileNavOpen}
        onOpenChange={setMobileNavOpen}
        systemName={branding.systemName}
        universityName={branding.universityName}
      >
        {renderNav(() => setMobileNavOpen(false))}
      </MobileNavDrawer>

      {/* Main area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top bar */}
        <header className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 sm:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              variant="ghost"
              size="icon-sm"
              className="lg:hidden"
              aria-label={t("Open navigation")}
              onClick={() => setMobileNavOpen(true)}
            >
              <Menu className="h-5 w-5" />
            </Button>
            <HeaderBackButton />
            <span className="truncate text-sm font-medium text-muted-foreground">
              {brandTitle(branding)}
            </span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 sm:gap-3">
            <UserAvatar name={displayName} fallback="A" />
            <span className="hidden max-w-40 truncate text-sm font-medium text-muted-foreground sm:inline">
              {displayName}
            </span>
            <LogoutButton onConfirm={handleLogout} />
          </div>
        </header>

        {/* Content */}
        <main className="w-full flex-1 overflow-auto p-4 sm:p-6">
          <ErrorBoundary key={active}>
            {pages[active]}
          </ErrorBoundary>
        </main>
      </div>

      <ExitGuard />
    </div>
  );
}

export default function Layout() {
  const { t } = useI18n();
  const resolveSection = (key: string) => {
    for (const item of menuItems) {
      if (item.key === key) return { key, label: t(item.label) };
      const child = item.children?.find((entry) => entry.key === key);
      if (child) return { key, label: t(child.label) };
    }
    return null;
  };
  // The dashboard is the floor of the back stack, so the arrow stays hidden
  // until the operator navigates away from it.
  return (
    <ViewHistoryProvider
      root={{ key: "dashboard", label: t("Dashboard") }}
      storageKey="ssm-active-section:operator"
      resolveSection={resolveSection}
    >
      <LayoutShell />
    </ViewHistoryProvider>
  );
}