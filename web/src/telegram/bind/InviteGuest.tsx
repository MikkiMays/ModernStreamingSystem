import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Check,
  Copy,
  LoaderCircle,
  RotateCw,
  Share2,
  Ticket,
  TicketCheck,
  TicketPlus,
  UserCheck,
} from 'lucide-react';
import { ApiError } from '../../api/client';
import { failureText, FriendlyError } from '../../core/failure';
import { TicketCard } from '../../guest/TicketCard';
import { locale, type Translate } from '../../i18n';
import { Button, Drawer } from '../../ui/kit';
import type { TelegramApi, TelegramPass, TelegramPassIssued, TelegramPasses, TelegramRole } from '../api';
import './bind.css';

/** Пропусков на участника встречи за сутки (служба: `passesPerMember`) — знаменатель «осталось N из 10». */
export const PASSES_PER_MEMBER = 10;

type Data =
  { kind: 'loading' } | { kind: 'failed'; message: string } | { kind: 'ready'; list: TelegramPasses };

/** Сколько ещё можно выдать: свой остаток, но не больше остатка всей встречи. */
const leftOf = (list: TelegramPasses) => Math.max(0, Math.min(list.left.mine, list.left.meeting));

/**
 * Пропуск в списке: ждёт гостя, забран без входа (ссылку открыли, а ядро гостя не впускало — встреча не шла, имя не
 * приняли) или гость вошёл — только тогда «Имя, во встрече». Имени до входа служба не знает.
 */
function stateOf(pass: TelegramPass): 'waiting' | 'claimed' | 'entered' {
  if (pass.state === 'waiting') return 'waiting';
  return pass.entered && pass.guest ? 'entered' : 'claimed';
}

/** Срок пропуска: время, а не сегодня — ещё и день («14 дек.»). Часы — встречи (`now`), язык — каталога. */
function deadline(t: Translate, at: string, now: number): { time: string; day: string | null } {
  const date = new Date(at);
  const today = new Date(now).toDateString() === date.toDateString();
  return {
    time: new Intl.DateTimeFormat(locale(t), { hour: '2-digit', minute: '2-digit' }).format(date),
    day: today ? null : new Intl.DateTimeFormat(locale(t), { day: 'numeric', month: 'short' }).format(date),
  };
}

/**
 * Лист «Пригласить гостя» (шаг 4б, волна 2) — из списка людей встречи беседы и из листа «Встреча беседы». Пропуск
 * выдаёт любой участник беседы: 10 на участника и 50 на встречу за сутки.
 *
 * Открыли — только список (остаток суток, свои пропуски и «Отозвать»): открыть лист ради списка или отзыва суточный
 * предел не тратит (Ruling 23). Пропуск выдаёт явная кнопка «Создать ссылку» наверху листа. Ссылку служба отдаёт один
 * раз (у неё — только хэш), поэтому выданная, пока её не забрали, живёт в листе до конца встречи: открыли лист снова —
 * та же ссылка; второму гостю — «Ещё пропуск».
 *
 * Билет — `TicketCard`: «Пропуск во встречу «…»» и ссылка, на корешке — до какого времени войти. «Поделиться» —
 * системным листом (`navigator.share`, нет — кнопки нет), «Скопировать ссылку» — в буфер; то и другое «отрывает»
 * корешок. Ниже — свои пропуски (админу беседы — все, с тем, кто приглашает): ждёт гостя, забран без входа (имени
 * гостя служба не знает, пока ядро его не впустило) или «Имя, во встрече» — только у вошедшего; «Отозвать» — вторым
 * шагом с именем гостя в вопросе; `--danger` — только у подтверждения.
 */
export function InviteGuest({
  open,
  onOpenChange,
  api,
  title,
  role,
  now,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api: Pick<TelegramApi, 'issuePass' | 'passes' | 'revokePass'>;
  /** Название встречи — на билете. */
  title: string;
  role: TelegramRole;
  /** Часы встречи (мс эпохи): срок пропуска — по ним. */
  now: () => number;
}) {
  const { t } = useTranslation();
  const ask = useId();
  const [data, setData] = useState<Data>({ kind: 'loading' });
  const [issued, setIssued] = useState<TelegramPassIssued | null>(null);
  const [busy, setBusy] = useState<'issue' | 'revoke' | null>(null);
  const [asking, setAsking] = useState<TelegramPass | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [torn, setTorn] = useState(false);
  // «Повторить» после отказа списка — тот же путь, что открытие листа.
  const [round, setRound] = useState(0);
  // Одна выдача за раз: двойное нажатие и открытие листа во время выдачи не тратят второй пропуск.
  const issuing = useRef(false);

  /** Выдать пропуск и перечитать список (новый пропуск в нём, остаток меньше). */
  const issue = async (): Promise<void> => {
    if (issuing.current) return;
    issuing.current = true;
    setBusy('issue');
    setError('');
    setNote('');
    let refusal: unknown = null;
    try {
      setIssued(await api.issuePass());
      setTorn(false);
    } catch (problem) {
      refusal = problem;
    }
    try {
      const list = await api.passes();
      setData({ kind: 'ready', list });
      // Суточный предел — это не ошибка: его говорит строка остатка. Предел попыток (часто нажимали) — словами.
      const limited = refusal instanceof ApiError && refusal.code === 'TG_RATE_LIMIT' && leftOf(list) === 0;
      if (refusal && !limited) setError(failureText(refusal, 'telegram'));
    } catch (problem) {
      setError(failureText(refusal ?? problem, 'telegram'));
    } finally {
      issuing.current = false;
      setBusy(null);
    }
  };

  // Открыли лист — список заново (гость мог войти, пропуск — истечь); выданная ссылка остаётся, пока её не забрали.
  // Пропуск открытие не выдаёт: его выдаёт «Создать ссылку».
  useEffect(() => {
    if (!open) return;
    let live = true;
    setAsking(null);
    setError('');
    setNote('');
    setTorn(false);
    setData((now) => (now.kind === 'ready' ? now : { kind: 'loading' }));
    void api.passes().then(
      (list) => {
        if (!live) return;
        setData({ kind: 'ready', list });
        const waiting =
          issued && list.passes.some((pass) => pass.id === issued.id && pass.state === 'waiting');
        if (!waiting) setIssued(null);
      },
      (problem: unknown) => {
        if (live) setData({ kind: 'failed', message: failureText(problem, 'telegram') });
      },
    );
    return () => {
      live = false;
    };
  }, [open, round]);

  const copy = async () => {
    if (!issued) return;
    setError('');
    try {
      if (!navigator.clipboard?.writeText)
        throw new FriendlyError(
          t(($) => $.telegram.guests.copyFailed),
          'unsupported',
        );
      await navigator.clipboard.writeText(issued.url);
      setTorn(true);
      setNote(t(($) => $.telegram.guests.copied));
    } catch (problem) {
      setNote('');
      setError(
        failureText(
          problem,
          'telegram',
          t(($) => $.telegram.guests.copyFailed),
        ),
      );
    }
  };

  const ticketName = `${t(($) => $.telegram.guests.passTo)} ${t(($) => $.telegram.guests.quoted, { title })}`;
  const share = async () => {
    if (!issued) return;
    setError('');
    try {
      await navigator.share({ title: ticketName, url: issued.url });
      setTorn(true);
    } catch (problem) {
      // Закрыли системный лист — не ошибка.
      if (problem instanceof DOMException && problem.name === 'AbortError') return;
      setError(failureText(problem, 'telegram'));
    }
  };

  const revoke = async (pass: TelegramPass) => {
    if (busy) return;
    setBusy('revoke');
    setError('');
    try {
      await api.revokePass(pass.id);
    } catch (problem) {
      // Пропуска уже нет (отозвал другой админ, кончился) — то же, чего и хотели.
      if (!(problem instanceof ApiError && problem.code === 'TG_PASS_UNKNOWN')) {
        setError(failureText(problem, 'telegram'));
        setBusy(null);
        return;
      }
    }
    setData((now) =>
      now.kind === 'ready'
        ? {
            kind: 'ready',
            list: { ...now.list, passes: now.list.passes.filter((item) => item.id !== pass.id) },
          }
        : now,
    );
    if (issued?.id === pass.id) setIssued(null);
    setAsking(null);
    setNote(t(($) => $.telegram.guests.revoked));
    setBusy(null);
  };

  const clock = now();
  let body;
  if (asking) {
    const kind = stateOf(asking);
    const name = asking.guest ?? '';
    body = (
      <section className="tg-sheet__ask" aria-labelledby={ask}>
        <h3 id={ask}>
          {kind === 'entered'
            ? t(($) => $.telegram.guests.askUsed, { name })
            : kind === 'claimed'
              ? t(($) => $.telegram.guests.askClaimed)
              : t(($) => $.telegram.guests.askWaiting)}
        </h3>
        <p>
          {kind === 'entered'
            ? t(($) => $.telegram.guests.askUsedText, { name })
            : t(($) => $.telegram.guests.askWaitingText)}
        </p>
        <div className="tg-sheet__pair">
          <Button
            size="lg"
            disabled={busy === 'revoke'}
            onClick={() => {
              setAsking(null);
              setError('');
            }}
          >
            {t(($) => $.common.cancel)}
          </Button>
          <Button variant="danger" size="lg" loading={busy === 'revoke'} onClick={() => void revoke(asking)}>
            {t(($) => $.telegram.guests.revoke)}
          </Button>
        </div>
        {error && (
          <p className="tg-bind-note tg-bind-note--error" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  } else if (data.kind === 'failed')
    body = (
      <>
        <p className="tg-bind-note tg-bind-note--error" role="alert">
          {data.message}
        </p>
        <Button icon={<RotateCw />} onClick={() => setRound((count) => count + 1)}>
          {t(($) => $.telegram.connect.retry)}
        </Button>
      </>
    );
  else if (data.kind === 'loading')
    body = (
      <p className="tg-bind-note" role="status">
        <LoaderCircle size={16} className="spin" aria-hidden="true" /> {t(($) => $.telegram.connect.loading)}
      </p>
    );
  else {
    const left = leftOf(data.list);
    const until = issued ? deadline(t, issued.expiresAt, clock) : null;
    body = (
      <>
        {issued && until ? (
          <>
            <TicketCard
              className="tg-invite__ticket"
              torn={torn}
              lead={
                <>
                  <span className="tg-invite__what">{t(($) => $.telegram.guests.passTo)}</span>
                  <b className="tg-invite__title">{t(($) => $.telegram.guests.quoted, { title })}</b>
                </>
              }
              aside={
                <>
                  <small>{t(($) => $.telegram.guests.until)}</small>
                  <b className="tg-invite__time">{until.time}</b>
                  {until.day && <small>{until.day}</small>}
                </>
              }
            >
              <span className="tg-invite__link">{issued.url}</span>
            </TicketCard>
            <div className="tg-sheet__pair">
              {typeof navigator.share === 'function' && (
                <Button size="lg" icon={<Share2 />} onClick={() => void share()}>
                  {t(($) => $.telegram.guests.share)}
                </Button>
              )}
              <Button variant="primary" size="lg" icon={<Copy />} onClick={() => void copy()}>
                {t(($) => $.telegram.guests.copy)}
              </Button>
            </div>
            <p className="tg-invite__single">{t(($) => $.telegram.guests.single)}</p>
          </>
        ) : (
          left > 0 && (
            <>
              <Button
                variant="primary"
                size="lg"
                full
                icon={<TicketPlus />}
                loading={busy === 'issue'}
                onClick={() => void issue()}
              >
                {t(($) => $.telegram.guests.create)}
              </Button>
              <p className="tg-invite__single">{t(($) => $.telegram.guests.single)}</p>
            </>
          )
        )}
        {note && (
          <p className="tg-sheet__done" role="status">
            <Check size={16} aria-hidden="true" />
            {note}
          </p>
        )}
        {error && (
          <p className="tg-bind-note tg-bind-note--error" role="alert">
            {error}
          </p>
        )}
        <section className="tg-invite__passes" aria-labelledby={`${ask}-list`}>
          <div className="tg-invite__head">
            <h3 id={`${ask}-list`}>
              {role === 'admin' ? t(($) => $.telegram.guests.all) : t(($) => $.telegram.guests.mine)}
            </h3>
            <span>{t(($) => $.telegram.guests.left, { left, total: PASSES_PER_MEMBER })}</span>
          </div>
          {left === 0 && <p className="tg-invite__limit">{t(($) => $.telegram.guests.limit)}</p>}
          {data.list.passes.length > 0 && (
            <ul className="tg-invite__list">
              {data.list.passes.map((pass) => {
                const { time, day } = deadline(t, pass.expiresAt, clock);
                const when = day ? `${day}, ${time}` : time;
                const kind = stateOf(pass);
                return (
                  <li key={pass.id} className="tg-invite__row">
                    <span className="tg-invite__sign" aria-hidden="true">
                      {kind === 'entered' ? (
                        <UserCheck size={16} />
                      ) : kind === 'claimed' ? (
                        <TicketCheck size={16} />
                      ) : (
                        <Ticket size={16} />
                      )}
                    </span>
                    <span className="tg-invite__text">
                      <b>
                        {kind === 'entered'
                          ? t(($) => $.telegram.guests.used, { name: pass.guest ?? '' })
                          : kind === 'claimed'
                            ? t(($) => $.telegram.guests.claimed)
                            : t(($) => $.telegram.guests.waiting, { time: when })}
                      </b>
                      {!pass.mine && pass.inviter && (
                        <small>{t(($) => $.telegram.guests.from, { name: pass.inviter })}</small>
                      )}
                    </span>
                    <Button
                      size="sm"
                      aria-label={
                        kind === 'entered'
                          ? t(($) => $.telegram.guests.revokeUsed, { name: pass.guest ?? '' })
                          : kind === 'claimed'
                            ? t(($) => $.telegram.guests.revokeClaimed)
                            : t(($) => $.telegram.guests.revokeWaiting, { time: when })
                      }
                      onClick={() => {
                        setNote('');
                        setError('');
                        setAsking(pass);
                      }}
                    >
                      {t(($) => $.telegram.guests.revoke)}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
          {issued && left > 0 && (
            <Button
              variant="quiet"
              size="lg"
              icon={<TicketPlus />}
              className="tg-invite__more"
              loading={busy === 'issue'}
              onClick={() => void issue()}
            >
              {t(($) => $.telegram.guests.more)}
            </Button>
          )}
        </section>
      </>
    );
  }

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title={t(($) => $.telegram.guests.invite)}
      className="tg-sheet tg-invite"
    >
      {body}
    </Drawer>
  );
}
