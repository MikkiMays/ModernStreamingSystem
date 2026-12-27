import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeftRight,
  CloudOff,
  EyeOff,
  Hourglass,
  KeyRound,
  LogIn,
  Lock,
  MessageCircleOff,
  RefreshCw,
  RotateCcw,
  ShieldX,
  TimerOff,
  TriangleAlert,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import type { FullWait } from '../core/servers-full';
import { Button } from '../ui/kit';
import { FullRetry } from '../ui/ServersFull';
import type { TelegramPlace } from './api';
import type { Pose } from './art';
import { Screen, ScreenIcon } from './Screen';

/** Отказы службы Telegram, у которых свой экран (`services/telegram/internal/api/api.go`). */
export type TelegramRefusal =
  | 'TG_INIT_DATA'
  | 'TG_SESSION'
  | 'TG_NOT_MEMBER'
  | 'TG_NOT_ADMIN'
  | 'TG_BOT_NOT_ADMIN'
  | 'TG_PLACE_UNKNOWN'
  | 'TG_PLACE_GONE'
  | 'TG_NO_MEETING'
  | 'TG_MEETING_GONE'
  | 'TG_ALREADY_BOUND'
  | 'TG_RATE_LIMIT'
  | 'TG_OFF'
  | 'TG_CODE_INVALID'
  | 'TG_CODE_EXPIRED';

/**
 * Что можно сделать после отказа: `close` — только закрыть (дальше — заново из беседы: подпись Telegram
 * устарела, человека нет в беседе, места нет); `reopen` — спросить службу о месте заново (встречу сняли или
 * уже создали — экран места покажет, как есть); `retry` — повторить то же действие (служба занята, часто).
 */
type Way = 'close' | 'reopen' | 'enter' | 'retry';

/**
 * Маскот отказа — по смыслу: `firm` (скрестил руки) — сюда нельзя или рано (не участник, не админ, вход не
 * подтверждён, слишком часто); `sad` (грустит) — чего-то больше нет или что-то сломалось; `present` — встреча уже
 * есть, осталось войти. Значок причины — на углу окошка.
 */
const REFUSALS: Record<TelegramRefusal, { icon: ReactNode; way: Way; art: Pose }> = {
  TG_INIT_DATA: { icon: <ShieldX size={24} />, way: 'close', art: 'firm' },
  TG_SESSION: { icon: <ShieldX size={24} />, way: 'close', art: 'sad' },
  TG_NOT_MEMBER: { icon: <Lock size={24} />, way: 'close', art: 'firm' },
  TG_NOT_ADMIN: { icon: <Lock size={24} />, way: 'reopen', art: 'firm' },
  // Бот не админ и участников беседы ему не видно (M3): сделают его администратором — «Обновить» и войти.
  TG_BOT_NOT_ADMIN: { icon: <EyeOff size={24} />, way: 'reopen', art: 'firm' },
  TG_PLACE_UNKNOWN: { icon: <MessageCircleOff size={24} />, way: 'close', art: 'sad' },
  TG_PLACE_GONE: { icon: <MessageCircleOff size={24} />, way: 'close', art: 'sad' },
  TG_NO_MEETING: { icon: <VideoOff size={24} />, way: 'reopen', art: 'sad' },
  TG_MEETING_GONE: { icon: <VideoOff size={24} />, way: 'reopen', art: 'sad' },
  TG_ALREADY_BOUND: { icon: <Video size={24} />, way: 'enter', art: 'present' },
  TG_RATE_LIMIT: { icon: <Hourglass size={24} />, way: 'retry', art: 'firm' },
  TG_OFF: { icon: <CloudOff size={24} />, way: 'retry', art: 'sad' },
  // Код привязки (шаг 4б) из камеры телефона не подошёл или устарел: новый выдаёт Cord, отсюда — только закрыть.
  TG_CODE_INVALID: { icon: <KeyRound size={24} />, way: 'close', art: 'sad' },
  TG_CODE_EXPIRED: { icon: <TimerOff size={24} />, way: 'close', art: 'sad' },
};

const known = (code: string): code is TelegramRefusal => Object.hasOwn(REFUSALS, code);

/**
 * Отказ — экраном, не алертом: у каждого отказа службы своя пара из каталога — заголовок (что случилось) и пояснение
 * (что делать дальше), законченной фразой, как прочие экраны Mini App, — и одно главное действие. Фраза службы остаётся
 * журналу и реестру ошибок. Отказ ядра, обрыв сети и прочее — общий заголовок (или свой, `title`), сам отказ на языке
 * человека (`message`: `failureText`) и «Повторить».
 */
export function Refused({
  code,
  title: own,
  message,
  onRetry,
  onReopen,
  onClose,
}: {
  code: string;
  title?: string;
  message: string;
  onRetry: () => void;
  onReopen: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const refusal = known(code)
    ? REFUSALS[code]
    : { icon: <TriangleAlert size={24} />, way: 'retry' as const, art: 'sad' as const };
  const title = known(code)
    ? t(($) => $.telegram.refused[code].title)
    : (own ?? t(($) => $.telegram.refused.failed));
  const body = known(code) ? t(($) => $.telegram.refused[code].body) : message;
  const close = (
    <Button
      variant={refusal.way === 'close' ? 'primary' : 'secondary'}
      size="lg"
      icon={<X />}
      onClick={onClose}
    >
      {t(($) => $.common.close)}
    </Button>
  );
  return (
    <Screen art={refusal.art} badge={<ScreenIcon>{refusal.icon}</ScreenIcon>} title={title} body={body}>
      {refusal.way === 'retry' && (
        <Button variant="primary" size="lg" icon={<RotateCcw />} onClick={onRetry}>
          {t(($) => $.telegram.actions.retry)}
        </Button>
      )}
      {refusal.way === 'reopen' && (
        <Button variant="primary" size="lg" icon={<RefreshCw />} onClick={onReopen}>
          {t(($) => $.telegram.actions.refresh)}
        </Button>
      )}
      {refusal.way === 'enter' && (
        <Button variant="primary" size="lg" icon={<LogIn />} onClick={onReopen}>
          {t(($) => $.telegram.actions.enter)}
        </Button>
      )}
      {close}
    </Screen>
  );
}

/**
 * Человек уже в другой встрече (`409 ALREADY_IN_MEETING` ядра): одна личность — одна встреча за раз (§7.2).
 * «Выйти оттуда и войти сюда» повторяет тот же вход с `leave` — ядро выведет из той встречи в том же шаге.
 */
export function Elsewhere({
  title,
  onMove,
  onClose,
}: {
  title: string;
  onMove: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Screen
      art="point"
      badge={
        <ScreenIcon>
          <ArrowLeftRight size={24} />
        </ScreenIcon>
      }
      title={t(($) => $.meeting.elsewhere.title, { title })}
      body={t(($) => $.telegram.elsewhere.body)}
    >
      <Button variant="primary" size="lg" icon={<LogIn />} onClick={onMove}>
        {t(($) => $.meeting.elsewhere.move)}
      </Button>
      <Button variant="secondary" size="lg" icon={<X />} onClick={onClose}>
        {t(($) => $.common.close)}
      </Button>
    </Screen>
  );
}

/**
 * Привязать не вышло: у места уже есть встреча (`TG_ALREADY_BOUND` при привязке, шаг 4б) — второй админ успел раньше
 * создать или привязать свою. «Открыть её» входит в неё (`app/enter`).
 */
export function Taken({
  place,
  onOpen,
  onClose,
}: {
  place: TelegramPlace;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Screen
      art="present"
      badge={
        <ScreenIcon>
          <Video size={24} />
        </ScreenIcon>
      }
      title={
        place.topicName || place.topic
          ? t(($) => $.telegram.bind.taken.titleTopic)
          : t(($) => $.telegram.bind.taken.titleChat)
      }
      body={t(($) => $.telegram.bind.taken.body)}
    >
      <Button variant="primary" size="lg" icon={<LogIn />} onClick={onOpen}>
        {t(($) => $.telegram.bind.taken.open)}
      </Button>
      <Button variant="secondary" size="lg" icon={<X />} onClick={onClose}>
        {t(($) => $.common.close)}
      </Button>
    </Screen>
  );
}

/** Все серверы заняты (Р-167): ждёт места и пробует войти сам. Пока попытка идёт, «Закрыть» не нажимается. */
export function Full({
  wait,
  busy,
  onRetry,
  onClose,
}: {
  wait: FullWait;
  busy: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Screen
      art="sad"
      badge={
        <ScreenIcon>
          <Hourglass size={24} />
        </ScreenIcon>
      }
      title={t(($) => $.serversFull.title)}
      body={t(($) => $.serversFull.body)}
    >
      <FullRetry wait={wait} busy={busy} onRetry={onRetry} />
      <Button variant="secondary" size="lg" icon={<X />} disabled={busy} onClick={onClose}>
        {t(($) => $.common.close)}
      </Button>
    </Screen>
  );
}
