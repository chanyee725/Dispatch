// 작업 보드: the 세션 보드 card shows each task's ETA and owner.
// It opens the full board in a side sheet.
// Reads the live `tasks` slice of the store; shows metadata only (titles, stages, times), never transcripts.
import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ChevronRight, TriangleAlert } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../components/ui/sheet';
import { Card, CardList, EmptyState } from '../home/dash';
import { FOCUS_RING } from '../lib/focus';
import { cn } from '../lib/utils';
import { openAgentLive } from '../live/store';
import { AttentionGroup, useAttention } from './AttentionStrip';
import { StageProgress } from './StageProgress';
import { DONE_LIMIT, STAGES, STAGE_BG, etaLine, groupByStage, span, stageLabel, stageProgress, stageSpans, taskAssignees, taskWarn, visibleTasks } from './lib/board.ts';
import { useScoped, useScope } from './scope';
import { BoardTickets, ParkTaskDialog } from './BoardTickets';
import { tasksInScope } from './lib/folder';
import { isOpen } from './lib/format';
import { useDispatch } from './store';
import type { BoardTask, Session } from './types';

/** Bar colour per stage: the mix tells at a glance where a task spent its time. */
/** How many open tasks the card lists before 전체 보기. */
const CARD_ROWS = 5;

const BAR = STAGE_BG;
type Assignment = ReturnType<typeof taskAssignees>;
type OpenChat = (id: string, trigger: HTMLElement) => void;

type TaskProps = { t: BoardTask; now: number };
type TaskChatProps = TaskProps & { assignment: Assignment; onChat: OpenChat };

function TaskMeta({ t, now, children }: TaskProps & { children: ReactNode }) {
  const eta = etaLine(t, now);
  return (
    <div className="flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground">
      <span data-eta data-estimated={eta?.estimated || undefined} className={cn('shrink-0 tabular-nums', eta?.late && 'text-destructive')}>
        {eta?.text ?? (t.stage === 'done' ? '완료' : 'ETA 미추정')}
      </span>
      {children}
    </div>
  );
}

function TaskCard({ t, now, assignment, onChat }: TaskChatProps) {
  const spans = stageSpans(t, now);
  const total = spans.reduce((a, s) => a + s.ms, 0) || 1;
  const { ownerLabel, leadLabel } = assignment;
  const target = chatTarget(assignment);
  const reason = t.stage === 'blocked' ? t.blockedReason || t.note : null;
  return (
    <li data-task={t.title} data-task-id={t.id} onClick={target ? openChatFromCard : undefined}
      className={cn('card-surface flex min-w-0 flex-col gap-2 px-3 py-2.5', target && 'cursor-pointer hover:bg-accent/40', t.stuck && 'shadow-[0_0_0_1px_var(--warn)]')}>
      <TaskTitle title={t.title} target={target} onChat={onChat} className="line-clamp-2 text-sm leading-5 font-medium" />
      {t.stuck && (
        <p className="flex items-start gap-1.5 text-xs">
          <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0 text-warn" />
          <span className="line-clamp-2">{t.stuck.label}</span>
        </p>
      )}
      {reason && <p data-blocked-reason className="line-clamp-2 text-xs text-destructive" title={reason}>{reason}</p>}
      <div className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground tabular-nums">
        <span className="min-w-0 truncate" title={`담당자: ${ownerLabel}`}>{ownerLabel}</span>
        <StageProgress stage={t.stage} className="ml-auto text-2xs" />
      </div>
      <TaskMeta t={t} now={now}>
        <TaskLeadLabel label={leadLabel} />
      </TaskMeta>
      {!target && <TaskChatNotice task={t} />}
      {t.stage !== 'done' && <ParkTaskDialog task={t} ownerLabel={ownerLabel} leadLabel={leadLabel} />}
      <div role="img" aria-label={`단계별 시간: ${spans.map(s => `${stageLabel(s.stage)} ${span(s.ms)}`).join(', ')}`} className="flex h-1.5 gap-px overflow-clip rounded-full bg-sunken">
        {spans.map((s, i) => <span key={i} data-bar={s.stage} style={{ flexGrow: s.ms / total }} className={cn('min-w-px basis-0', BAR[s.stage])} />)}
      </div>
    </li>
  );
}

type BoardProps = { tasks: BoardTask[]; now: number; sessions: readonly Session[]; onChat: OpenChat };

function Board({ tasks, now, sessions, onChat }: BoardProps) {
  const [doneExpanded, setDoneExpanded] = useState(false);
  const groups = groupByStage(tasks);
  return (
    <div data-board className="flex min-h-0 flex-1 gap-3 overflow-x-auto px-(--overlay-x) pb-(--overlay-end)">
      {STAGES.map(s => {
        const { shown, more } = visibleTasks(s.id, groups[s.id], doneExpanded);
        return (
        <section key={s.id} aria-label={s.label} data-stage={s.id} className="flex w-56 shrink-0 flex-col gap-2 rounded-panel bg-sunken p-2">
          <header className="flex items-center gap-2 px-1 text-sm font-semibold">
            {s.label}
            <Badge variant="secondary" className="rounded-md px-1.5 tabular-nums">{groups[s.id].length}</Badge>
          </header>
          <ul className="flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain">
            {shown.map(t => <TaskCard key={t.id} t={t} now={now} assignment={taskAssignees(t, sessions)} onChat={onChat} />)}
          </ul>
          {s.id === 'done' && groups.done.length > DONE_LIMIT && (
            <Button variant="ghost" size="sm" aria-expanded={doneExpanded} onClick={() => setDoneExpanded(v => !v)}>
              {doneExpanded ? '접기' : `${more}개 더 보기`}
            </Button>
          )}
          {groups[s.id].length === 0 && tasks.length > 0 && <p className="px-1 py-3 text-xs text-muted-foreground">비어 있어요</p>}
        </section>
        );
      })}
    </div>
  );
}

/** The full board in a wide side sheet; `tasks` are the scoped ones. */
function BoardSheet({ open, onOpenChange, tasks, now, sessions, onChat }: Omit<BoardProps, 'onChat'> & {
  open: boolean; onOpenChange: (v: boolean) => void; onChat: (id: string) => void;
}) {
  const nextChat = useRef<string | null>(null);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" showCloseButton className="w-[min(1280px,100vw)] bg-background sm:max-w-none"
        onCloseAutoFocus={event => {
          const id = nextChat.current;
          if (!id) return;
          nextChat.current = null;
          event.preventDefault();
          onChat(id);
        }}>
        <SheetHeader>
          <SheetTitle>작업 보드</SheetTitle>
          <SheetDescription>관리자가 적어 둔 작업을 단계별로 보여줘요.</SheetDescription>
        </SheetHeader>
        {tasks.length === 0 && <p className="px-(--overlay-x) pb-2 text-sm text-muted-foreground">아직 작업이 없어요. 관리자가 작업을 적으면 여기에 나타나요.</p>}
        <Board tasks={tasks} now={now} sessions={sessions} onChat={id => {
          nextChat.current = id;
          onOpenChange(false);
        }} />
      </SheetContent>
    </Sheet>
  );
}

/**
 * 작업 보드 as a dashboard card (#879, #919): the stages that hold tasks as one line of chips, then the open tasks
 * sorted by blocked status and time in stage. Each row shows the title, stage, ETA and owner.
 * Finished tasks fold behind one line.
 * 전체 보기 opens the full board in the sheet. `fill`: the card takes the rest of its column and scrolls inside.
 */
export function TaskBoardCard({ fill = false, onOpen, onUsage }: { fill?: boolean; onOpen?: (id: string) => void; onUsage?: () => void } = {}) {
  const [open, setOpen] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const boardTrigger = useRef<HTMLButtonElement>(null);
  const { tasks, sessions, scope, pending } = useScoped();
  const { known } = useScope();
  const allTickets = useDispatch(s => s.tickets);
  const tickets = pending ? [] : tasksInScope(allTickets, sessions, scope, known).filter(t => t.status === 'open');
  const attn = useAttention();
  const now = attn.now;
  const groups = groupByStage(tasks);
  const live = tasks.filter(t => t.stage !== 'done');
  const rank = (t: BoardTask) => (t.stage === 'blocked' ? 0 : 1);
  const shown = [...live].sort((a, b) => rank(a) - rank(b) || a.stageAt - b.stageAt).slice(0, fill ? undefined : CARD_ROWS);
  const chips = STAGES.filter(s => s.id !== 'done' && groups[s.id].length > 0);
  const openChat = (id: string, trigger: HTMLElement | null) => openAgentLive(id, { from: 'board', trigger, chat: {} });
  return (
    <Card
      id="tasks"
      grow={fill ? 1 : undefined}
      scroll={fill}
      title="작업 보드"
      count={tasks.filter(t => t.stage !== 'done').length}
      flush
      actions={
        <Button ref={boardTrigger} variant="ghost" size="sm" disabled={!tasks.length} onClick={() => setOpen(true)}>
          전체 보기
        </Button>
      }
    >
      {onOpen && <AttentionGroup items={attn.items} now={attn.now} onOpen={onOpen} onUsage={onUsage} />}
      <BoardTickets tickets={tickets} />
      {tasks.length === 0 && tickets.length === 0 ? (
        <EmptyState>아직 작업이 없어요. 관리자가 작업을 적으면 여기에 나타나요.</EmptyState>
      ) : (
        <>
          {chips.length > 0 && (
            <ul aria-label="단계별 작업 수" className="m-0 flex list-none flex-nowrap gap-1.5 overflow-x-auto border-b px-4 py-2">
              {chips.map(s => (
                <li key={s.id} data-stage-count={s.id} className={cn('inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-foreground/6 px-2 text-xs tabular-nums', s.id === 'blocked' ? 'text-destructive' : 'text-muted-foreground')}>
                  <span aria-hidden className={cn('size-1.5 rounded-full', BAR[s.id])} />
                  {s.label}
                  <span className={cn('font-medium', s.id === 'blocked' ? 'text-destructive' : 'text-foreground')}>{groups[s.id].length}</span>
                </li>
              ))}
            </ul>
          )}
          {shown.length === 0 ? (
            tickets.length === 0 && <EmptyState>진행 중인 작업이 없어요.</EmptyState>
          ) : (
            <CardList label="진행 중인 작업">
              {shown.map(t => <TaskRow key={t.id} t={t} now={now} assignment={taskAssignees(t, sessions)} onChat={openChat} showWarning={!attn.taskIds.has(t.id)} />)}
            </CardList>
          )}
          {groups.done.length > 0 && (
            <div className="border-t">
              <button
                type="button"
                aria-expanded={showDone}
                onClick={() => setShowDone(v => !v)}
                className="flex h-9 w-full items-center gap-1.5 px-4 text-left text-xs text-muted-foreground tabular-nums hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none"
              >
                <ChevronRight aria-hidden className={cn('size-3.5 transition-transform', showDone && 'rotate-90')} />
                완료 {groups.done.length}개
              </button>
              {showDone && (
                <CardList label="완료한 작업">
                  {groups.done.slice(0, DONE_LIMIT).map(t => <TaskRow key={t.id} t={t} now={now} assignment={taskAssignees(t, sessions)} onChat={openChat} />)}
                </CardList>
              )}
            </div>
          )}
        </>
      )}
      <BoardSheet open={open} onOpenChange={setOpen} tasks={tasks} now={now} sessions={sessions} onChat={id => openChat(id, boardTrigger.current)} />
    </Card>
  );
}

function chatTarget({ owner, lead }: Assignment) {
  if (owner && isOpen(owner)) return owner;
  return lead && isOpen(lead) ? lead : undefined;
}

function openChatFromCard(event: MouseEvent<HTMLLIElement>) {
  const { currentTarget, target } = event;
  if (event.defaultPrevented || !(target instanceof Element) || !currentTarget.contains(target)) return;
  if (target.closest('button, a, input, select, textarea, label, summary, [contenteditable], [draggable="true"], [role="button"], [role="link"]')) return;
  if (!window.getSelection()?.isCollapsed) return;
  currentTarget.querySelector<HTMLButtonElement>('[data-task-chat]')?.click();
}

function TaskTitle({ title, target, onChat, className }: { title: string; target?: Session; onChat: OpenChat; className: string }) {
  if (!target) return <span className={className} title={title}>{title}</span>;
  return (
    <Button variant="ghost" data-task-chat aria-label={`${title} 대화 열기`}
      className={cn('h-auto min-w-0 justify-start px-0 text-left hover:bg-transparent hover:underline hover:underline-offset-4', FOCUS_RING, className)}
      title={title} onClick={event => onChat(target.id, event.currentTarget)}>
      {title}
    </Button>
  );
}

function TaskChatNotice({ task }: { task: BoardTask }) {
  const assigned = task.owner || task.ownerId || task.ownerEnded || task.lead;
  return <p className="text-xs text-muted-foreground">{assigned ? '연결된 세션이 종료됐어요.' : '연결된 세션이 없어요.'}</p>;
}

function TaskLeadLabel({ label }: { label: string }) {
  return <span data-task-lead title={`관리자: ${label}`} className="ml-auto min-w-0 truncate text-right">{label}</span>;
}

/** A task row with a separate warning when blocked or stuck. */
function TaskRow({ t, now, assignment, onChat, showWarning = false }: TaskChatProps & { showWarning?: boolean }) {
  const warn = showWarning || t.stage === 'blocked' ? taskWarn(t) : null;
  const target = chatTarget(assignment);
  return (
    <li data-row={t.id} onClick={target ? openChatFromCard : undefined}
      className={cn('flex min-w-0 flex-col gap-0.5 px-4 py-2', target && 'cursor-pointer hover:bg-accent/40')}>
      <div className="flex min-w-0 items-center gap-2.5">
        {/* Open stages show their colour in the progress segments; done and blocked keep the dot. */}
        {!stageProgress(t.stage) && <span role="img" aria-label={stageLabel(t.stage)} title={stageLabel(t.stage)} className={cn('size-2 shrink-0 rounded-full', BAR[t.stage])} />}
        <TaskTitle title={t.title} target={target} onChat={onChat} className="min-w-0 flex-1 truncate text-sm font-normal" />
        <StageProgress stage={t.stage} />
      </div>
      <TaskMeta t={t} now={now}>
        <span className="min-w-0 truncate" title={`담당자: ${assignment.ownerLabel}`}>{assignment.ownerLabel}</span>
        <TaskLeadLabel label={assignment.leadLabel} />
      </TaskMeta>
      {!target && <TaskChatNotice task={t} />}
      {warn && (
        <p data-warn className={cn('m-0 flex min-w-0 items-center gap-1 text-xs', warn.tone === 'bad' ? 'text-destructive' : 'text-muted-foreground')}>
          <TriangleAlert aria-hidden className={cn('size-3 shrink-0', warn.tone === 'warn' && 'text-warn')} />
          <span className="truncate" title={warn.text}>{warn.text}</span>
        </p>
      )}
    </li>
  );
}
