import { useState, type FormEvent } from 'react';
import { Button } from '../components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { Textarea } from '../components/ui/textarea';
import { toastResult } from '../activity/actionToast';
import { useProjectScope } from '../root/ProjectScope';
import { CardList } from '../home/dash';
import { api } from './store';
import type { BoardTask, Ticket } from './types';

export function ParkTaskDialog({ task, ownerLabel, leadLabel }: { task: BoardTask; ownerLabel: string; leadLabel: string }) {
  const { signal } = useProjectScope();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [commonPrompt, setCommonPrompt] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function park(event: FormEvent) {
    event.preventDefault();
    if (!reason.trim() || saving) return;
    setSaving(true);
    setError('');
    try {
      await api('POST', `/api/tasks/${task.id}/park`, {
        reason: reason.trim(), ...(commonPrompt.trim() && { commonPrompt }),
      });
      setOpen(false);
      if (!signal.aborted) toastResult('작업을 보류했어요.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(value) => { if (!saving) setOpen(value); }}>
      <DialogTrigger asChild><Button size="sm" variant="outline" className="self-start">보류</Button></DialogTrigger>
      <DialogContent className="w-[min(26rem,calc(100vw-2rem))]">
        <DialogHeader className="flex-col items-start">
          <DialogTitle>작업 보류</DialogTitle>
          <DialogDescription className="break-keep">카드를 티켓으로 저장하고 연결된 관리자와 팀을 종료해요. 수정 중인 작업 폴더는 보존해요.</DialogDescription>
        </DialogHeader>
        <form onSubmit={park}>
          <div className="space-y-3 px-(--overlay-x) py-4">
            <p className="text-sm font-medium">{task.title}</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <dt>담당자</dt><dd>{ownerLabel}</dd>
              <dt>관리자</dt><dd>{leadLabel}</dd>
            </dl>
            <label className="block space-y-1.5 text-xs font-medium">
              <span>보류 사유</span>
              <Input autoFocus required maxLength={200} value={reason} onChange={e => setReason(e.target.value)} />
            </label>
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">이전 카드에 작업 지시 추가</summary>
              <label className="mt-2 block space-y-1.5">
                <span>원래 작업 지시 (선택)</span>
                <Textarea maxLength={32000} value={commonPrompt} onChange={e => setCommonPrompt(e.target.value)} />
              </label>
            </details>
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <DialogClose asChild><Button type="button" size="sm" variant="outline" disabled={saving}>취소</Button></DialogClose>
            <Button type="submit" size="sm" disabled={saving || !reason.trim()}>티켓으로 보류</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TicketRow({ ticket }: { ticket: Ticket }) {
  const { signal } = useProjectScope();
  const [starting, setStarting] = useState(false);
  async function resume() {
    setStarting(true);
    try {
      await api('POST', `/api/tickets/${ticket.id}/resume`);
      if (!signal.aborted) toastResult('새 관리자가 작업을 시작했어요.');
    } catch (e) {
      if (!signal.aborted) toastResult((e as Error).message, true);
    } finally {
      setStarting(false);
    }
  }

  const parked = ticket.kind === 'parked';
  return (
    <li className="flex items-start gap-2 px-4 py-2.5" data-ticket={ticket.id}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-sm font-medium wrap-anywhere">{parked ? ticket.title : (ticket.items.map(i => i.title).join(', ') || '사용량 한도')}</p>
        <p className="text-xs wrap-anywhere text-muted-foreground">{ticket.reason}</p>
      </div>
      {parked && <Button size="sm" variant="outline" disabled={starting} onClick={() => void resume()}>{starting ? '시작 중' : '다시 시작'}</Button>}
    </li>
  );
}

export function BoardTickets({ tickets }: { tickets: Ticket[] }) {
  if (!tickets.length) return null;
  return (
    <section className="border-b" aria-labelledby="board-tickets-title">
      <h3 id="board-tickets-title" className="px-4 pt-2.5 text-xs font-semibold">열린 티켓</h3>
      <CardList label="열린 티켓">
        {tickets.map(ticket => <TicketRow key={ticket.id} ticket={ticket} />)}
      </CardList>
    </section>
  );
}
