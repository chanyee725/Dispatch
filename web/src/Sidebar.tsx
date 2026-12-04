// App sidebar: board navigation, running Dispatch services, model status, settings and theme.
import { ChartColumn, FolderClosed, GitBranch, LayoutGrid } from 'lucide-react';
import { useCallback, useId, useRef, type ComponentType } from 'react';
import {
  Sidebar as SidebarRoot,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from './components/ui/sidebar';
import { isOpen } from './dispatch/lib/format';
import { useDispatch } from './dispatch/store';
import { cn } from './lib/utils';
import type { BoardTab, Section } from './projectNav';
import { SettingsEntry } from './settings/SettingsEntry';
import { SidebarModels } from './SidebarModels';
import { ThemeSwitch } from './ThemeSwitch';
import { ProjectName } from './ProjectName';
import { serviceAddress } from './lib/projectTransport';
import type { ServiceProjects } from './root/useServiceProjects';
import type { Theme, ThemePref } from './theme';

type Props = {
  project: string | null;
  origin: string;
  services: ServiceProjects;
  selectedPort: number | null;
  section: Section;
  onSection: (s: Section) => void;
  themePref: ThemePref;
  onThemePref: (t: ThemePref) => void;
  systemTheme: Theme;
};

const NAME = 'min-w-0 flex-1 truncate';

function Row({ id, label, icon: Icon, current, onClick }: {
  id: string; label: string; icon: ComponentType<{ 'aria-hidden'?: boolean }>; current: boolean; onClick: () => void;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton aria-current={current ? 'page' : undefined} onClick={onClick} data-nav={id}>
        <Icon aria-hidden />
        <span className={NAME}>{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

const SERVICE_LABELS = new Map([
  ['keeper2-bridge', 'Keeper2 Bridge'],
  ['sim-client', 'Sim Client'],
  ['sim-studio', 'Sim Studio'],
]);

export function Sidebar(p: Props) {
  const { isMobile } = useSidebar();
  const mobileScrollTop = useRef(0);
  // The mobile Sheet unmounts its content after closing. The desktop scroller stays mounted.
  const restoreMobileScroll = useCallback((node: HTMLDivElement | null) => {
    if (!isMobile || !node) return;
    node.scrollTop = mobileScrollTop.current;
    return () => { mobileScrollTop.current = node.scrollTop; };
  }, [isMobile]);
  const { projects, feedback, pick } = p.services;
  const activeSessionCount = useDispatch((state) => state.ready ? state.sessions.filter(isOpen).length : null);
  const activeWaitingCount = useDispatch((state) => state.ready
    ? state.sessions.filter(s => s.state === 'waiting' || s.pending.length > 0).length
    : null);
  const projectLabelId = useId();
  const s = p.section;
  const board = (tab: BoardTab, folder?: string | null) => p.onSection({ kind: 'board', tab, folder });
  return (
    <SidebarRoot label="사이드바">
      <SidebarHeader className="gap-0 pt-[9px]">
        <ProjectName name={p.project} />
      </SidebarHeader>
      <SidebarContent ref={restoreMobileScroll}>
        <SidebarMenu>
          <Row id="board" label="세션 보드" icon={LayoutGrid} current={(s.tab === 'sessions' || s.tab === 'timeline') && s.folder === undefined} onClick={() => board('sessions')} />
          <Row id="branches" label="브랜치" icon={GitBranch} current={s.tab === 'branches'} onClick={() => board('branches')} />
          <Row id="usage" label="사용량" icon={ChartColumn} current={s.tab === 'usage'} onClick={() => board('usage', s.folder)} />
        </SidebarMenu>
        <SidebarGroup className="mt-3">
          <nav aria-labelledby={projectLabelId}>
            <SidebarGroupLabel>
              <span id={projectLabelId}>프로젝트</span>
              {projects && <SidebarMenuBadge>{projects.length}</SidebarMenuBadge>}
            </SidebarGroupLabel>
            {projects?.length ? (
              <SidebarMenu>
                {projects.map((project) => {
                  const { name, port, sessionCount, waitingCount } = project;
                  const current = p.selectedPort === null ? project.current : port === p.selectedPort;
                  const label = SERVICE_LABELS.get(name) ?? name;
                  const count = current ? activeSessionCount ?? sessionCount : sessionCount;
                  const waiting = (current ? activeWaitingCount ?? waitingCount : waitingCount) ?? 0;
                  const countId = `${projectLabelId}-${port}`;
                  return (
                    <SidebarMenuItem key={port}>
                      <SidebarMenuButton
                        aria-describedby={countId}
                        data-project-port={port}
                        disabled={!serviceAddress(p.origin, project)}
                        onClick={() => void pick(port)}
                        aria-current={current ? 'location' : undefined}
                        className={cn(
                          'aria-[current=location]:relative aria-[current=location]:bg-sidebar-accent aria-[current=location]:font-semibold aria-[current=location]:text-sidebar-accent-foreground',
                          'aria-[current=location]:before:absolute aria-[current=location]:before:inset-y-1.5 aria-[current=location]:before:start-0 aria-[current=location]:before:rounded-full aria-[current=location]:before:border-s-2 aria-[current=location]:before:border-sidebar-primary',
                          'forced-colors:aria-[current=location]:before:border-[Highlight]',
                        )}
                      >
                        <FolderClosed aria-hidden />
                        <span className={NAME} title={label}>{label}</span>
                        <SidebarMenuBadge aria-hidden className={count ? 'text-sidebar-foreground' : undefined}>{count ?? '—'}</SidebarMenuBadge>
                        {waiting > 0 && (
                          <SidebarMenuBadge className="ml-0 rounded-full bg-warn px-1.5 font-medium text-black">
                            <span className="sr-only">답 기다림 {waiting}</span>
                            <span aria-hidden>{waiting}</span>
                          </SidebarMenuBadge>
                        )}
                      </SidebarMenuButton>
                      <span id={countId} hidden>{count == null ? '열린 세션 수를 확인할 수 없어요.' : `열린 세션 ${count}개`}</span>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            ) : (
              <p className="px-2 py-1 text-xs text-muted-foreground">
                {projects ? '확인된 서비스가 없어요.' : '서비스를 확인하는 중이에요…'}
              </p>
            )}
            {feedback && projects?.some(project => project.port === feedback.port) && (
              <p className="px-2 py-1 text-xs text-muted-foreground" role="status">
                {feedback.kind === 'checking' ? '프로젝트를 확인하는 중이에요…' : (
                  <>
                    {feedback.kind === 'incompatible' ? '버전이 달라 열 수 없어요' : '프로젝트 연결을 확인하지 못했어요.'}
                    {' '}<a className="underline underline-offset-2" href={feedback.href}>기존 주소에서 열기</a>
                  </>
                )}
              </p>
            )}
          </nav>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarModels />
        <SidebarMenu className="mt-3">
          <SidebarMenuItem>
            <SettingsEntry />
          </SidebarMenuItem>
        </SidebarMenu>
        <ThemeSwitch pref={p.themePref} onPref={p.onThemePref} system={p.systemTheme} />
      </SidebarFooter>
    </SidebarRoot>
  );
}
