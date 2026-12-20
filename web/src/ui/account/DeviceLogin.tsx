import { useContext, useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, EyeOff, LoaderCircle, RotateCw, Send } from 'lucide-react';
import QRCode from 'qrcode';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { clientKind } from '../../core/client-kind';
import { failureText } from '../../core/failure';
import { setSignedHint } from '../../core/telegram-account';
import { announceDeviceSignIn, deviceApi, type DeviceStart } from '../../core/telegram-device';
import { paint } from '../brands';
import { Button, Dialog } from '../kit';
import { Avatar } from '../primitives';
import { ACCOUNT_QUERY, useTelegramAccount } from '../useTelegramAccount';
import { ScreenSharing } from './sharing';
import './device-login.css';

/** Что на экране окна: код выдаётся, код жив (до `deadline` по своим часам) или всё (отказ, срок, сбой выдачи). */
type View =
  | { kind: 'starting' }
  | { kind: 'code'; code: DeviceStart; deadline: number }
  | { kind: 'over'; message: string; tone: 'note' | 'danger' };

/** Обратный отсчёт `9:41` — как у кода привязки (`ConnectTelegram`): округлением, а не вверх. */
function countdown(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Адрес страницы подтверждения для глаз: `cord.online/device`, без схемы и кода. */
function pageName(link: string): string {
  try {
    const url = new URL(link);
    return `${url.host}${url.pathname}`;
  } catch {
    return link;
  }
}

/**
 * Вход через Telegram в приложении Windows или Android по коду (шаг 6.1, `core/telegram-device.ts`) — содержимое окна
 * от панели «Подключить Telegram»: QR-код и короткий код, обратный отсчёт, опрос службы.
 *
 * - Windows: QR ведёт в Mini App (камера телефона → Telegram → «Подтвердить»); «Открыть Telegram» — Telegram на этом
 *   компьютере, «Войти через браузер» — страница `/device` в браузере системы (Electron отдаёт любую внешнюю ссылку
 *   системе). Нет бота (`telegram: null`) — QR ведёт на страницу.
 * - Android: QR сканировать нечем, а свой узел оболочка открывает в себе, не в браузере, — поэтому только «Открыть
 *   Telegram» (чужой узел `t.me` уходит в приложение Telegram) и адрес страницы словами — для другого устройства.
 *
 * Опрос — раз в `interval` секунд, пока окно видно; скрытое (человек ушёл в Telegram) ждёт и спрашивает сразу, как
 * вернулся. `ok` — `onSignedIn`; `denied` и `expired` (и срок по своим часам) — фраза и «Новый код». Сбой опроса —
 * молча до следующего раза (`429` — сколько сказала служба). Ушли с живым кодом — код у службы отменён.
 */
export function DeviceLogin({ onSignedIn }: { onSignedIn: () => void }) {
  const { t } = useTranslation();
  const phone = clientKind() === 'android';
  // Идёт показ экрана во встрече — QR и код прячутся: их увидели бы зрители показа (ревью безопасности).
  const sharing = useContext(ScreenSharing);
  const [view, setView] = useState<View>({ kind: 'starting' });
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);
  const [at, setAt] = useState(() => Date.now());
  /** Секрет живого кода: его отменяет уход из окна. */
  const live = useRef<string | null>(null);
  const mounted = useRef(true);
  const signedIn = useRef(onSignedIn);
  signedIn.current = onSignedIn;

  const cancelLive = () => {
    if (live.current) void deviceApi.cancel(live.current).catch(() => {});
    live.current = null;
  };

  const begin = async () => {
    cancelLive();
    setView({ kind: 'starting' });
    setCopied(false);
    try {
      const code = await deviceApi.start();
      if (!mounted.current) {
        void deviceApi.cancel(code.device).catch(() => {});
        return;
      }
      live.current = code.device;
      const now = Date.now();
      setAt(now);
      setView({ kind: 'code', code, deadline: now + code.expiresIn * 1000 });
    } catch (problem) {
      if (mounted.current)
        setView({ kind: 'over', message: failureText(problem, 'telegram'), tone: 'danger' });
    }
  };

  useEffect(() => {
    mounted.current = true;
    void begin();
    return () => {
      mounted.current = false;
      cancelLive();
    };
    // Один код на открытие окна: новый — только по «Новый код».
  }, []);

  const code = view.kind === 'code' ? view : null;
  const target = code ? (code.code.telegram ?? code.code.link) : null;
  useEffect(() => {
    setQr('');
    if (!target || phone || sharing) return;
    let active = true;
    void QRCode.toString(target, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }).then((svg) => {
      if (active) setQr(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    });
    return () => {
      active = false;
    };
  }, [target, phone, sharing]);

  // Обратный отсчёт — раз в секунду; срок вышел по своим часам — код устарел без вопроса службе.
  useEffect(() => {
    if (!code) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setAt(now);
      if (now >= code.deadline) {
        live.current = null;
        setView({ kind: 'over', message: t(($) => $.account.device.expired), tone: 'note' });
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [code, t]);

  // Опрос: только пока код жив и окно на экране.
  useEffect(() => {
    if (!code) return;
    const stop = new AbortController();
    const device = code.code.device;
    let every = Math.max(1, code.code.interval) * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = (ms: number) => {
      timer = setTimeout(() => void ask(), ms);
    };
    const shown = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', shown);
      clearTimeout(timer);
      void ask();
    };
    async function ask() {
      if (document.visibilityState === 'hidden') {
        document.addEventListener('visibilitychange', shown);
        return;
      }
      try {
        const answer = await deviceApi.poll(device, stop.signal);
        if (stop.signal.aborted) return;
        switch (answer.status) {
          case 'ok':
            live.current = null;
            signedIn.current();
            return;
          case 'denied':
            live.current = null;
            setView({ kind: 'over', message: t(($) => $.account.device.denied), tone: 'note' });
            return;
          case 'expired':
            live.current = null;
            setView({ kind: 'over', message: t(($) => $.account.device.expired), tone: 'note' });
            return;
          case 'slow_down':
            every = Math.max(every, (answer.interval ?? 0) * 1000, every + 5000);
            break;
        }
        later(every);
      } catch (problem) {
        if (stop.signal.aborted) return;
        const wait = problem instanceof ApiError ? (problem.retryAfter ?? 0) * 1000 : 0;
        later(Math.max(every, wait));
      }
    }
    later(every);
    return () => {
      stop.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [code, t]);

  if (view.kind === 'starting')
    return (
      <p className="device-login__wait" role="status">
        <LoaderCircle size={16} className="spin" aria-hidden="true" /> {t(($) => $.account.device.starting)}
      </p>
    );

  if (view.kind === 'over')
    return (
      <div className="device-login device-login--over">
        <p className={view.tone === 'danger' ? 'services-error' : 'device-login__note'} role="status">
          {view.message}
        </p>
        <Button size="sm" variant="primary" icon={<RotateCw />} onClick={() => void begin()}>
          {t(($) => $.account.device.refresh)}
        </Button>
      </div>
    );

  const { code: issued, deadline } = view;
  const telegram = issued.telegram ? (
    <a
      className="ui-button ui-button--primary ui-button--md account-telegram device-login__telegram"
      style={paint('telegram')}
      href={issued.telegram}
      target="_blank"
      rel="noopener noreferrer"
    >
      <span className="ui-button__icon" aria-hidden="true">
        <Send />
      </span>
      <span className="ui-button__label">{t(($) => $.account.device.openTelegram)}</span>
    </a>
  ) : null;
  if (sharing)
    // Показ экрана: QR и код не рисуются вовсе; войти можно кнопками — ссылки на экран показа не попадают.
    return (
      <div className="device-login" data-client={phone ? 'android' : 'desktop'} data-sharing="">
        <p className="device-login__hidden" role="note">
          <EyeOff size={16} aria-hidden="true" />
          <span>{t(($) => $.account.device.hidden)}</span>
        </p>
        <div className="device-login__ways">
          {telegram}
          {!phone && (
            <a className="device-login__browser" href={issued.link} target="_blank" rel="noopener noreferrer">
              {t(($) => $.account.device.openBrowser)}
              <ExternalLink size={16} aria-hidden="true" />
            </a>
          )}
        </div>
        <p className="device-login__wait" role="status">
          <LoaderCircle size={16} className="spin" aria-hidden="true" /> {t(($) => $.account.device.waiting)}
        </p>
      </div>
    );
  return (
    <div className="device-login" data-client={phone ? 'android' : 'desktop'}>
      <div className="device-login__pair">
        {!phone && (
          <span className="device-login__qr">
            {qr && <img src={qr} width={168} height={168} alt={t(($) => $.account.device.qr)} />}
          </span>
        )}
        <div className="device-login__how">
          <p className="device-login__lead">
            {phone ? t(($) => $.account.device.phone) : t(($) => $.account.device.scan)}
          </p>
          <div className="device-login__ways">
            {telegram}
            {!phone && (
              <a
                className="device-login__browser"
                href={issued.link}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t(($) => $.account.device.openBrowser)}
                <ExternalLink size={16} aria-hidden="true" />
              </a>
            )}
          </div>
        </div>
      </div>
      <div className="device-login__code">
        <div className="device-login__row">
          <span className="device-login__label">{t(($) => $.account.device.code)}</span>
          <strong className="device-login__digits">{issued.code}</strong>
          <Button
            variant="quiet"
            size="sm"
            icon={copied ? <Check /> : <Copy />}
            onClick={() =>
              void navigator.clipboard
                ?.writeText(issued.code)
                .then(() => setCopied(true))
                .catch(() => {})
            }
          >
            {copied ? t(($) => $.account.device.copied) : t(($) => $.account.device.copy)}
          </Button>
        </div>
        <p className="device-login__left" role="timer">
          {t(($) => $.account.device.left, { time: countdown(deadline - at) })}
        </p>
        <p className="device-login__elsewhere">
          {t(($) => $.account.device.elsewhere, { page: pageName(issued.link) })}
        </p>
      </div>
      <p className="device-login__wait" role="status">
        <LoaderCircle size={16} className="spin" aria-hidden="true" /> {t(($) => $.account.device.waiting)}
      </p>
    </div>
  );
}

/**
 * Окно «Вход через Telegram» в приложении (шаг 6.1). Вошли — отметка «здесь входили» (служба спрашивается, кто вошёл),
 * запросы аккаунта перечитываются, главная узнаёт о входе (вопрос о переносе полки, как после входа на сайте), а окно
 * не исчезает молча: называет, кем вошли (ревью безопасности — чужой аккаунт виден сразу), и закрывается по «Готово».
 */
export function DeviceLoginDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [signed, setSigned] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setSigned(false);
        onOpenChange(next);
      }}
      title={t(($) => $.account.device.title)}
      icon={<Send />}
      size="md"
      className="device-login-dialog"
    >
      {open &&
        (signed ? (
          <SignedIn
            onDone={() => {
              setSigned(false);
              onOpenChange(false);
            }}
          />
        ) : (
          <DeviceLogin
            onSignedIn={() => {
              setSignedHint(true);
              void client.invalidateQueries({ queryKey: ACCOUNT_QUERY });
              announceDeviceSignIn();
              setSigned(true);
            }}
          />
        ))}
    </Dialog>
  );
}

/** Итог входа в окне: лицо и «Вы вошли как …» (пока служба не назвала — «Вы вошли через Telegram»), «Готово». */
function SignedIn({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const { me } = useTelegramAccount();
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => done.current?.focus(), []);
  return (
    <div className="device-login device-login--signed" role="status">
      <span className="device-login__face" aria-hidden="true">
        {me ? <Avatar name={me.name} src={me.avatar} large /> : <Check size={24} />}
      </span>
      <p className="device-login__signed">
        {me ? t(($) => $.account.signedAs, { name: me.name }) : t(($) => $.account.panel.signedIn)}
      </p>
      <Button ref={done} variant="primary" onClick={onDone}>
        {t(($) => $.account.device.done)}
      </Button>
    </div>
  );
}
