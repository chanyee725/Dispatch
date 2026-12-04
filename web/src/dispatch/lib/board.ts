// Task board numbers (E19b): tasks grouped by stage, time per stage from the stage history, the ETA line.
// Pure: node --test loads it directly. Inputs are the metadata the server keeps on a task; no transcript text.
import type { BoardTask, Session, TaskStage } from '../types.ts';
import { isOpen } from './format.ts';
import { taskSessionByReference } from '../../../../shared/dispatch/task-assignment.ts';

/**
 * One colour per stage everywhere (2026-11-20): 구현 blue and 리뷰 amber are the role colours (--role-impl,
 * --role-review), 테스트 the tester's green, 병합 purple (--merged). Plan and done stay quiet; blocked is red.
 */
export const STAGE_BG: Record<TaskStage, string> = {
  plan: 'bg-muted-foreground/40',
  impl: 'bg-[var(--role-impl)]',
  review: 'bg-[var(--role-review)]',
  test: 'bg-[var(--role-test)]',
  merge: 'bg-merged',
  done: 'bg-muted-foreground/60',
  blocked: 'bg-destructive',
};

export const STAGES: { id: TaskStage; label: string }[] = [
  { id: 'plan', label: '계획' },
  { id: 'impl', label: '구현' },
  { id: 'review', label: '리뷰' },
  { id: 'test', label: '테스트' },
  { id: 'merge', label: '병합' },
  { id: 'done', label: '완료' },
  { id: 'blocked', label: '막힘' },
];

export const stageLabel = (s: TaskStage) => STAGES.find(x => x.id === s)?.label ?? s;

/** Tasks per stage, in board column order; inside a stage the one that has stood longest comes first. */
export function groupByStage(tasks: readonly BoardTask[]): Record<TaskStage, BoardTask[]> {
  const out = Object.fromEntries(STAGES.map(s => [s.id, [] as BoardTask[]])) as Record<TaskStage, BoardTask[]>;
  for (const t of tasks) (out[t.stage] ?? out.plan).push(t);
  for (const list of Object.values(out)) list.sort((a, b) => a.stageAt - b.stageAt || a.id.localeCompare(b.id));
  // Finished work piles up: the newest finished first, so the column's top is what just landed.
  out.done.reverse();
  return out;
}

/** How many finished tasks the 완료 column shows before "N개 더 보기". */
export const DONE_LIMIT = 10;

/** The cards a column shows: every stage in full except 완료, which is capped unless `all`. `more` is how many are hidden. */
export function visibleTasks(stage: TaskStage, list: readonly BoardTask[], all: boolean, limit = DONE_LIMIT): { shown: BoardTask[]; more: number } {
  if (stage !== 'done' || all || list.length <= limit) return { shown: [...list], more: 0 };
  return { shown: list.slice(0, limit), more: list.length - limit };
}

/** Milliseconds spent in each stage, in history order (a stage visited twice sums up). The current stage runs to `now`. */
export function stageSpans(t: Pick<BoardTask, 'stage' | 'stageAt' | 'createdAt' | 'stages'>, now: number): { stage: TaskStage; ms: number }[] {
  const hist = t.stages?.length ? t.stages : [{ stage: t.stage, at: t.stageAt ?? t.createdAt }];
  const sums = new Map<TaskStage, number>();
  hist.forEach((h, i) => {
    const end = i + 1 < hist.length ? hist[i + 1]!.at : now;
    sums.set(h.stage, (sums.get(h.stage) ?? 0) + Math.max(0, end - h.at));
  });
  return [...sums].map(([stage, ms]) => ({ stage, ms }));
}

/** "5분", "1시간 12분", "2일"; "방금" under a minute. */
export function span(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return '방금';
  if (m >= 1440) return `${Math.floor(m / 1440)}일`;
  if (m >= 60) return `${Math.floor(m / 60)}시간 ${m % 60}분`;
  return `${m}분`;
}

/**
 * The ETA line of an active task: refresh status, minutes left, or how far past it is.
 * A server estimate (#1028: `etaEstimated`, the stage median of finished tasks) says so: 약 N분 남음(예상).
 */
export function etaLine(t: Pick<BoardTask, 'stage' | 'etaAt' | 'etaEstimated' | 'etaRefreshNeeded'>, now: number): { text: string; late: boolean; estimated: boolean } | null {
  if (t.stage === 'done' || t.stage === 'blocked') return null;
  if (t.etaRefreshNeeded) return { text: 'ETA 갱신이 필요해요', late: false, estimated: false };
  if (t.etaAt == null) return null;
  const estimated = !!t.etaEstimated;
  const left = t.etaAt - now;
  const marker = estimated ? '(예상)' : '';
  if (left >= 60_000) return { text: `${estimated ? '약 ' : ''}${span(left)} 남음${marker}`, late: false, estimated };
  if (left > 0) return { text: `곧 끝나요${marker}`, late: false, estimated };
  if (left > -60_000) return { text: `기한 초과${marker}`, late: true, estimated };
  return { text: `${span(-left)} 지남${marker}`, late: true, estimated };
}

/** Resolve IDs and older name-based assignments within the card's project. */
export function taskAssignees(task: BoardTask, sessions: readonly Session[]) {
  const project = task.folder === undefined ? sessions : sessions.filter(session => session.folder === task.folder);
  const lead = taskSessionByReference(task.lead, project.filter(session => session.role === 'lead'));
  const team = lead ? project.filter(session => session.id === lead.id || session.parent === lead.id) : project;
  const owner = task.ownerId
    ? team.find(session => session.id === task.ownerId)
    : taskSessionByReference(task.owner, team);
  const ended = '종료된 세션';
  const label = (session: Session) => `${session.name} · ${session.roleName}`;
  return {
    owner, lead,
    ownerLabel: owner ? label(owner) : task.owner || task.ownerId || task.ownerEnded ? ended : '맡은 사람 없음',
    leadLabel: lead ? label(lead) : task.lead ? ended : '관리자 미배정',
  };
}

/** Prefer the open owner chat, falling back to the open lead chat. */
export function chatTarget({ owner, lead }: Pick<ReturnType<typeof taskAssignees>, 'owner' | 'lead'>) {
  if (owner && isOpen(owner)) return owner;
  return lead && isOpen(lead) ? lead : undefined;
}

/** The stages a task walks through in order (#1028); 완료 and 막힘 are not steps. */
export const PROGRESS_STAGES: { id: TaskStage; label: string }[] = [
  { id: 'plan', label: '계획' },
  { id: 'impl', label: '구현' },
  { id: 'review', label: '리뷰' },
  { id: 'test', label: '테스트' },
  { id: 'merge', label: '머지' },
];

/** Where a task is on 계획 → 구현 → 리뷰 → 테스트 → 머지, e.g. { step: 3, total: 5, text: '리뷰 · 3/5' }; null when done or blocked. */
export function stageProgress(stage: TaskStage): { stage: TaskStage; label: string; step: number; total: number; text: string } | null {
  const i = PROGRESS_STAGES.findIndex(s => s.id === stage);
  if (i < 0) return null;
  const total = PROGRESS_STAGES.length;
  const label = PROGRESS_STAGES[i]!.label;
  return { stage, label, step: i + 1, total, text: `${label} · ${i + 1}/${total}` };
}

/**
 * The reason a 작업 보드 row is blocked or stuck. The ETA is shown alongside the task's lead.
 */
export function taskWarn(t: Pick<BoardTask, 'stage' | 'note' | 'stuck' | 'blockedReason'>): { text: string; tone: 'bad' | 'warn' } | null {
  if (t.stage === 'blocked') return { text: t.blockedReason || t.note || '막혔어요', tone: 'bad' };
  if (t.stuck) return { text: t.stuck.label, tone: 'warn' };
  return null;
}

/** IDs of tasks whose warning already appears in 확인 필요 (keys `t:<id>` and `m:<id>`). */
export function attentionTaskIds(items: readonly { key: string }[]): Set<string> {
  return new Set(items.filter(i => /^[tm]:/.test(i.key)).map(i => i.key.slice(2)));
}
