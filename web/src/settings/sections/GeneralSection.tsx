// 설정 > 일반 (#624): the theme, browser notifications (this browser only, work with Dispatch off), the user's
// startup and shared defaults (UserDefaultsForm, #724) and the answer
// style switch (a team setting, saved through POST /api/settings `team`; read-only with Dispatch off, #620).
import { useId, useState } from 'react';
import { useProjectScope } from '../../root/ProjectScope';
import { Switch } from '../../components/ui/switch';
import { api, apply, getState, useDispatch } from '../../dispatch/store';
import type { Settings } from '../../../../shared/dispatch/types';
import { turnAlertsOff, turnAlertsOn, useAlertStatus } from '../../dispatch/lib/notify';
import { cn } from '../../lib/utils';
import { TOAST_CATEGORIES } from '../../activity/appEvents';
import { setCategoryOn, useToastOff } from '../../activity/appNotify';
import { useSettingsLoad } from '../context';
import { ChatHistoryField } from '../ChatHistoryField';
import { LoadNote, OffNote, ThemeField } from '../DispatchOff';
import { SectionFrame } from '../SectionFrame';
import { TEAM_TOGGLES } from '../model';
import { UserDefaultsForm } from './UserDefaultsForm';

const REPLY = TEAM_TOGGLES.find((f) => f.id === 'replyStyle')!;
const ALERT_NOTE = {
  unsupported: '이 브라우저는 알림을 지원하지 않아요.',
  denied: '브라우저에서 알림을 막아 두었어요. 브라우저 사이트 설정에서 허용해 주세요.',
  off: '',
  on: '',
} as const;

type NotificationSettingKey = 'osNotifications' | 'workStartNotifications' | 'workEndNotifications';

function NotificationSetting({ setting, label, hint, ready }: {
  setting: NotificationSettingKey;
  label: string;
  hint: string;
  ready: boolean;
}) {
  const id = useId();
  const hintId = useId();
  const { signal } = useProjectScope();
  const saved = useDispatch((s) => s.settings[setting]);
  const [pending, setPending] = useState<boolean | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean }>({ text: '' });

  const save = async (checked: boolean) => {
    setPending(checked);
    setNote({ text: '' });
    try {
      const confirmed = await api<Settings>('POST', '/api/settings', { [setting]: checked });
      if (signal.aborted) return;
      apply('settings', { ...getState().settings, [setting]: confirmed[setting] });
      setNote({ text: '저장했어요.' });
    } catch {
      setNote({ text: '알림 설정을 저장하지 못했어요.', bad: true });
    } finally {
      setPending(null);
    }
  };

  return (
    <div className={cn('settings-row', !ready && 'opacity-60')}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <label htmlFor={id} className="text-sm font-medium">{label}</label>
        <span id={hintId} className="text-xs text-muted-foreground">{hint}</span>
        <span role="status" className={cn('text-xs', note.bad ? 'text-destructive' : 'text-muted-foreground')}>
          {note.text}
        </span>
      </div>
      <Switch
        id={id}
        className="h-5 w-9 border-0 p-0.5 shadow-none data-[state=unchecked]:bg-line-strong dark:data-[state=unchecked]:bg-line-strong [&>span[data-state=checked]]:translate-x-full [&>span[data-state=unchecked]]:bg-card"
        aria-describedby={hintId}
        checked={pending ?? (saved ?? (setting === 'osNotifications'))}
        disabled={!ready || pending !== null}
        onCheckedChange={(checked) => void save(checked)}
      />
    </div>
  );
}

export default function GeneralSection() {
  const { load, retry } = useSettingsLoad();
  const alerts = useAlertStatus();
  const toastOff = useToastOff();
  const toastHint = useId();
  const alertsHint = useId();
  const replyHint = useId();
  const offId = useId();
  const saved = useDispatch((s) => s.settings.team.replyStyle) !== false;
  const [pending, setPending] = useState<boolean | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean }>({ text: '' });
  const off = load.kind === 'off';
  const ready = load.kind === 'ok';
  const reply = pending ?? saved;

  // Saved at once, like the theme: one switch needs no 저장 button.
  const setReply = async (v: boolean) => {
    setPending(v);
    setNote({ text: '' });
    try {
      await api('POST', '/api/settings', { team: { replyStyle: v } });
      setNote({ text: '저장했어요.' });
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : '저장하지 못했어요.', bad: true });
    } finally {
      setPending(null);
    }
  };

  return (
    <SectionFrame title="일반" hint="브라우저 알림과 운영체제 알림을 설정하고 테마와 기본값을 바꿔요." testId="settings-section-general">
      <ThemeField />
      <div className="flex flex-col">
        <h4 className="pb-2 text-sm font-medium">브라우저 알림</h4>
        <div className="settings-row">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <label htmlFor="settings-alerts" className="text-sm font-medium">
              세션 알림 받기
            </label>
            <span id={alertsHint} className="text-xs text-muted-foreground">
              {ALERT_NOTE[alerts] || '세션이 답을 기다리거나 멈추거나 한도에 닿으면 알려 줘요. 이 탭이 가려져 있을 때는 아래 알림도 브라우저 알림으로 보내요.'}
            </span>
          </div>
          <input
            id="settings-alerts"
            type="checkbox"
            {...({ switch: '' } as object)}
            aria-describedby={alertsHint}
            checked={alerts === 'on'}
            disabled={alerts === 'unsupported' || alerts === 'denied'}
            onChange={(e) => void (e.target.checked ? turnAlertsOn() : turnAlertsOff())}
          />
        </div>
      </div>
      <NotificationSetting
        setting="osNotifications"
        label="운영체제 알림 받기"
        hint="브라우저에 표시되지 않은 알림은 Dispatch 서버를 실행하는 컴퓨터에 보내요. 탭을 닫아도 받을 수 있어요."
        ready={ready}
      />
      <fieldset className="flex flex-col">
        <legend className="pb-2 text-sm font-medium">작업 알림</legend>
        <NotificationSetting
          setting="workStartNotifications"
          label="작업 시작 알림"
          hint="세션이나 작업이 시작되면 브라우저 또는 운영체제에서 알려 줘요."
          ready={ready}
        />
        <NotificationSetting
          setting="workEndNotifications"
          label="작업 종료 알림"
          hint="세션이나 작업이 끝나면 브라우저 또는 운영체제에서 알려 줘요."
          ready={ready}
        />
      </fieldset>
      <fieldset className="flex flex-col" aria-describedby={toastHint} data-testid="settings-toast-categories">
        <legend className="text-sm font-medium">브라우저 알림 종류</legend>
        <span id={toastHint} className="pt-1 pb-2 text-xs text-muted-foreground">
          꺼 두면 그 종류의 알림은 브라우저에 표시하지 않아요.
        </span>
        {TOAST_CATEGORIES.map((c) => (
          <label key={c.id} className="settings-row py-2.5 text-sm">
            <span className="min-w-0 flex-1">{c.label}</span>
            <input
              type="checkbox"
              {...({ switch: '' } as object)}
              checked={!toastOff.has(c.id)}
              onChange={(e) => setCategoryOn(c.id, e.target.checked)}
              data-toast-category={c.id}
            />
          </label>
        ))}
      </fieldset>
      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-medium">답변 스타일</h4>
        <LoadNote load={load} onRetry={retry} />
        {off && <OffNote id={offId} status={load.status} />}
        <div className={cn('settings-row', !ready && 'opacity-60')}>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <label htmlFor="settings-reply-style" className="text-sm font-medium">
              {REPLY.label}
            </label>
            <span id={replyHint} className="text-xs text-muted-foreground">
              {REPLY.hint}
            </span>
          </div>
          <input
            id="settings-reply-style"
            type="checkbox"
            {...({ switch: '' } as object)}
            aria-describedby={off ? `${replyHint} ${offId}` : replyHint}
            checked={reply}
            disabled={!ready || pending !== null}
            onChange={(e) => void setReply(e.target.checked)}
          />
        </div>
        <p role="status" className={cn('min-h-4 text-xs', note.bad ? 'text-destructive' : 'text-muted-foreground')}>
          {note.text}
        </p>
      </div>
      <ChatHistoryField />
      <UserDefaultsForm />
    </SectionFrame>
  );
}
