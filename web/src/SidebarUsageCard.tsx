// Usage card for a sidebar model row (E548, #698): hovering or keyboard-focusing a provider row shows that provider's
// usage limits. Claude: 5시간, 주간, Fable 주간; OpenAI Codex: the windows its CLI reports; Gemini: the windows agy's
// /usage reports (#878), else whether its quota was hit. Each window shows the percent used, when it resets.
// Data comes from useUsage (the same /api/limits + providers read as the home dashboard).
//
// The card is supplemental (the row's click opens 모델 연결, where the same numbers live), so it is a tooltip:
// role="tooltip", described by the row while open, never focused, closed by Esc, by leaving the row and the card,
// and by blur (WCAG 1.4.13: dismissible, hoverable, persistent). It sits in the top layer (popover="manual") beside
// the row, placed from the row's box so it never covers it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Meter } from './dispatch/parts';
import { pct } from './dispatch/lib/format.ts';
import { UNKNOWN_USAGE, useUsage } from './lib/usage';
import { dateTimeLabel } from './lib/when';
import type { ProviderMeta } from './modelConnect';
import { cardRows, type CardRow } from './lib/usageCardRows';
import type { UsageGroup } from './settings/model';

/** Hover delays, like the default interest delay but shorter: open after a short rest, close after a grace period. */
const OPEN_MS = 250;
const CLOSE_MS = 150;
const GAP = 8;
const STALE_MS = 5 * 60_000;
const clock = new Intl.DateTimeFormat('ko-KR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/**
 * Open state for a row's card. Pointer hover (mouse or pen, not touch) opens it after OPEN_MS; keyboard focus
 * (:focus-visible) opens it at once. Leaving both the row and the card, blur, Esc or a click closes it.
 */
export function useUsageCard() {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const later = (next: boolean, ms: number) => {
    clear();
    timer.current = setTimeout(() => setOpen(next), ms);
  };
  const close = useCallback(() => {
    clear();
    setOpen(false);
  }, []);
  useEffect(() => clear, []);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);
  const hover = {
    onPointerEnter: (e: React.PointerEvent) => e.pointerType !== 'touch' && later(true, open ? 0 : OPEN_MS),
    onPointerLeave: (e: React.PointerEvent) => e.pointerType !== 'touch' && later(false, CLOSE_MS),
  };
  const trigger = {
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      if (e.currentTarget.matches(':focus-visible')) {
        clear();
        setOpen(true);
      }
    },
    onBlur: close,
  };
  return { open, close, hover, trigger };
}

/** Where the card goes: to the right of the row, else below it; kept inside the viewport and never over the row. */
function place(row: DOMRect, card: { width: number; height: number }, vw: number, vh: number) {
  const fitsRight = row.right + GAP + card.width <= vw - GAP;
  if (fitsRight) return { left: row.right + GAP, top: Math.max(GAP, Math.min(row.top, vh - card.height - GAP)) };
  const below = row.bottom + GAP + card.height <= vh - GAP;
  return { left: Math.max(GAP, Math.min(row.left, vw - card.width - GAP)), top: below ? row.bottom + GAP : Math.max(GAP, row.top - GAP - card.height) };
}

/**
 * The card for one provider row. It is rendered inside the row's SidebarMenuItem (the top layer moves it on screen,
 * not in the DOM), so the item's pointer handlers already cover hovering the card; it has none of its own (#705).
 */
export function SidebarUsageCard({ id, meta, anchor, statusText }: { id: string; meta: ProviderMeta; anchor: RefObject<HTMLElement | null>; statusText: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const usage = useUsage();
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // Top layer where the Popover API exists, so the sidebar's overflow and the shell's stacking never clip it.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof el.showPopover !== 'function') return;
    try {
      el.showPopover();
    } catch {
      /* already open */
    }
    return () => {
      try {
        el.hidePopover();
      } catch {
        /* already closed */
      }
    };
  }, []);

  // Placed from the row's box, again whenever the content (and so the height) changes, the window resizes, or the
  // sidebar (or any other scroller, caught in the capture phase) scrolls the row (#705).
  useLayoutEffect(() => {
    const measure = () => {
      const row = anchor.current?.getBoundingClientRect();
      const el = ref.current;
      if (row && el) setPos(place(row, { width: el.offsetWidth, height: el.offsetHeight }, window.innerWidth, window.innerHeight));
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, { capture: true, passive: true });
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, { capture: true });
    };
  }, [anchor, usage]);

  const group = Array.isArray(usage) ? usage.find((g) => g.id === id) : undefined;
  const rows = cardRows(id, group, null);
  return (
    <div
      ref={ref}
      id={`usage-card-${id}`}
      popover="manual"
      role="tooltip"
      data-testid="usage-card"
      data-provider={id}
      style={{ position: 'fixed', inset: 'auto', margin: 0, left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}
      className="z-50 popover-box w-64 rounded-md border bg-popover text-popover-foreground shadow-md"
    >
      <p className="mb-2 flex items-baseline gap-2 text-sm font-medium">
        {meta.name}
        {group?.plan && <span className="text-xs font-normal text-muted-foreground">{group.plan}</span>}
      </p>
      <CardBody usage={usage} group={group} rows={rows} name={meta.name} statusText={statusText} />
    </div>
  );
}

function CardBody({ usage, group, rows, name, statusText }: { usage: ReturnType<typeof useUsage>; group: UsageGroup | undefined; rows: CardRow[]; name: string; statusText: string }) {
  const note = 'text-xs text-muted-foreground';
  if (usage === null) return <p className={note}>불러오는 중이에요…</p>;
  if (usage === 'failed') return <p className={note}>사용량을 불러오지 못했어요.</p>;
  if (!group) return <p className={note}>{statusText}. 연결하면 사용량이 보여요.</p>;
  if (rows.length === 0) {
    if (group.reached != null) {
      if (!group.reached) return <p className={note}>한도에 닿지 않았어요.</p>;
      if (group.reset != null && group.reset <= Date.now()) return <p className={note}>초기화 전 정보예요.</p>;
      return <p className={note}>한도에 닿았어요.{group.reset ? ` · ${dateTimeLabel(group.reset)} 초기화` : ''}</p>;
    }
    const { id } = group;
    return <p className={note}>{id === 'openai' || id === 'gemini' ? UNKNOWN_USAGE[id] : '아직 사용량 정보가 없어요.'}</p>;
  }
  const now = Date.now();
  return (
    <ul className="flex flex-col gap-2.5">
      {rows.map((r, i) => {
        const expired = r.reset != null && r.reset <= now;
        const observation = group.windows.find((window) => window.label === r.label)?.observation;
        const used = observation?.used ?? r.used;
        const at = observation?.at == null ? null : new Date(observation.at);
        const stale = observation != null && (at == null || now - at.getTime() >= STALE_MS);
        return (
          <li key={i} className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1 text-sm">
            <span>{r.label}</span>
            <span className="tabular-nums">{pct(used)}</span>
            <Meter value={used} label={`${name} ${r.label} ${pct(used)}`} className="col-span-2" />
            <span className={`col-span-2 ${note}`}>
              {expired ? '초기화 전 숫자예요' : r.reset ? `${dateTimeLabel(r.reset)} 초기화` : used == null ? '아직 정보가 없어요' : '초기화 시각을 몰라요'}
            </span>
            {observation && (
              <span className={`col-span-2 tabular-nums ${note}`}>
                {at
                  ? <time dateTime={at.toISOString()}>{at.toDateString() === new Date(now).toDateString() ? clock.format(at) : dateTimeLabel(at.getTime())} 기준</time>
                  : '관측 시각을 몰라요.'}
                {stale && !expired && (
                  <span className="block">{observation.guardUsesValue ? '가드가 지난 값을 사용해요.' : '지난 값이에요.'}</span>
                )}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
