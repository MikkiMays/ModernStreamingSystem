import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CircleCheck, CircleX, LoaderCircle, Monitor, Send, ShieldAlert, Smartphone } from 'lucide-react';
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
  confirm: (code: string, approve: boolean) => Promise<void>;
}

/** В чей аккаунт войдёт приложение: имя и фото, как их знает сайт (или Telegram в Mini App). */
export interface DeviceWho {
  name: string;
  avatar: string | null;
}

/**
 * Отказы, после которых решать здесь уже нечего: кода нет или он устарел, вход на сайте кончился, `initData` протух,
 * вход выключен. Их показывает страница (поле кода, вход, «Закрыть»); прочие (часто, сеть) — фразой под кнопками.
 */
const FINAL = new Set(['TG_CODE_INVALID', 'TG_CODE_EXPIRED', 'TG_WEB_SESSION', 'TG_INIT_DATA', 'TG_OFF']);

type State = { kind: 'looking' } | { kind: 'ask'; info: DeviceInfo } | { kind: 'done'; approved: boolean };

/**
 * Подтверждение входа приложения Cord по коду (шаг 6.1) — общее у страницы `/device` и двери Mini App.
 *
 * Сначала — спрос: что за приложение просит войти (Windows или Android, система, когда), и в чей аккаунт оно войдёт.
 * Рисунок пары — знак устройства и лицо человека, связанные чертой: то, что сейчас случится. Ниже — предупреждение о
 * чужом коде (RFC 8628 §5.4: код или ссылку мог прислать злоумышленник, начавший вход на своём устройстве) и две
 * кнопки одного размера: «Отклонить» и «Подтвердить». Спрос ничего не решает; решение — только нажатием. Итог —
 * «Вход подтверждён» или «Вход отклонён» и то, что вызывающий кладёт ниже (`after`).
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
  const refused = useRef(onRefused);
  refused.current = onRefused;

  useEffect(() => {
    let active = true;
    setState({ kind: 'looking' });
    door.look(code).then(
      (info) => {
        if (active) setState({ kind: 'ask', info });
      },
      (problem: unknown) => {
        if (active) refused.current(problem);
      },
    );
    return () => {
      active = false;
    };
  }, [door, code]);

  const decide = async (approve: boolean) => {
    setBusy(approve ? 'confirm' : 'deny');
    setError('');
    try {
      await door.confirm(code, approve);
      setState({ kind: 'done', approved: approve });
      onDecided?.(approve);
    } catch (problem) {
      if (problem instanceof ApiError && FINAL.has(problem.code)) refused.current(problem);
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

  if (state.kind === 'done')
    return (
      <div className="device-approve device-approve--done" data-approved={state.approved || undefined}>
        <span className="device-approve__result" aria-hidden="true">
          {state.approved ? <CircleCheck size={32} /> : <CircleX size={32} />}
        </span>
        <h1 className="device-approve__title">
          {state.approved
            ? t(($) => $.account.approve.approvedTitle)
            : t(($) => $.account.approve.deniedTitle)}
        </h1>
        <p className="device-approve__text">
          {state.approved ? t(($) => $.account.approve.approved) : t(($) => $.account.approve.denied)}
        </p>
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
      <h1 className="device-approve__title">{t(($) => $.account.approve.question, { app })}</h1>
      <p className="device-approve__meta">
        {platform && <span>{platform}</span>}
        <span>{t(($) => $.account.approve.requested, { time })}</span>
      </p>
      {who && <p className="device-approve__who">{t(($) => $.account.approve.as, { name: who.name })}</p>}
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
          disabled={busy !== null}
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
