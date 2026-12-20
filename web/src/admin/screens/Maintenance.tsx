import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { CalendarClock, Power } from 'lucide-react';
import { Button, Field, Input, Switch } from '../kit';
import { text } from '../../i18n/admin/ru';
import { fleet, type MaintenanceStatus, type Now } from '../api';
import type { Console } from '../AdminApp';
import { environmentOf } from '../environment';
import {
  Confirm,
  DangerZone,
  Empty,
  ErrorLine,
  Panel,
  Pill,
  Skeleton,
  duration,
  machineLabel,
  plural,
} from '../parts';
import { POLL } from '../polling';
import { fromMoscow, moscowIso, roundUp5, toMoscow } from '../time';
import {
  Both,
  MonthCalendar,
  SpanChoice,
  TimeInput,
  checkRange,
  endOf,
  initialRange,
  problemText,
  type RangeState,
} from '../time-range';

type Mode = 'now' | 'schedule' | 'extend' | 'finish' | null;

const t = text.maintenance;
const GRACES = [0, 60, 120, 300] as const;

const parse = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};

/**
 * Окно технических работ (R194 API) и дренаж — ядро выбранной машины (§8.5). Время «с — по» выбирается календарём
 * и полем «ЧЧ:ММ» по Москве (рядом — местное время смотрящего), длительность — быстрыми отрезками; в ядро уходит
 * ISO-8601 со смещением. «Начать сейчас» — отдельно, в опасной зоне, и подтверждение называет число идущих встреч.
 */
export function Maintenance({ console }: { console: Console }) {
  const client = useQueryClient();
  const machine = console.machine;
  const id = machine?.id ?? '';
  const status = useQuery({
    queryKey: ['maintenance', id],
    queryFn: () => fleet.get<MaintenanceStatus>(`/core/${id}/maintenance`),
    enabled: !!id,
    refetchInterval: (query) => (query.state.data && query.state.data.phase !== 'none' ? 5_000 : 15_000),
  });
  const drain = useQuery({
    queryKey: ['drain', id],
    queryFn: () => fleet.get<{ on: boolean; since: number }>(`/core/${id}/drain`),
    enabled: !!id,
    refetchInterval: 15_000,
  });
  const now = useQuery({
    queryKey: ['now', id],
    queryFn: () => fleet.get<Now>(`/core/${id}/now`),
    enabled: !!id,
    refetchInterval: POLL.now,
  });
  const [mode, setMode] = useState<Mode>(null);
  const [grace, setGrace] = useState<number>(120);
  const [range, setRange] = useState<RangeState>(() => initialRange(roundUp5(Date.now() + 15 * 60_000)));
  const [reason, setReason] = useState('');
  const [drainAsk, setDrainAsk] = useState(false);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['maintenance', id] });
    void client.invalidateQueries({ queryKey: ['drain', id] });
    void client.invalidateQueries({ queryKey: ['overview'] });
  };

  const window = status.data?.window;
  const phase = status.data?.phase ?? 'none';
  const currentEnd = parse(window?.endsAt);

  // Начало окна: «сейчас» — конец отсрочки; «запланировать» — выбранные дата и время; «продлить» — нынешний конец.
  const start =
    mode === 'now'
      ? Date.now() + grace * 1000
      : mode === 'extend'
        ? (currentEnd ?? Date.now())
        : fromMoscow({ day: range.day, time: range.time });
  const end = endOf(start, range);
  const problem =
    mode === 'schedule'
      ? checkRange(start, end)
      : mode === 'now'
        ? checkRange(start, end, { future: false })
        : mode === 'extend'
          ? end !== null && start !== null && end <= start
            ? 'endBeforeStart'
            : end === null
              ? 'endInvalid'
              : null
          : null;

  const open = (next: Mode) => {
    lever.reset();
    if (next === 'schedule') setRange(initialRange(roundUp5(Date.now() + 15 * 60_000)));
    if (next === 'now') setRange((r) => ({ ...r, span: r.span ?? 60 }));
    if (next === 'extend') setRange(initialRange(currentEnd ?? roundUp5(Date.now()), 30));
    setMode(next);
  };

  const lever = useMutation({
    mutationFn: async () => {
      const ends = end !== null ? moscowIso(end) : undefined;
      const body = { endsAt: ends, reason: reason.trim() || undefined };
      if (mode === 'now') return fleet.post(`/core/${id}/maintenance/now`, { graceSeconds: grace, ...body });
      if (mode === 'schedule')
        return fleet.post(`/core/${id}/maintenance/schedule`, { startsAt: moscowIso(start!), ...body });
      if (mode === 'extend') return fleet.post(`/core/${id}/maintenance/extend`, { endsAt: ends });
      if (mode === 'finish') return fleet.delete(`/core/${id}/maintenance`);
      return undefined;
    },
    onSuccess: () => {
      setMode(null);
      refresh();
    },
  });
  const toggleDrain = useMutation({
    mutationFn: (on: boolean) => fleet.post(`/core/${id}/drain`, { on }),
    onSuccess: () => {
      setDrainAsk(false);
      refresh();
    },
  });

  if (!machine) return <Empty>{text.env.noCore}</Empty>;
  const environment = environmentOf(machine);
  const live = now.data?.live ?? 0;
  const humans = now.data?.humans ?? 0;
  const liveText = now.data
    ? live
      ? t.liveMeetings(
          `${live} ${plural(live, text.overview.meetingForms)}`,
          `${humans} ${plural(humans, text.overview.peopleForms)}`,
        )
      : t.noLive
    : t.liveUnknown;

  return (
    <div className="admin-stack">
      <Panel
        title={t.title}
        description={`${machineLabel(machine)}. ${t.hint}`}
        actions={
          <Button
            variant="primary"
            size="sm"
            icon={<CalendarClock size={16} />}
            onClick={() => open('schedule')}
            disabled={phase !== 'none'}
          >
            {t.schedule}
          </Button>
        }
      >
        <ErrorLine error={status.error} onRetry={() => void status.refetch()} />
        {status.isPending && <Skeleton rows={2} />}
        {status.data && (
          <div className="admin-stack">
            <div className="admin-row">
              <span className="admin-strong">{t.status}</span>
              <Pill tone={phase === 'none' ? 'ok' : phase === 'scheduled' ? 'warn' : 'bad'} dot>
                {text.overview.phase[phase]}
              </Pill>
              <span className="admin-hint">{liveText}</span>
            </div>
            {window && (
              <dl className="admin-dl">
                <dt>{t.startsAt}</dt>
                <dd>{parse(window.startsAt) ? <Both ms={parse(window.startsAt)!} /> : '—'}</dd>
                <dt>{t.endsAt}</dt>
                <dd>{currentEnd ? <Both ms={currentEnd} /> : '—'}</dd>
                <dt>{t.expiresAt}</dt>
                <dd>{parse(window.expiresAt) ? <Both ms={parse(window.expiresAt)!} /> : '—'}</dd>
                <dt>{t.reason}</dt>
                <dd>{window.reason ?? '—'}</dd>
              </dl>
            )}
            {phase !== 'none' && (
              <div className="admin-actions">
                <Button variant="secondary" size="sm" onClick={() => open('extend')}>
                  {t.extend}
                </Button>
                <Button variant="secondary" size="sm" onClick={() => open('finish')}>
                  {phase === 'scheduled' ? t.cancelWindow : t.finish}
                </Button>
              </div>
            )}
            {phase === 'none' && <p className="admin-hint">{t.emptyHint}</p>}
          </div>
        )}
        <DangerZone
          title={t.nowTitle}
          description={`${t.nowHint} ${liveText}`}
          action={
            <Button
              variant="danger"
              size="sm"
              icon={<Power size={16} />}
              onClick={() => open('now')}
              disabled={phase === 'active' || phase === 'grace'}
            >
              {t.now}
            </Button>
          }
        />
      </Panel>

      <Panel title={t.drainTitle} description={t.drainHint}>
        <ErrorLine error={drain.error ?? toggleDrain.error} onRetry={() => void drain.refetch()} />
        <div className="admin-drain">
          <Switch
            checked={drain.data?.on ?? false}
            onCheckedChange={(on) => (on ? setDrainAsk(true) : toggleDrain.mutate(false))}
            label={drain.data?.on ? t.drainOn : t.drainOff}
            disabled={toggleDrain.isPending || !drain.data}
          />
        </div>
      </Panel>

      <Confirm
        open={drainAsk}
        onOpenChange={setDrainAsk}
        title={t.drainConfirmTitle}
        warning={`${t.drainWarning} ${liveText}`}
        confirmLabel={t.drainConfirm}
        environment={environment}
        danger={false}
        busy={toggleDrain.isPending}
        error={toggleDrain.error}
        onConfirm={() => toggleDrain.mutate(true)}
      />

      <Confirm
        open={mode !== null}
        onOpenChange={(next) => !next && setMode(null)}
        title={mode ? (t.titles[mode] ?? '') : ''}
        warning={
          mode === 'now'
            ? `${t.nowWarning} ${live ? t.nowEnds(`${live} ${plural(live, text.overview.meetingForms)}`, `${humans} ${plural(humans, text.overview.peopleForms)}`) : t.noLive}`
            : mode === 'schedule'
              ? t.scheduleWarning
              : mode === 'finish'
                ? phase === 'scheduled'
                  ? t.cancelWarning
                  : t.finishWarning
                : undefined
        }
        confirmLabel={
          mode === 'now'
            ? live
              ? t.confirmNowLive(`${live} ${plural(live, text.overview.meetingForms)}`)
              : t.confirmNow
            : mode === 'schedule'
              ? t.confirmSchedule
              : mode === 'extend'
                ? t.confirmExtend
                : phase === 'scheduled'
                  ? t.cancelWindow
                  : t.finish
        }
        danger={mode === 'now'}
        environment={environment}
        guard={mode === 'now'}
        busy={lever.isPending}
        error={lever.error}
        disabled={mode !== 'finish' && problem !== null}
        onConfirm={() => lever.mutate()}
      >
        {mode === 'now' && (
          <div className="admin-field-group">
            <span className="admin-field-group__label">{t.grace}</span>
            <div className="admin-chips" role="group" aria-label={t.grace}>
              {GRACES.map((seconds) => (
                <button
                  key={seconds}
                  type="button"
                  className="admin-chip"
                  aria-pressed={grace === seconds}
                  onClick={() => setGrace(seconds)}
                >
                  {seconds ? duration(seconds) : t.graceNone}
                </button>
              ))}
            </div>
          </div>
        )}
        {mode === 'schedule' && (
          <div className="admin-when">
            <MonthCalendar
              label={t.picker.startDay}
              value={range.day}
              min={toMoscow(Date.now()).day}
              onChange={(day) => setRange((r) => ({ ...r, day }))}
            />
            <TimeInput
              label={t.picker.from}
              value={range.time}
              invalid={problem === 'startInvalid' || problem === 'startPast'}
              onChange={(time) => setRange((r) => ({ ...r, time }))}
            />
          </div>
        )}
        {mode && mode !== 'finish' && (
          <div className="admin-field-group">
            <span className="admin-field-group__label">
              {mode === 'extend' ? t.picker.extendBy : t.picker.length}
            </span>
            <SpanChoice value={range.span} onChange={(span) => setRange((r) => ({ ...r, span }))} />
            {range.span === null && (
              <TimeInput
                label={t.picker.to}
                value={range.endTime}
                invalid={problem === 'endInvalid' || problem === 'endBeforeStart' || problem === 'tooLong'}
                onChange={(endTime) => setRange((r) => ({ ...r, endTime }))}
              />
            )}
          </div>
        )}
        {mode && mode !== 'finish' && start !== null && end !== null && (
          <dl className="admin-dl admin-when__summary" aria-live="polite">
            {mode !== 'extend' && (
              <>
                <dt>{t.picker.begins}</dt>
                <dd>
                  <Both ms={start} />
                </dd>
              </>
            )}
            <dt>{t.picker.ends}</dt>
            <dd>
              <Both ms={end} />
              {end > start && <span className="admin-hint"> · {duration((end - start) / 1000)}</span>}
            </dd>
          </dl>
        )}
        {mode && mode !== 'finish' && problem && (
          <p className="admin-error" role="alert">
            {problemText(problem)}
          </p>
        )}
        {(mode === 'now' || mode === 'schedule') && (
          <Field label={t.reason}>
            <Input
              value={reason}
              maxLength={200}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t.reasonPlaceholder}
            />
          </Field>
        )}
      </Confirm>
    </div>
  );
}
