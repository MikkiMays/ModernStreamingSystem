import { Suspense, useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  ArrowLeftRight,
  CloudOff,
  Hourglass,
  Link2Off,
  LogIn,
  RefreshCw,
  RotateCcw,
  TicketSlash,
  TicketX,
  TimerOff,
  TriangleAlert,
  VideoOff,
} from 'lucide-react';
import { ApiError } from '../api/client';
import type { Admission } from '../api/types';
import { failureText } from '../core/failure';
import { serversFull, type FullWait } from '../core/servers-full';
import { alreadyInMeeting, type ElsewhereMeeting } from '../core/identity';
import type { Meeting, TelegramMeeting } from '../core/meeting';
import { towards, UNKNOWN, type Expectation } from '../core/meeting-mode';
import { readPreferences } from '../core/preferences';
import { WrongMeeting, wrongMeeting } from '../core/wrong-meeting';
import { Button, Field, Input, Logo } from '../ui/kit';
import { applyTheme, readTheme, saveTheme, type Theme } from '../core/theme';
import { lazyPart } from '../ui/lazy-part';
import { BootGate } from '../ui/loader/BootGate';
import { bootPending, FullscreenLoader } from '../ui/loader';
import { FullRetry } from '../ui/ServersFull';
import { MaintenancePage, useMaintenance } from '../ui/MaintenancePage';
import { dropKey, enter, guestKey, heldKey, look, passFromHash, type GuestTicket } from './guest-api';
import { TicketCard } from './TicketCard';
import './guest.css';

const MeetingView = lazyPart(() =>
  import('../ui/MeetingView').then((module) => ({ default: module.MeetingView })),
);

/** Имя гостя во встрече — не длиннее 40 знаков (служба и ядро: 1…40 знаков UTF-16). */
const NAME_MAX = 40;

/** Отказы двери гостя, у которых свой экран (`services/telegram/internal/api/passes.go`). */
type GuestRefusal =
  'TG_PASS_UNKNOWN' | 'TG_PASS_USED' | 'TG_PASS_EXPIRED' | 'TG_MEETING_IDLE' | 'TG_RATE_LIMIT' | 'TG_OFF';
/**
 * Что можно сделать: `none` — ничего, кроме попросить новый пропуск (пропуска нет, он чужой или погас): отказ
 * окончательный, и ключ этого пропуска стирается с устройства; `again` — «Проверить снова» (встреча не идёт); `retry` —
 * «Повторить» (часто, служба не ответила, прочее).
 */
const REFUSALS: Record<GuestRefusal, { icon: ReactNode; way: 'none' | 'again' | 'retry' }> = {
  TG_PASS_UNKNOWN: { icon: <TicketX size={24} />, way: 'none' },
  TG_PASS_USED: { icon: <TicketSlash size={24} />, way: 'none' },
  TG_PASS_EXPIRED: { icon: <TimerOff size={24} />, way: 'none' },
  TG_MEETING_IDLE: { icon: <VideoOff size={24} />, way: 'again' },
  TG_RATE_LIMIT: { icon: <Hourglass size={24} />, way: 'retry' },
  TG_OFF: { icon: <CloudOff size={24} />, way: 'retry' },
};
const known = (code: string): code is GuestRefusal => Object.hasOwn(REFUSALS, code);
/** Отказ ядра об имени — строкой под полем: гость его поправит, билет остаётся. */
const NAME_REFUSALS = new Set(['NAME_INVALID', 'NAME_RESERVED', 'INVALID_REQUEST']);

/** Сжатые пробелы по краям и внутри — как служба (`strings.Fields`). */
const tidy = (name: string) => name.trim().split(/\s+/).filter(Boolean).join(' ');

type Step =
  | { kind: 'incomplete' }
  | { kind: 'looking' }
  | { kind: 'ticket'; ticket: GuestTicket }
  /** `title` — заголовок вместо общего «не вышло»: у отказа, который знает, что человеку делать. */
  | { kind: 'refused'; code: string; title?: string; message: string; retry: () => void }
  | { kind: 'elsewhere'; other: ElsewhereMeeting; name: string }
  /** Все серверы заняты (Р-167): экран ждёт места и пробует сам тем же именем. */
  | { kind: 'full'; wait: FullWait; name: string; leave?: string }
  | { kind: 'room'; meeting: Meeting };

/**
 * Страница гостя `/g#<пропуск>` (шаг 4б, волна 2) — отдельный ленивый чанк приложения, без сессии сервера, профиля
 * устройства и избранного: человек пришёл по ссылке участника беседы Telegram.
 *
 * Пропуск — во фрагменте адреса; его нет — «Ссылка неполная», и запросов нет вовсе. Иначе «что за пропуск»
 * (`passes/look`, пропуск не забирает): билет «Иван приглашает вас во встречу «ДОТА»», имя и «Войти гостем». Вход
 * забирает пропуск за ключом этого устройства (`guest-api.ts`) и открывает встречу экраном `MeetingView` как встречу
 * беседы гостем (`{mode: 'telegram', guest: true}`): без кода, приглашения, звезды, «Встречи беседы» и «Пригласить
 * гостя»; микрофон и камера выключены до первого нажатия. Возвращение после конца встречи — снова вход тем же ключом.
 *
 * Отказы — экраном с текстом по коду: второе устройство с той же ссылкой видит «Пропуск уже использован» без названия
 * встречи и имени пригласившего; «Встреча сейчас не идёт» — «Проверить снова»; «вы уже в другой встрече» — «Выйти
 * оттуда и войти сюда»; «Все серверы сейчас заняты» — ждёт места и пробует сам.
 */
export function GuestPage() {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { staleTime: 30000, retry: 1, refetchOnWindowFocus: false } },
      }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <Guest />
    </QueryClientProvider>
  );
}

function Guest() {
  const { t } = useTranslation();
  const [pass, setPass] = useState(() => passFromHash(location.hash));
  const [step, setStep] = useState<Step>(() => (pass ? { kind: 'looking' } : { kind: 'incomplete' }));
  const [name, setName] = useState(() => readPreferences().name);
  const [busy, setBusy] = useState(false);
  const [nameError, setNameError] = useState('');
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    applyTheme(theme);
    saveTheme(theme);
  }, [theme]);

  // Вставили другую ссылку в ту же вкладку — другой пропуск.
  useEffect(() => {
    const changed = () => setPass(passFromHash(location.hash));
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);

  /** Отказ по пропуску `current` — экраном; `retry` — то, что повторить. Окончательный — ещё и стирает ключ пропуска. */
  const refuse = useCallback((current: string, error: unknown, retry: () => void) => {
    const code = error instanceof ApiError ? error.code : '';
    if (known(code) && REFUSALS[code].way === 'none') void dropKey(current);
    const title = error instanceof WrongMeeting ? error.title : undefined;
    setStep({ kind: 'refused', code, title, message: failureText(error, 'telegram'), retry });
  }, []);

  /** «Что за пропуск» — с ключом этого устройства, если он уже есть: тогда забранный пропуск — снова «Войти гостем». */
  const open = useCallback(
    async (current: string) => {
      setStep({ kind: 'looking' });
      try {
        const ticket = await look(current, await heldKey(current));
        setStep({ kind: 'ticket', ticket });
      } catch (error) {
        refuse(current, error, () => void open(current));
      }
    },
    [refuse],
  );

  useEffect(() => {
    if (pass) void open(pass);
    else setStep({ kind: 'incomplete' });
  }, [pass, open]);

  /**
   * Встреча гостя по пропуску ядра: микрофон и камера выключены до первого нажатия, возвращение — `rejoin`. `expect` —
   * чего ждали от сервера (Р-194); не то — отказ словами, и встречи нет.
   */
  const seat = useCallback(
    async (admission: Admission, expect: Expectation, rejoin: TelegramMeeting['rejoin']) => {
      const wrong = wrongMeeting(admission, expect);
      if (wrong) throw wrong;
      // Метка «этот вход уже кончился» прежнего входа (`Meeting.end`) не должна закрыть новый с порога.
      sessionStorage.removeItem(`cord:ended:${admission.roomId}`);
      const { Meeting } = await import('../core/meeting');
      setStep({
        kind: 'room',
        meeting: new Meeting(
          admission,
          { ...readPreferences().devices, micOn: false, cameraOn: false },
          { mode: 'telegram', guest: true, rejoin },
        ),
      });
    },
    [],
  );

  /**
   * Войти гостем: ключ устройства — заведённый или новый, сохранённый до запроса; ответ, потерянный в пути, не запирает
   * — повтор несёт тот же ключ. `leave` — встреча, из которой ядро выведет.
   */
  const admit = useCallback(
    async (current: string, who: string, leave?: string): Promise<void> => {
      setBusy(true);
      setNameError('');
      try {
        const key = await guestKey(current);
        const entry = (away?: string): Promise<Admission> => enter(current, who, key, away);
        // Билет встречи не называет: какая она, гость узнаёт из ответа.
        await seat(await entry(leave), UNKNOWN, entry);
      } catch (error) {
        const other = alreadyInMeeting(error);
        const wait = serversFull(error);
        if (wait) setStep({ kind: 'full', wait, name: who, leave });
        else if (other) setStep({ kind: 'elsewhere', other, name: who });
        else if (error instanceof ApiError && NAME_REFUSALS.has(error.code))
          setNameError(failureText(error, 'telegram'));
        else refuse(current, error, () => void admit(current, who, leave));
      } finally {
        setBusy(false);
      }
    },
    [refuse, seat],
  );

  /** Ушли из встречи («Выйти», «На главную» экрана конца) — снова билет: пропуск этого устройства пускает и дальше. */
  const leave = (meeting: Meeting) => {
    meeting.dispose();
    if (pass) void open(pass);
  };
  /** «Вернуться во встречу» после её конца — тем же пропуском, именем и ключом. */
  const comeback = (meeting: Meeting) => {
    const rejoin = meeting.context?.rejoin;
    meeting.dispose();
    if (!pass || !rejoin) return;
    setStep({ kind: 'looking' });
    // Пропуск выдан в одну встречу: другой его ответ быть не может.
    const expect = towards(meeting.admission.roomId);
    void rejoin()
      .then((admission) => seat(admission, expect, rejoin))
      .catch((error: unknown) => {
        const wait = serversFull(error);
        if (wait) setStep({ kind: 'full', wait, name: tidy(name) });
        else refuse(pass, error, () => void open(pass));
      });
  };

  const closed = useMaintenance(() => {
    if (step.kind !== 'room' && pass) void open(pass);
  });
  if (closed && step.kind !== 'room')
    return (
      <>
        <MaintenancePage state={closed} />
        <BootGate />
      </>
    );

  switch (step.kind) {
    case 'looking':
      // Первый запрос идёт под статичной загрузкой страницы; дальше — та же сцена загрузки, уже из React.
      return bootPending() ? null : <FullscreenLoader ready={false} label={t(($) => $.guest.loading)} />;
    case 'incomplete':
      return (
        <GuestScreen
          icon={<Link2Off size={24} />}
          title={t(($) => $.guest.incomplete.title)}
          body={t(($) => $.guest.incomplete.body)}
        />
      );
    case 'refused': {
      const refusal = known(step.code) ? REFUSALS[step.code] : null;
      return (
        <GuestScreen
          icon={refusal?.icon ?? <TriangleAlert size={24} />}
          title={
            refusal
              ? t(($) => $.guest.refused[step.code as GuestRefusal].title)
              : (step.title ?? t(($) => $.guest.refused.failed))
          }
          body={refusal ? t(($) => $.guest.refused[step.code as GuestRefusal].body) : step.message}
        >
          {refusal?.way === 'again' && (
            <Button variant="primary" size="lg" icon={<RefreshCw />} onClick={step.retry}>
              {t(($) => $.guest.again)}
            </Button>
          )}
          {(!refusal || refusal.way === 'retry') && (
            <Button variant="primary" size="lg" icon={<RotateCcw />} onClick={step.retry}>
              {t(($) => $.guest.retry)}
            </Button>
          )}
        </GuestScreen>
      );
    }
    case 'elsewhere':
      return (
        <GuestScreen
          icon={<ArrowLeftRight size={24} />}
          title={t(($) => $.meeting.elsewhere.title, { title: step.other.title })}
          body={t(($) => $.telegram.elsewhere.body)}
        >
          <Button
            variant="primary"
            size="lg"
            icon={<LogIn />}
            loading={busy}
            onClick={() => pass && void admit(pass, step.name, step.other.roomId)}
          >
            {t(($) => $.meeting.elsewhere.move)}
          </Button>
          <Button size="lg" icon={<ArrowLeft />} onClick={() => pass && void open(pass)}>
            {t(($) => $.guest.back)}
          </Button>
        </GuestScreen>
      );
    case 'full':
      return (
        <GuestScreen
          icon={<Hourglass size={24} />}
          title={t(($) => $.serversFull.title)}
          body={t(($) => $.serversFull.body)}
        >
          <FullRetry
            wait={step.wait}
            busy={busy}
            onRetry={() => pass && void admit(pass, step.name, step.leave)}
          />
          <Button size="lg" icon={<ArrowLeft />} disabled={busy} onClick={() => pass && void open(pass)}>
            {t(($) => $.guest.back)}
          </Button>
        </GuestScreen>
      );
    case 'ticket':
      return (
        <Ticket
          ticket={step.ticket}
          name={name}
          onName={(next) => {
            setName(next);
            setNameError('');
          }}
          error={nameError}
          busy={busy}
          onEnter={() => pass && void admit(pass, tidy(name))}
        />
      );
    case 'room':
      return (
        <Suspense fallback={null}>
          <MeetingView
            meeting={step.meeting}
            onHome={() => leave(step.meeting)}
            onReturn={() => comeback(step.meeting)}
            theme={theme}
            setTheme={setTheme}
          />
          {closed && <MaintenancePage state={closed} />}
          <BootGate />
        </Suspense>
      );
  }
}

/** Билет: кто приглашает и куда — сверху, за линией отрыва — имя и «Войти гостем»; под билетом — что пропуск личный. */
function Ticket({
  ticket,
  name,
  onName,
  error,
  busy,
  onEnter,
}: {
  ticket: GuestTicket;
  name: string;
  onName: (name: string) => void;
  error: string;
  busy: boolean;
  onEnter: () => void;
}) {
  const { t } = useTranslation();
  const heading = useId();
  return (
    <main className="guest-page">
      <Logo className="guest-page__logo" />
      <section className="guest-page__ticket" aria-labelledby={heading}>
        <TicketCard
          along="column"
          lead={
            <h1 id={heading} className="guest-page__title">
              {ticket.inviter
                ? t(($) => $.guest.title, { inviter: ticket.inviter, title: ticket.title })
                : t(($) => $.guest.anonymous, { title: ticket.title })}
            </h1>
          }
          aside={
            <form
              className="guest-page__form"
              onSubmit={(event) => {
                event.preventDefault();
                if (tidy(name) && !busy) onEnter();
              }}
            >
              <Field label={t(($) => $.guest.name)} error={error || undefined}>
                <Input
                  value={name}
                  maxLength={NAME_MAX}
                  autoComplete="nickname"
                  enterKeyHint="go"
                  onChange={(event) => onName(event.target.value)}
                />
              </Field>
              <Button
                type="submit"
                variant="primary"
                size="lg"
                full
                icon={<LogIn />}
                loading={busy}
                disabled={!tidy(name)}
              >
                {t(($) => $.guest.enter)}
              </Button>
            </form>
          }
        />
        <p className="guest-page__note">{t(($) => $.guest.personal)}</p>
      </section>
      <BootGate />
    </main>
  );
}

/** Экран без билета — ссылка неполная, отказ, «вы уже в другой встрече»: знак, заголовок, пояснение и действия. */
function GuestScreen({
  icon,
  title,
  body,
  children,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  children?: ReactNode;
}) {
  const heading = useId();
  return (
    <main className="guest-page">
      <Logo className="guest-page__logo" />
      <section className="guest-page__card" aria-labelledby={heading}>
        <span className="guest-page__icon" aria-hidden="true">
          {icon}
        </span>
        <h1 id={heading}>{title}</h1>
        <p>{body}</p>
        {children && <div className="guest-page__actions">{children}</div>}
      </section>
      <BootGate />
    </main>
  );
}
