import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  CircleCheck,
  CircleX,
  LoaderCircle,
  Monitor,
  RotateCw,
  Send,
  ShieldAlert,
  Smartphone,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { failureText } from '../../core/failure';
import type { DeviceInfo } from '../../core/telegram-device';
import { locale } from '../../i18n';
import { Button } from '../kit';
import { Avatar } from '../primitives';
import './device-approve.css';

/** Дверь подтверждения: страница `/device` (сессия сайта) или Mini App (`initData`). */
export interface DeviceDoorApi {
  look: (code: string) => Promise<DeviceInfo>;
  /** `pick` — код, выбранный со своего экрана: у одобрения по ссылке (ревью безопасности шага 6.1). */
  confirm: (code: string, approve: boolean, pick?: string) => Promise<void>;
}

/** В чей аккаунт войдёт приложение: имя и фото, как их знает сайт (или Telegram в Mini App). */
export interface DeviceWho {
  name: string;
  avatar: string | null;
}

/**
 * Отказы, после которых решать здесь уже нечего: кода нет или он устарел, выбран не тот код (служба его отклонила),
 * вход на сайте кончился, `initData` протух, вход выключен. Их показывает страница (поле кода, вход, «Закрыть»);
 * прочие — часто, сеть, сбой службы — здесь же фразой и «Повторить»: код не забывается.
 */
export const FINAL = new Set([
  'TG_CODE_INVALID',
  'TG_CODE_EXPIRED',
  'TG_CODE_MISMATCH',
  'TG_WEB_SESSION',
  'TG_INIT_DATA',
  'TG_OFF',
]);

const final = (problem: unknown) => problem instanceof ApiError && FINAL.has(problem.code);

type State =
  | { kind: 'looking' }
  | { kind: 'stuck'; message: string }
  | { kind: 'ask'; info: DeviceInfo }
  | { kind: 'done'; approved: boolean };

/**
 * Подтверждение входа приложения Cord по коду (шаг 6.1) — общее у страницы `/device` и двери Mini App.
 *
 * Сначала — спрос: что за приложение просит войти (Windows или Android, система, когда), и в чей аккаунт оно войдёт.
 * Рисунок пары — знак устройства и лицо человека, связанные чертой: то, что сейчас случится. Пришли по ссылке (QR,
 * «Войти через браузер», Mini App) — человек выбирает из трёх кодов тот, что на экране его приложения (RFC 8628
 * §3.3.1, ревью безопасности): чужая ссылка без экрана с кодом не подтвердится, а не тот выбор служба считает чужой
 * ссылкой и отклоняет вход. Ниже — предупреждение о чужом коде и две кнопки одного размера: «Отклонить» и
 * «Подтвердить». Спрос ничего не решает; решение — только нажатием. Итог — «Вход подтверждён» или «Вход отклонён»
 * живой областью (его слышит читалка экрана) и то, что вызывающий кладёт ниже (`after`). Заголовок каждого шага
 * получает фокус: читалка и клавиатура начинают с него.
 */
export function DeviceApprove({
  door,
  code,
  who,
  onRefused,
  onDecided,
  after,
}: {
  door: DeviceDoorApi;
  code: string;
  who: DeviceWho | null;
  /** Спрос или решение отказали окончательно: страница показывает своё (поле кода, вход, «Закрыть»). */
  onRefused: (problem: unknown) => void;
  /** Служба приняла решение: код решён и больше не нужен. */
  onDecided?: (approved: boolean) => void;
  after?: ReactNode;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<State>({ kind: 'looking' });
  const [busy, setBusy] = useState<'confirm' | 'deny' | null>(null);
  const [error, setError] = useState('');
  const [pick, setPick] = useState('');
  const [attempt, setAttempt] = useState(0);
  const refused = useRef(onRefused);
  refused.current = onRefused;
  const heading = useRef<HTMLHeadingElement>(null);
  const label = useId();

  useEffect(() => {
    let active = true;
    setState({ kind: 'looking' });
    setPick('');
    door.look(code).then(
      (info) => {
        if (active) setState({ kind: 'ask', info });
      },
      (problem: unknown) => {
        if (!active) return;
        if (final(problem)) refused.current(problem);
        else setState({ kind: 'stuck', message: failureText(problem, 'telegram') });
      },
    );
    return () => {
      active = false;
    };
  }, [door, code, attempt]);

  // Новый шаг — фокус на его заголовок.
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [state.kind]);

  const decide = async (approve: boolean) => {
    setBusy(approve ? 'confirm' : 'deny');
    setError('');
    try {
      if (approve && pick) await door.confirm(code, approve, pick);
      else await door.confirm(code, approve);
      setState({ kind: 'done', approved: approve });
      onDecided?.(approve);
    } catch (problem) {
      if (final(problem)) refused.current(problem);
      else setError(failureText(problem, 'telegram'));
    } finally {
      setBusy(null);
    }
  };

  if (state.kind === 'looking')
    return (
      <p className="device-approve__checking" role="status">
        <LoaderCircle size={16} className="spin" aria-hidden="true" /> {t(($) => $.account.approve.checking)}
      </p>
    );

  if (state.kind === 'stuck')
    return (
      <div className="device-approve device-approve--stuck">
        <p className="device-approve__error" role="alert">
          {state.message}
        </p>
        <Button icon={<RotateCw />} onClick={() => setAttempt((n) => n + 1)}>
          {t(($) => $.account.approve.retry)}
        </Button>
      </div>
    );

  if (state.kind === 'done')
    return (
      <div className="device-approve device-approve--done" data-approved={state.approved || undefined}>
        <span className="device-approve__result" aria-hidden="true">
          {state.approved ? <CircleCheck size={32} /> : <CircleX size={32} />}
        </span>
        <div role="status" className="device-approve__outcome">
          <h1 className="device-approve__title" ref={heading} tabIndex={-1}>
            {state.approved
              ? t(($) => $.account.approve.approvedTitle)
              : t(($) => $.account.approve.deniedTitle)}
          </h1>
          <p className="device-approve__text">
            {state.approved ? t(($) => $.account.approve.approved) : t(($) => $.account.approve.denied)}
          </p>
        </div>
        {after}
      </div>
    );

  const { info } = state;
  const app = t(($) => $.account.approve.apps[info.client]);
  const time = new Intl.DateTimeFormat(locale(t), { hour: '2-digit', minute: '2-digit' }).format(
    new Date(info.createdAt),
  );
  // «Windows» под «Cord для Windows» — повтор; версия Android и система у разработчика — сведения.
  const platform = info.platform && info.platform !== 'Windows' ? info.platform : '';
  const choices = info.choices ?? null;
  return (
    <div className="device-approve">
      <div className="device-approve__pair" aria-hidden="true">
        <span className="device-approve__device">
          {info.client === 'android' ? <Smartphone size={32} /> : <Monitor size={32} />}
        </span>
        <span className="device-approve__link" />
        <span className="device-approve__face">
          {who ? <Avatar name={who.name} src={who.avatar} large /> : <Send size={24} />}
        </span>
      </div>
      <h1 className="device-approve__title" ref={heading} tabIndex={-1}>
        {t(($) => $.account.approve.question, { app })}
      </h1>
      <p className="device-approve__meta">
        {platform && <span>{platform}</span>}
        <span>{t(($) => $.account.approve.requested, { time })}</span>
      </p>
      {who && <p className="device-approve__who">{t(($) => $.account.approve.as, { name: who.name })}</p>}
      {choices && (
        <div className="device-approve__choose">
          <p className="device-approve__pick" id={label}>
            {t(($) => $.account.approve.pick)}
          </p>
          <div
            className="device-approve__choices"
            role="radiogroup"
            aria-label={t(($) => $.account.approve.pickLabel)}
            aria-describedby={label}
          >
            {choices.map((choice) => (
              <label key={choice} className="device-approve__choice">
                <input
                  type="radio"
                  name={label}
                  value={choice}
                  checked={pick === choice}
                  onChange={() => setPick(choice)}
                />
                <span>{choice}</span>
              </label>
            ))}
          </div>
        </div>
      )}
      <p className="device-approve__warning">
        <ShieldAlert size={16} aria-hidden="true" />
        <span>{t(($) => $.account.approve.warning)}</span>
      </p>
      <div className="device-approve__actions">
        <Button
          size="lg"
          loading={busy === 'deny'}
          disabled={busy !== null}
          onClick={() => void decide(false)}
        >
          {t(($) => $.account.approve.deny)}
        </Button>
        <Button
          size="lg"
          variant="primary"
          loading={busy === 'confirm'}
          disabled={busy !== null || (choices !== null && !pick)}
          onClick={() => void decide(true)}
        >
          {t(($) => $.account.approve.confirm)}
        </Button>
      </div>
      {error && (
        <p className="device-approve__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
