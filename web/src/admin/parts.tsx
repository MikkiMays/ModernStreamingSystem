import { useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, FlaskConical, RefreshCw } from 'lucide-react';
import { Button, Dialog, Field, Input } from './kit';
import type { Environment, Machine } from './api';
import { text } from '../i18n/admin/ru';
import { failureText } from './api';
import { EnvironmentTag } from './EnvironmentSwitch';

/*
  Детали пульта (R220): один набор на все разделы — панель, ряд величин, плашка состояния, строка отказа, пустое
  состояние, скелет и опасное подтверждение. Цвет здесь никогда не единственный носитель смысла: у состояния есть
  слово, у отказа — значок и текст.
*/

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'accent';

/** Ряд величин: число крупно, подпись под ним; между величинами — волосок, а не карточка. */
export function Stats({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={['admin-stats', className].filter(Boolean).join(' ')}>{children}</dl>;
}

export function Stat({
  value,
  label,
  tone,
  compact,
  note,
}: {
  value: ReactNode;
  label: ReactNode;
  tone?: Exclude<Tone, 'neutral' | 'accent'>;
  /** Значение — слова, а не число: мельче и с переносом. */
  compact?: boolean;
  /** Мелкая строка под подписью: «из 812», «за 30 дней». */
  note?: ReactNode;
}) {
  return (
    <div className="admin-stat" data-tone={tone} data-compact={compact || undefined}>
      <dt className="admin-stat__label">{label}</dt>
      <dd className="admin-stat__value">{value}</dd>
      {note && <dd className="admin-stat__note">{note}</dd>}
    </div>
  );
}

/** Панель раздела: заголовок, пояснение, действия справа, тело. `flush` — тело без отступов (таблица во всю ширину). */
export function Panel({
  title,
  description,
  actions,
  children,
  className,
  flush,
  id,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  flush?: boolean;
  id?: string;
}) {
  return (
    <section
      id={id}
      className={['admin-panel', className].filter(Boolean).join(' ')}
      data-flush={flush || undefined}
    >
      <header className="admin-panel__head">
        <div className="admin-panel__titles">
          <h2>{title}</h2>
          {description && <p className="admin-panel__description">{description}</p>}
        </div>
        {actions && <div className="admin-panel__actions">{actions}</div>}
      </header>
      <div className="admin-panel__body">{children}</div>
    </section>
  );
}

/** Плашка состояния: точка и слово — «выполняется», «сбой», «на связи». */
export function Pill({
  tone = 'neutral',
  children,
  title,
  dot = false,
}: {
  tone?: Tone;
  children: ReactNode;
  title?: string;
  dot?: boolean;
}) {
  return (
    <span className="admin-pill" data-tone={tone} title={title}>
      {dot && <span className="admin-pill__dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

/** Точка состояния рядом с именем; слово для диктора — `label`. */
export function Dot({ state, label }: { state: 'ok' | 'bad' | 'warn' | 'unknown'; label?: string }) {
  return (
    <>
      <span className="admin-dot" data-state={state} aria-hidden="true" />
      {label && <span className="sr-only">{label}</span>}
    </>
  );
}

/** Красная строка отказа с кнопкой «Повторить»; данные прошлого обновления остаются на экране с пометкой времени. */
export function ErrorLine({
  error,
  onRetry,
  updatedAt,
}: {
  error: unknown;
  onRetry?: () => void;
  /** Когда данные на экране были получены (мс) — «данные на 14:05». */
  updatedAt?: number;
}) {
  if (!error) return null;
  return (
    <div className="admin-error" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <span>
        {failureText(error)}
        {updatedAt ? (
          <span className="admin-error__stale">
            {' '}
            · {text.app.staleAt} {when(updatedAt / 1000)}
          </span>
        ) : null}
      </span>
      {onRetry && (
        <Button variant="quiet" size="sm" icon={<RefreshCw size={16} />} onClick={onRetry}>
          {text.app.retry}
        </Button>
      )}
    </div>
  );
}

/** Пусто — одна фраза и, если уместно, одно действие. */
export function Empty({
  children,
  action,
  icon,
}: {
  children: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="admin-empty">
      {icon && (
        <span className="admin-empty__icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <p>{children}</p>
      {action}
    </div>
  );
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="admin-skeleton" aria-busy="true" aria-label={text.app.loading} role="status">
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  );
}

/**
 * Опасное подтверждение: заголовок-глагол, последствия, при `confirmWord` — поле, куда надо напечатать имя;
 * красная кнопка «вживую» и, если операция это умеет, кнопка «Сухой прогон».
 */
export function Confirm({
  open,
  onOpenChange,
  title,
  warning,
  children,
  confirmWord,
  confirmLabel,
  dryRun,
  danger = true,
  busy,
  error,
  disabled,
  environment,
  guard,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  warning?: ReactNode;
  children?: ReactNode;
  confirmWord?: string;
  confirmLabel: string;
  /** Кнопка «Сухой прогон»: та же операция без выполнения. */
  dryRun?: () => void;
  danger?: boolean;
  busy?: boolean;
  error?: unknown;
  /** Ввод в диалоге неверен — главная кнопка недоступна (почему — сказано в самом диалоге). */
  disabled?: boolean;
  /** Среда машины, над которой действие: первой строкой диалога — какая это среда. */
  environment?: Environment;
  /**
   * Опасное действие вживую (выкатка, откат, обновление и удаление узла, работы сейчас): на продукте главная кнопка
   * ждёт, пока напечатан его сайт, — выкатку продукта не нажать, думая, что это стенд.
   */
  guard?: boolean;
  onConfirm: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [typedSite, setTypedSite] = useState('');
  useEffect(() => {
    if (!open) {
      setTyped('');
      setTypedSite('');
    }
  }, [open]);
  const site = guard && environment === 'product' ? text.env.sites.product : undefined;
  const ready = (!confirmWord || typed.trim() === confirmWord) && (!site || typedSite.trim() === site);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      size="md"
      closeLabel={text.app.close}
      footer={
        <>
          <Button variant="quiet" onClick={() => onOpenChange(false)}>
            {text.app.cancel}
          </Button>
          {dryRun && (
            <Button variant="secondary" onClick={dryRun} disabled={busy}>
              {text.app.dryRun}
            </Button>
          )}
          <Button
            variant={danger ? 'danger' : 'primary'}
            icon={danger ? <AlertTriangle size={16} /> : undefined}
            onClick={onConfirm}
            disabled={!ready || disabled}
            loading={busy}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="admin-confirm">
        {environment && (
          <p className="admin-confirm__env" data-env={environment}>
            <EnvironmentTag environment={environment} />
            <span>{text.env.about[environment]}</span>
          </p>
        )}
        {warning && (
          <p className="admin-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{warning}</span>
          </p>
        )}
        {children}
        {confirmWord && (
          <Field label={`${text.nodes.confirmName}: ${confirmWord}`}>
            <Input value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" />
          </Field>
        )}
        {site && (
          <Field label={text.env.confirmProduct(site)}>
            <Input
              value={typedSite}
              onChange={(event) => setTypedSite(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        )}
        <ErrorLine error={error} />
      </div>
    </Dialog>
  );
}

/** Русские формы числа: `plural(3, ['встреча', 'встречи', 'встреч'])` → «встречи». */
export function plural(n: number, forms: readonly [string, string, string]): string {
  const rule = new Intl.PluralRules('ru-RU').select(Math.abs(n));
  return rule === 'one' ? forms[0] : rule === 'few' ? forms[1] : forms[2];
}

export function when(ts: number | null | undefined, withDate = false): string {
  if (!ts) return '—';
  const date = new Date(ts * 1000);
  return withDate
    ? date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export function iso(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)} %`;
}

/**
 * Объём — в единицах по величине: «48 МБ», «1,3 ГБ», «2,1 ТБ». Имя прежнее (раньше всегда ГБ, и малые контейнеры
 * показывали «0.0 ГБ»). Дробь — русская запятая, одна цифра до 10 единиц.
 */
export function gigabytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const units: [number, string][] = [
    [1e12, text.units.tb],
    [1e9, text.units.gb],
    [1e6, text.units.mb],
    [1e3, text.units.kb],
  ];
  const [scale, unit] = units.find(([size]) => Math.abs(value) >= size) ?? [1e6, text.units.mb];
  const scaled = value / scale;
  return `${number(scaled, Math.abs(scaled) < 10 ? 1 : 0)} ${unit}`;
}

export const bytes = gigabytes;

/** Число по-русски: пробел между разрядами, запятая в дроби, не больше `digits` знаков после неё. */
export function number(value: number, digits = 0): string {
  return value.toLocaleString('ru-RU', { maximumFractionDigits: digits });
}

/**
 * Длительность: «45 мин», «3 ч 12 мин», а от двух суток — днями: «16 дн. 9 ч» (было «393 ч 23 мин»). Меньше
 * минуты — «меньше минуты»: «0 мин» читалось как «ничего».
 */
export function duration(seconds: number): string {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 2)
    return hours % 24
      ? `${days} ${text.units.days} ${hours % 24} ${text.units.hours}`
      : `${days} ${text.units.days}`;
  if (hours)
    return minutes % 60
      ? `${hours} ${text.units.hours} ${minutes % 60} ${text.units.minutes}`
      : `${hours} ${text.units.hours}`;
  return minutes ? `${minutes} ${text.units.minutes}` : text.units.underMinute;
}

/** Короткое имя машины для выбора и подписей: «main · ядро продукта». Полное название — подсказкой. */
export function machineLabel(machine: Pick<Machine, 'id' | 'role' | 'product'>): string {
  const role = text.map.roles[machine.role];
  return [machine.id, role, machine.product].filter(Boolean).join(' · ');
}

/**
 * Имя машины в списках и заголовках: короткий `id` жирным, длинное название — рядом и обрезается многоточием
 * (целиком — в подсказке). Раньше длинное «Продукт cord.online: ядро и узел main (Германия)» ломало заголовки.
 */
export function MachineName({
  machine,
  as = 'span',
}: {
  machine: Pick<Machine, 'id' | 'title'>;
  as?: 'span' | 'h2' | 'h3';
}) {
  const Tag = as;
  return (
    <Tag className="admin-mname" title={machine.title}>
      <strong className="admin-mname__id">{machine.id}</strong>
      {machine.title && machine.title !== machine.id && (
        <span className="admin-mname__title">{machine.title}</span>
      )}
    </Tag>
  );
}

/** Код отказа ядра словами оператора; неизвестный код — как есть. */
export function codeLabel(code: string): string {
  return text.codes[code] ?? code;
}

/** Код отказа: слова, а сам код — мелко рядом (по нему ищут в журнале). */
export function CodeName({ code }: { code: string }) {
  const label = text.codes[code];
  return label ? (
    <span className="admin-errcode">
      {label} <code>{code}</code>
    </span>
  ) : (
    <code className="admin-errcode__raw">{code}</code>
  );
}

/**
 * Опасная зона панели: действие, которое сразу затрагивает людей (начать работы, удалить узел, выкатить вживую), —
 * отдельно от обычных кнопок, со словами о последствиях. Само действие всё равно спрашивает подтверждение.
 */
export function DangerZone({
  title,
  description,
  action,
}: {
  title: ReactNode;
  description: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="admin-danger" role="group" aria-label={typeof title === 'string' ? title : undefined}>
      <div className="admin-danger__text">
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
      <div className="admin-danger__action">{action}</div>
    </div>
  );
}

/**
 * Честная плашка «только пробный прогон»: на машине без SSH (у `main` пульт живёт на ней самой) кнопки показывают
 * план и пишут его в журнал, но на машине ничего не меняют. Говорится до нажатия, а не в итоге задачи.
 */
export function DryRunNote({ machine }: { machine: string }) {
  return (
    <p className="admin-notice" role="note">
      <FlaskConical size={16} aria-hidden="true" />
      <span>{text.app.dryRunNote(machine)}</span>
    </p>
  );
}

/** Адрес (узла, входа в журнале) — по кнопке: на снимках экрана и при показе экрана он не нужен. */
export function Address({ ip }: { ip: string }) {
  const [shown, setShown] = useState(false);
  return shown ? (
    <span className="admin-sub">
      <code>{ip}</code>
    </span>
  ) : (
    <button type="button" className="admin-reveal" onClick={() => setShown(true)}>
      {text.nodes.showAddress}
    </button>
  );
}
