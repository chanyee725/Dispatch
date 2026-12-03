// The app shell: the sidebar (project folders, models, settings, theme) and the 세션 보드 beside it, with
// the agent live panel, dialogs and toasts over them. The address picks the board's tab and scope
// (`#board…`, projectNav.ts).
import { lazy, Suspense, useCallback, useState } from 'react';
import { flushSync } from 'react-dom';
import { toast } from 'sonner';
import { projectTransport, type Selection } from './lib/projectTransport';
import { ProjectScopeContext } from './root/ProjectScope';
import { useServiceProjects } from './root/useServiceProjects';
import { cancelDialogs } from './appDialog';
import { useProjectList } from './dispatch/useProjectList';
import { resetState } from './dispatch/store';
import { clearIssueTarget } from './live/issueStore';
import { Sidebar } from './Sidebar';
import { SidebarInset, SidebarProvider } from './components/ui/sidebar';
import { ActivityAlerts } from './activity/ActivityAlerts';
import { clearLiveTarget, getLiveTarget, openAgentLive } from './live/store';
import type { NotificationOffer } from '../../shared/dispatch/notification.ts';
import { AgentLiveHost } from './live/AgentLivePanel';
import { Toaster } from './components/ui/sonner';
import type { BoardExtra, BoardSection, Section } from './projectNav';
import { LazyBoundary } from './LazyBoundary';
import { useTheme } from './theme';
import { AppDialogHost } from './AppDialogHost';
import { useNarrow } from './root/useNarrow';
import { ProjectHistory } from './root/ProjectHistory';
import { useShellShortcuts } from './root/useShortcuts';
import { useStartup } from './root/useStartup';
import { useWorkspaceEvents } from './root/useWorkspaceEvents';
import { historyOwner, initialBoard, replaceProjectHash, setBoardHash, withoutProjectScope } from './root/hashRoute';
// The 세션 보드 (#731) loads on its own, so the shell paints first.
const SessionBoard = lazy(() => import('./dispatch/SessionBoard'));

export function App() {
  const [theme, , themePref, setThemePref, systemTheme] = useTheme();
  const narrow = useNarrow();
  const [navOpen, setNavOpen] = useState(false);
  // The one project this server belongs to (#778): its folder name, shown top-left.
  const [projectName, setProjectName] = useState<string | null>(null);
  const [section, setSection] = useState<Section>(() => {
    const b = initialBoard();
    return { kind: 'board', tab: b?.tab ?? 'sessions' };
  });
  // 상시 화면 / 설정 asked for by a board address (#board=tv, #board=settings); the board handles it once.
  const [boardExtra, setBoardExtra] = useState<BoardExtra | null>(() => initialBoard()?.extra ?? null);
  // A session to open on the board, from a toast (`n` makes each request new).
  const [boardOpen, setBoardOpen] = useState<{ id: string; n: number } | null>(null);

  const [scope, setScope] = useState(projectTransport.scope);
  const projectList = useProjectList(scope);
  const owner = historyOwner(scope);
  const selectedPort = scope.remote ? Number(new URL(scope.remote.origin).port) : null;
  const selectProject = useCallback(({ remote }: Selection) => {
    const active = projectTransport.scope().remote;
    if (active?.origin === remote?.origin && active?.target.instanceId === remote?.target.instanceId &&
        active?.source.instanceId === remote?.source.instanceId) return;
    flushSync(() => {
      const next = projectTransport.activate(remote);
      setScope(next);
      replaceProjectHash(withoutProjectScope(window.location.hash, { folder: true, agent: true }), historyOwner(next));
      resetState();
      cancelDialogs();
      clearLiveTarget();
      clearIssueTarget();
      toast.dismiss();
      setBoardOpen(null);
      setBoardExtra(null);
      setSection(s => ({ kind: 'board', tab: s.tab }));
    });
  }, []);
  const origin = window.location.origin;
  const services = useServiceProjects(origin, selectProject);

  useStartup(setProjectName);

  const showSection = useCallback(
    (s: BoardSection) => {
      if (scope.signal.aborted) return;
      setSection(s);
      setBoardHash(s, owner, getLiveTarget());
      if (narrow) setNavOpen(false);
    },
    [narrow, owner, scope],
  );
  const showBoard = useCallback(() => showSection({ kind: 'board', tab: 'sessions' }), [showSection]);
  useShellShortcuts(showBoard);
  // 세션 열기 on a toast: the board (keeping its tab and scope) opens with that session.
  const openBoardSession = useCallback(
    (id: string, offer: NotificationOffer) => {
      if (offer.question) openAgentLive(id, { from: 'board', chat: { requestId: offer.requestId } });
      else setBoardOpen({ id, n: Date.now() });
      if (narrow) setNavOpen(false);
    },
    [narrow],
  );
  // The board's own header (tabs, scope) moves within the board.
  const routeBoard = useCallback((tab: BoardSection['tab'], folder: string | null | undefined) => showSection({ kind: 'board', tab, folder }), [showSection]);
  const extraDone = useCallback(() => {
    if (scope.signal.aborted) return;
    setBoardExtra(null);
    // Drop `#board=tv` / `=settings` from the address so a reload does not open it again.
    setBoardHash(section, owner, getLiveTarget(), true);
  }, [owner, scope, section]);
  const dark = theme === 'dark';
  return (
    <ProjectScopeContext.Provider value={scope}>
      <ProjectHistory scope={scope} projectList={projectList} setSection={setSection} setBoardExtra={setBoardExtra} />
      <SidebarProvider openMobile={navOpen} onOpenMobileChange={setNavOpen}>
        <Sidebar project={projectName} origin={origin} services={services} selectedPort={selectedPort} section={section} onSection={showSection} themePref={themePref} onThemePref={setThemePref} systemTheme={systemTheme} />
        <ProjectOverlays key={scope.generation} onSession={openBoardSession} />
        <Toaster dark={dark} />
        <SidebarInset>
          <LazyBoundary key={scope.generation}>
            <Suspense fallback={<p className="p-6 text-sm text-muted-foreground">불러오는 중이에요…</p>}>
              <SessionBoard projectList={projectList} tab={section.tab} folder={section.folder} onRoute={routeBoard} openRequest={boardOpen} extra={boardExtra} onExtraDone={extraDone} narrow={narrow} />
            </Suspense>
          </LazyBoundary>
        </SidebarInset>
      </SidebarProvider>
    </ProjectScopeContext.Provider>
  );
}

function ProjectOverlays({ onSession }: { onSession: (id: string, offer: NotificationOffer) => void }) {
  useWorkspaceEvents();
  return (
    <>
      <ActivityAlerts onSession={onSession} />
      <AgentLiveHost />
      <AppDialogHost />
    </>
  );
}
