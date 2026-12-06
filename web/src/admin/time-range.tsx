import { useEffect, useId, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { text } from '../i18n/admin/ru';
import { Input } from './kit';
import { duration } from './parts';
import {
  checkRange,
  fromMoscow,
  localZone,
  normalizeTime,
  toMoscow,
  wallText,
  type RangeProblem,
} from './time';

const t = text.maintenance.picker;

/** Месяц календарём: понедельник первым, дни до `min` недоступны, выбранный — отмечен. Даты — московские. */
export function MonthCalendar({
  value,
  min,
  max,
  onChange,
  label,
}: {
  value: string;
  min?: string;
  max?: string;
  onChange: (day: string) => void;
  label: string;
}) {
  const [month, setMonth] = useState(() => value.slice(0, 7));
  const [year, m] = month.split('-').map(Number) as [number, number];
  const first = new Date(Date.UTC(year, m - 1, 1));
  const lead = (first.getUTCDay() + 6) % 7;
  const count = new Date(Date.UTC(year, m, 0)).getUTCDate();
  const cells: (string | null)[] = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length: count }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`),
  ];
  const step = (delta: number) => {
    const next = new Date(Date.UTC(year, m - 1 + delta, 1));
    setMonth(next.toISOString().slice(0, 7));
  };
  const title = first.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const today = toMoscow(Date.now()).day;
  return (
    <div className="admin-cal" role="group" aria-label={label}>
      <div className="admin-cal__head">
        <button
          type="button"
          className="admin-cal__nav"
          onClick={() => step(-1)}
          aria-label={t.prevMonth}
          disabled={!!min && month <= min.slice(0, 7)}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="admin-cal__title" aria-live="polite">
          {title}
        </span>
        <button
          type="button"
          className="admin-cal__nav"
          onClick={() => step(1)}
          aria-label={t.nextMonth}
          disabled={!!max && month >= max.slice(0, 7)}
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="admin-cal__grid">
        {t.weekdays.map((day) => (
          <span key={day} className="admin-cal__weekday" aria-hidden="true">
            {day}
          </span>
        ))}
        {cells.map((day, i) =>
          day ? (
            <button
              key={day}
              type="button"
              className="admin-cal__day"
              aria-pressed={day === value}
              aria-current={day === today ? 'date' : undefined}
              aria-label={new Date(`${day}T12:00:00Z`).toLocaleDateString('ru-RU', {
                day: 'numeric',
                month: 'long',
                weekday: 'long',
                timeZone: 'UTC',
              })}
              disabled={(!!min && day < min) || (!!max && day > max)}
              onClick={() => onChange(day)}
            >
              {Number(day.slice(8))}
            </button>
          ) : (
            <span key={`pad-${i}`} />
          ),
        )}
      </div>
    </div>
  );
}

/** Поле «ЧЧ:ММ» по Москве: принимает «4:00», «0400», «04.00»; неверное — подсвечено, но не стирается. */
export function TimeInput({
  value,
  onChange,
  label,
  invalid,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  invalid?: boolean;
}) {
  const id = useId();
  return (
    <label className="admin-time" htmlFor={id}>
      <span>{label}</span>
      <Input
        id={id}
        inputMode="numeric"
        autoComplete="off"
        value={value}
        maxLength={5}
        placeholder="04:00"
        aria-invalid={invalid || undefined}
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => {
          const normal = normalizeTime(value);
          if (normal) onChange(normal);
        }}
      />
    </label>
  );
}

/** Момент — по Москве и, если пояс смотрящего другой, по его местному времени. */
export function Both({ ms }: { ms: number }) {
  const local = localZone(ms);
  return (
    <>
      <span>
        {wallText(ms)} {t.msk}
      </span>
      {local && (
        <span className="admin-hint">
          {' '}
          · {t.local} {wallText(ms, local)}
        </span>
      )}
    </>
  );
}

export const SPANS_MIN = [15, 30, 60] as const;

export type RangeState = {
  day: string;
  time: string;
  /** Длительность в минутах — или `null`, если конец задан временем. */
  span: number | null;
  endTime: string;
};

export function initialRange(start: number, span: number | null = 60): RangeState {
  const wall = toMoscow(start);
  return { ...wall, span, endTime: toMoscow(start + (span ?? 60) * 60_000).time };
}

/**
 * Конец окна: `span` минут от начала или время «по» (в тот же день; раньше начала — значит, на следующий).
 */
export function endOf(start: number | null, range: Pick<RangeState, 'span' | 'endTime'>): number | null {
  if (start === null) return null;
  if (range.span !== null) return start + range.span * 60_000;
  const wall = toMoscow(start);
  const end = fromMoscow({ day: wall.day, time: range.endTime });
  if (end === null) return null;
  return end <= start ? end + 24 * 3_600_000 : end;
}

/** Длительность окна: «15 мин», «Указать конец». Кнопки — `aria-pressed`, а не радио: их можно снять. */
export function SpanChoice({
  value,
  onChange,
}: {
  value: number | null;
  onChange: (span: number | null) => void;
}) {
  return (
    <div className="admin-chips" role="group" aria-label={t.length}>
      {SPANS_MIN.map((span) => (
        <button
          key={span}
          type="button"
          className="admin-chip"
          aria-pressed={value === span}
          onClick={() => onChange(span)}
        >
          {duration(span * 60)}
        </button>
      ))}
      <button
        type="button"
        className="admin-chip"
        aria-pressed={value === null}
        onClick={() => onChange(null)}
      >
        {t.custom}
      </button>
    </div>
  );
}

export function problemText(problem: RangeProblem | null): string | null {
  return problem ? (t.problems[problem] ?? null) : null;
}

export { checkRange };

/** День для человека: «9 нояб. 2026» — всегда по-русски, а не по языку браузера («11/09/2026»). */
export function dayText(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Поле даты: кнопка с днём по-русски и календарь под ней. Встроенное `<input type="date">` пишет дату по языку
 * браузера (в английском Chromium — «11/09/2026»), поэтому пульт рисует свой.
 */
export function DateField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: string;
  min?: string;
  max?: string;
  onChange: (day: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  return (
    <div className="admin-date" ref={box}>
      <span className="admin-date__label">{label}</span>
      <button
        type="button"
        className="admin-date__button"
        aria-expanded={open}
        aria-label={`${label}: ${dayText(value)}`}
        onClick={() => setOpen((v) => !v)}
      >
        {dayText(value)}
      </button>
      {open && (
        <div className="admin-date__pop">
          <MonthCalendar
            label={label}
            value={value}
            min={min}
            max={max}
            onChange={(day) => {
              onChange(day);
              setOpen(false);
            }}
          />
        </div>
      )}
    </div>
  );
}
