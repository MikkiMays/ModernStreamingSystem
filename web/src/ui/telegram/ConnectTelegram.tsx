import { useEffect, useId, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { useTranslation } from 'react-i18next';
import {
  Check,
  Copy,
  ExternalLink,
  LoaderCircle,
  Pencil,
  RotateCw,
  Send,
  Unlink,
  UserCheck,
  UserX,
} from 'lucide-react';
import { ApiError } from '../../api/client';
import { failureText } from '../../core/failure';
import {
  retryAfter,
  type TelegramBinder,
  type TelegramLinkApi,
  type TelegramLinkCode,
  type TelegramLinkStatus,
} from '../../core/telegram-link';
import { locale, type Translate } from '../../i18n';
import { PlaceSign, placeTitle } from '../../telegram/Place';
import { paint } from '../brands';
import { Button, Dialog } from '../kit';
import './connect-telegram.css';

/**
 * Панель «Подключить Telegram» встречи Cord (шаг 4б, задача 6): создатель отдаёт встречу беседе Telegram.
 *
 * Три состояния, одно на экране:
 * - **согласие** — что будет: встреча станет встречей беседы, код перестанет пускать посторонних, название встречи
 *   станет названием беседы (решение владельца — предупредить до привязки). Код служба выдаёт только по «Получить код»;
 * - **код** — QR (ссылка Mini App с длинным кодом) и короткий код, «Скопировать», обратный отсчёт по часам встречи,
 *   «Обновить код», шаги и «Добавить Cord в беседу» (`startgroup`). Пока код жив, панель раз в `interval` секунд
 *   спрашивает службу, не привязали ли (только пока страница на экране); `429` — молча ждёт `Retry-After`; `403` —
 *   права больше нет (окно сменили «Это я», Ruling 38) — панель закрывается без ошибки. Закрыли панель с живым
 *   кодом — код отменён;
 * - **привязано** — знак и имя места, кто и когда привязал; «Это я» (вторым шагом, с именем привязавшего) или «Больше
 *   не входить организатором из Telegram»; «Отвязать» — вторым шагом, с названием беседы или темы.
 *
 * «Больше не входить организатором из Telegram» внутри Telegram не предлагается (Ruling 7): сеанс Mini App и есть вход
 * организатором из Telegram — снятие закрыло бы само это окно, а вернуться организатор смог бы только из избранного в
 * Cord. Вместо кнопки — строка, где это сделать.
 *
 * Ядро объявило, что встреча привязана или отвязана (`bound` — `titleLocked` снимка), — состояние перечитывается сразу.
 */
export interface ConnectTelegramProps {
  api: TelegramLinkApi;
  /** Снимок встречи говорит «привязана» (`titleLocked`). */
  bound: boolean;
  /** Панель открыта в Mini App (встреча, вошедшая из Telegram). */
  telegramSession?: boolean;
  /** Часы встречи (мс эпохи): срок кода — по часам службы, а не устройства. */
  now?: () => number;
  /** Права больше нет — панель закрывается. */
  onGone: () => void;
}

type View =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'consent'; unbound?: boolean }
  | { kind: 'code'; code: TelegramLinkCode; dead?: boolean }
  | { kind: 'bound'; status: TelegramLinkStatus; fresh?: boolean };

type Busy = 'issue' | 'host' | 'unhost' | 'unbind';

const expiry = (code: { expiresAt: string }) => Date.parse(code.expiresAt);

/**
 * Живой код встречи — этот же: срок в ответе выдачи и в учёте службы — одно значение, но может прийти с разной
 * точностью (доли секунды). Другой срок — код сменили в другом окне, и этот уже отменён.
 */
const sameCode = (live: TelegramLinkStatus['code'], mine: TelegramLinkCode) =>
  !!live && Math.abs(expiry(live) - expiry(mine)) < 1000;

/** Отказ «нельзя»: не создатель, окно сменили, пропуск мёртв. */
const forbidden = (error: unknown) => error instanceof ApiError && error.status === 403;

/**
 * Обратный отсчёт: `9:41`. Округлением, а не вверх: часы встречи отстают от часов службы на дорогу ответа, и только
 * что выданный код иначе показал бы «10:01».
 */
function countdown(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** «13 декабря» — и год, если не нынешний; пробелы внутри даты неразрывные: «13» не остаётся на строке без месяца. */
function boundDate(t: Translate, at: string, now: number): string {
  const date = new Date(at);
  const year = date.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' as const };
  return new Intl.DateTimeFormat(locale(t), { day: 'numeric', month: 'long', ...year })
    .format(date)
    .replace(/ /g, '\u00a0');
}

/** «Иван (@ivan)» — как человек подписан в Telegram. */
const who = (binder: TelegramBinder) =>
  binder.username ? `${binder.name} (@${binder.username})` : binder.name;

export function ConnectTelegram({
  api,
  bound,
  telegramSession = false,
  now = Date.now,
  onGone,
}: ConnectTelegramProps) {
  const { t } = useTranslation();
  const id = useId();
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<'host' | 'unbind' | null>(null);
  const [copied, setCopied] = useState(false);
  const [qr, setQr] = useState('');
  // Вызывающий собирает `now` и `onGone` заново на каждой отрисовке — опрос и отсчёт от этого не перезапускаются.
  const clock = useRef(now);
  clock.current = now;
  const gone = useRef(onGone);
  gone.current = onGone;
  const [at, setAt] = useState(() => now());

  const code = view.kind === 'code' ? view.code : null;
  const expired = view.kind === 'code' && (!!view.dead || expiry(view.code) <= at);
  // Жив ли выданный здесь код — уйти с панели значит отменить его у службы.
  const live = useRef(false);
  live.current = !!code && !expired;

  /** Состояние у службы. Свой живой код и «Отвязано» не сбрасываются: опрос и строка о них — свои. */
  const load = async () => {
    try {
      const status = await api.status();
      if (status.bound) {
        setView((was) => ({
          kind: 'bound',
          status,
          fresh: was.kind === 'bound' ? was.fresh : was.kind === 'code',
        }));
        return;
      }
      setView((was) => (was.kind === 'code' || was.kind === 'consent' ? was : { kind: 'consent' }));
    } catch (problem) {
      if (forbidden(problem)) {
        gone.current();
        return;
      }
      const message = failureText(problem, 'telegram');
      setView((was) => (was.kind === 'loading' || was.kind === 'failed' ? { kind: 'failed', message } : was));
    }
  };

  // Открыли панель — и каждый раз, когда ядро объявило привязку или отвязку.
  useEffect(() => {
    void load();
  }, [api, bound]);

  // Ушли с живым кодом (назад к витрине, закрыли панель, кончилась встреча) — код больше не нужен.
  useEffect(
    () => () => {
      if (live.current) void api.cancel().catch(() => {});
    },
    [api],
  );

  // Обратный отсчёт — раз в секунду, пока код жив.
  useEffect(() => {
    if (!code || expired) return;
    const timer = setInterval(() => setAt(clock.current()), 1000);
    return () => clearInterval(timer);
  }, [code, expired]);

  // QR — рисунком (SVG): чёткий при любой плотности экрана; ведёт на Mini App с длинным кодом.
  const link = code?.link;
  useEffect(() => {
    setQr('');
    if (!link) return;
    let active = true;
    void QRCode.toString(link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }).then((svg) => {
      if (active) setQr(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    });
    return () => {
      active = false;
    };
  }, [link]);

  // Опрос: привязали ли. Только пока код жив и страница на экране.
  useEffect(() => {
    if (!code || expired) return;
    const stop = new AbortController();
    const every = Math.max(1, code.interval) * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = (ms: number) => {
      timer = setTimeout(() => void ask(), ms);
    };
    const shown = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', shown);
      void ask();
    };
    async function ask() {
      if (document.visibilityState === 'hidden') {
        document.addEventListener('visibilitychange', shown);
        return;
      }
      try {
        const status = await api.status(stop.signal);
        if (stop.signal.aborted) return;
        if (status.bound) {
          setView({ kind: 'bound', status, fresh: true });
          return;
        }
        if (!sameCode(status.code, code!)) {
          setView({ kind: 'code', code: code!, dead: true });
          return;
        }
        later(every);
      } catch (problem) {
        if (stop.signal.aborted) return;
        if (forbidden(problem)) {
          gone.current();
          return;
        }
        // 429 — выждать, сколько сказала служба; сбой сети или службы — молча до следующего раза.
        later(Math.max(every, (retryAfter(problem) ?? 0) * 1000));
      }
    }
    later(every);
    return () => {
      stop.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [api, code, expired]);

  const run = async (what: Busy, action: () => Promise<void>) => {
    setBusy(what);
    setError('');
    try {
      await action();
    } catch (problem) {
      setError(failureText(problem, 'telegram'));
    } finally {
      setBusy(null);
    }
  };

  const issue = () =>
    run('issue', async () => {
      try {
        const next = await api.issue();
        setAt(clock.current());
        setCopied(false);
        setView({ kind: 'code', code: next });
      } catch (problem) {
        // Встречу привязали в другом окне, пока здесь было согласие, — показать привязку, а не отказ.
        if (problem instanceof ApiError && problem.code === 'TG_ALREADY_BOUND') {
          await load();
          return;
        }
        throw problem;
      }
    });

  const host = () =>
    run('host', async () => {
      setConfirm(null);
      await api.host();
      await load();
    });

  const unhost = () =>
    run('unhost', async () => {
      await api.unhost();
      await load();
    });

  const unbind = (place: string) =>
    run('unbind', async () => {
      setConfirm(null);
      try {
        await api.unbind(place);
      } catch (problem) {
        // Уже отвязали (админ беседы, другое окно) — то же, чего и хотели.
        if (!(problem instanceof ApiError && problem.code === 'TG_NO_MEETING')) throw problem;
      }
      setView({ kind: 'consent', unbound: true });
    });

  const copy = (text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => setCopied(true))
      .catch(() => {});
  };

  let body;
  if (view.kind === 'loading')
    body = (
      <p className="connect-telegram__wait" role="status">
        <LoaderCircle size={16} className="spin" aria-hidden="true" /> {t(($) => $.telegram.connect.loading)}
      </p>
    );
  else if (view.kind === 'failed')
    body = (
      <>
        <p className="services-error" role="alert">
          {view.message}
        </p>
        <Button
          size="sm"
          icon={<RotateCw />}
          className="connect-telegram__retry"
          onClick={() => {
            setView({ kind: 'loading' });
            void load();
          }}
        >
          {t(($) => $.telegram.connect.retry)}
        </Button>
      </>
    );
  else if (view.kind === 'consent')
    body = (
      <>
        {view.unbound && (
          <p className="connect-telegram__done" role="status">
            <Check size={16} aria-hidden="true" />
            {t(($) => $.telegram.connect.unbound)}
          </p>
        )}
        <div className="connect-telegram__consent">
          <p className="connect-telegram__lead">{t(($) => $.telegram.connect.consentTitle)}</p>
          <p className="connect-telegram__text">{t(($) => $.telegram.connect.consentBody)}</p>
          <p className="connect-telegram__rename">
            <Pencil size={16} aria-hidden="true" />
            <span>{t(($) => $.telegram.connect.renamed)}</span>
          </p>
        </div>
        <Button
          variant="primary"
          size="lg"
          full
          className="connect-telegram__go"
          icon={<Send />}
          loading={busy === 'issue'}
          onClick={() => void issue()}
        >
          {t(($) => $.telegram.connect.get)}
        </Button>
      </>
    );
  else if (view.kind === 'code')
    body = (
      <>
        <div className="connect-telegram__pair" data-expired={expired || undefined}>
          <span className="connect-telegram__qr">
            {qr && <img src={qr} width={168} height={168} alt={t(($) => $.telegram.connect.qr)} />}
          </span>
          <div className="connect-telegram__code">
            <div className="connect-telegram__row">
              <p className="connect-telegram__digits">{view.code.code}</p>
              {!expired && (
                <Button
                  variant="quiet"
                  size="sm"
                  icon={copied ? <Check /> : <Copy />}
                  onClick={() => copy(view.code.code)}
                >
                  {copied ? t(($) => $.telegram.connect.copied) : t(($) => $.telegram.connect.copy)}
                </Button>
              )}
            </div>
            <div className="connect-telegram__row">
              {expired ? (
                <p className="connect-telegram__expired">{t(($) => $.telegram.connect.expired)}</p>
              ) : (
                <p className="connect-telegram__left" role="timer">
                  {t(($) => $.telegram.connect.left, { time: countdown(expiry(view.code) - at) })}
                </p>
              )}
              <Button
                variant={expired ? 'primary' : 'quiet'}
                size="sm"
                icon={<RotateCw />}
                loading={busy === 'issue'}
                onClick={() => void issue()}
              >
                {t(($) => $.telegram.connect.refresh)}
              </Button>
            </div>
          </div>
        </div>
        {!expired && (
          <div className="connect-telegram__how">
            <ol className="connect-telegram__steps">
              <li>{t(($) => $.telegram.connect.stepChat)}</li>
              <li>
                {t(($) => $.telegram.connect.stepButtons, {
                  bind: t(($) => $.telegram.connect.existing),
                })}
              </li>
              <li>{t(($) => $.telegram.connect.stepCode)}</li>
            </ol>
            <p className="connect-telegram__wait" role="status">
              <LoaderCircle size={16} className="spin" aria-hidden="true" />{' '}
              {t(($) => $.telegram.connect.waiting)}
            </p>
            <p className="connect-telegram__nobot">
              {t(($) => $.telegram.connect.noBot)}{' '}
              <a href={view.code.startgroup} target="_blank" rel="noopener noreferrer">
                {t(($) => $.telegram.connect.addBot)}
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </p>
          </div>
        )}
      </>
    );
  else {
    const { place, bound: binding, host: hosting } = view.status;
    const by = binding?.by ?? null;
    const named = place ? placeTitle(t, place) : null;
    const date = binding ? boundDate(t, binding.at, clock.current()) : '';
    body = (
      <>
        {view.fresh && (
          <p className="connect-telegram__done" role="status">
            <Check size={16} aria-hidden="true" />
            {t(($) => $.telegram.connect.bound)}
          </p>
        )}
        <div className="connect-telegram__place">
          {place ? (
            <PlaceSign place={place} size={48} />
          ) : (
            <span className="connect-telegram__plate" style={paint('telegram')} aria-hidden="true">
              <Send size={20} />
            </span>
          )}
          <span className="connect-telegram__place-text">
            <b>{named?.name ?? t(($) => $.telegram.connect.unknownPlace)}</b>
            {named?.chat && <small>{named.chat}</small>}
            {binding && (
              <small className="connect-telegram__by">
                {by
                  ? t(($) => $.telegram.connect.boundBy, { name: who(by), date })
                  : t(($) => $.telegram.connect.boundAt, { date })}
              </small>
            )}
          </span>
        </div>
        {hosting === 'on' && by && (
          <p className="connect-telegram__host">
            <UserCheck size={16} aria-hidden="true" />
            <span>{t(($) => $.telegram.connect.hostOn, { name: by.name })}</span>
          </p>
        )}
        {hosting === 'on' && telegramSession && (
          <p className="connect-telegram__note">{t(($) => $.telegram.connect.hostOnHere)}</p>
        )}
        <div className="connect-telegram__actions">
          {hosting === 'off' && by && (
            <Button full icon={<UserCheck />} loading={busy === 'host'} onClick={() => setConfirm('host')}>
              {t(($) => $.telegram.connect.host)}
            </Button>
          )}
          {hosting === 'on' && !telegramSession && (
            <Button full icon={<UserX />} loading={busy === 'unhost'} onClick={() => void unhost()}>
              {t(($) => $.telegram.connect.unhost)}
            </Button>
          )}
          {place && (
            <Button full icon={<Unlink />} loading={busy === 'unbind'} onClick={() => setConfirm('unbind')}>
              {t(($) => $.telegram.connect.unbind)}
            </Button>
          )}
        </div>
        {by && (
          <Dialog
            open={confirm === 'host'}
            onOpenChange={(open) => !open && setConfirm(null)}
            size="sm"
            closeLabel={t(($) => $.common.cancel)}
            title={t(($) => $.telegram.connect.hostTitle, { name: by.name })}
            description={t(($) => $.telegram.connect.hostText, { name: by.name })}
            footer={
              <>
                <Button variant="quiet" onClick={() => setConfirm(null)}>
                  {t(($) => $.common.cancel)}
                </Button>
                <Button variant="primary" onClick={() => void host()}>
                  {t(($) => $.telegram.connect.hostConfirm)}
                </Button>
              </>
            }
          />
        )}
        {place && named && (
          <Dialog
            open={confirm === 'unbind'}
            onOpenChange={(open) => !open && setConfirm(null)}
            size="sm"
            closeLabel={t(($) => $.common.cancel)}
            title={
              // Тема — по имени; тема, чьего имени служба не знает, — беседой (её название известно всегда).
              place.topicName
                ? t(($) => $.telegram.connect.unbindTopic, { name: place.topicName })
                : t(($) => $.telegram.connect.unbindChat, { name: named.chat ?? named.name })
            }
            description={t(($) => $.telegram.connect.unbindText)}
            footer={
              <>
                <Button variant="quiet" onClick={() => setConfirm(null)}>
                  {t(($) => $.common.cancel)}
                </Button>
                <Button variant="danger" onClick={() => void unbind(place.id)}>
                  {t(($) => $.telegram.connect.unbind)}
                </Button>
              </>
            }
          />
        )}
      </>
    );
  }

  return (
    <section className="connect-telegram" aria-labelledby={id}>
      <header className="connect-telegram__head">
        <span className="connect-telegram__plate" style={paint('telegram')} aria-hidden="true">
          <Send size={20} />
        </span>
        <h3 id={id}>Telegram</h3>
      </header>
      {body}
      {error && (
        <p className="services-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
