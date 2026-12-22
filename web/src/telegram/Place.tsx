import { useId, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleHelp, Link2, MessagesSquare, Plus, RefreshCw, X } from 'lucide-react';
import { avatarTone, usePicture } from '../core/avatar';
import type { Translate } from '../i18n';
import { Button } from '../ui/kit';
import type { TelegramPlace } from './api';
import { Screen, ScreenIcon } from './Screen';
// Стили знака — здесь, а не в `telegram.css`: знак рисует и обычный веб (панель «Подключить Telegram», Ruling 15).
import './place.css';

/** Первая буква (графема: эмодзи в названиях бесед — обычное дело) — для кружка места. */
function initial(name: string): string {
  const text = name.trim();
  if (!text) return '#';
  const first =
    typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)[Symbol.iterator]().next()
          .value?.segment
      : Array.from(text)[0];
  return (first ?? '#').toLocaleUpperCase();
}

/** Беседа без названия называется «Cord» — как её встречу называет служба (`places/title.go`), а не пустой строкой. */
function chatName(place: TelegramPlace): string {
  return place.chatTitle.trim() || 'Cord';
}

/**
 * Название места в списке (хаб, шаг 5) — одно правило на «Главную» и «Друзей»: тема — её имя, тема без известного
 * имени — «Тема», беседа целиком — её название; `chat` — беседа под названием, только у темы.
 */
export function placeTitle(t: Translate, place: TelegramPlace): { name: string; chat: string | null } {
  if (place.topicName) return { name: place.topicName, chat: chatName(place) };
  if (place.topic) return { name: t(($) => $.telegram.hub.places.topicUnnamed), chat: chatName(place) };
  return { name: chatName(place), chat: null };
}

/** Цвет значка темы Telegram — только `#RRGGBB` (служба шлёт его так; иное — без значка). */
const TOPIC_COLOR = /^#[0-9a-f]{6}$/i;

/**
 * Знак места — кружок, как его рисует сам Telegram: фото беседы, а без фото (или не загрузилось) — буква. У темы на
 * «4 часа» кружка — значок: эмодзи темы, а без него — кружок цвета темы Telegram с её буквой (без цвета — значка нет).
 * Один на дверь и хаб:
 * - `64` — дверь беседы (`PlaceMark`), как с шага 3: буква места на цвете кнопок Telegram, значок 24 с эмодзи 20;
 * - `48` — строка хаба: знак беседы — её буква на паре `--avatar-N-*` по её названию (у всех тем беседы один знак,
 *   тему называет значок и строка), значок 20 с эмодзи 16 (Ruling 4: ступени шкалы);
 * - `28` — строка «Бесед» в панели главной сайта (шаг 6): та же буква, что у строки хаба, ростом с плитку встречи
 *   избранного; значок 16 с эмодзи 12.
 * Картинка, которая не загрузилась, не просится снова — память неудач общая с лицами (`usePicture`). Знак — рисунок:
 * место названо текстом рядом, читалке он не нужен.
 */
export function PlaceSign({
  place,
  size,
}: {
  place: TelegramPlace & { color?: string | null };
  size: 28 | 48 | 64;
}) {
  const [picture, pictureFailed] = usePicture(place.picture);
  const [emoji, emojiFailed] = usePicture(place.emoji);
  const row = size !== 64;
  const letter = row ? initial(chatName(place)) : initial(place.topicName ?? place.chatTitle);
  const color =
    (place.topicName || place.topic) && place.color && TOPIC_COLOR.test(place.color) ? place.color : null;
  return (
    <span
      className="tg-place__mark"
      aria-hidden="true"
      {...(row ? { 'data-size': size, 'data-tone': avatarTone(chatName(place)) } : {})}
    >
      {picture ? <img className="tg-place__picture" src={picture} alt="" onError={pictureFailed} /> : letter}
      {emoji ? (
        <span className="tg-place__emoji">
          <img src={emoji} alt="" onError={emojiFailed} />
        </span>
      ) : (
        color && (
          <span className="tg-place__emoji">
            <span className="tg-place__topic" style={{ '--topic': color } as CSSProperties}>
              {place.topicName ? initial(place.topicName) : null}
            </span>
          </span>
        )
      )}
    </span>
  );
}

/**
 * Место беседы на экранах двери, как его рисует сам Telegram: знак места ({@link PlaceSign}, 64) и имя. У темы — её
 * имя и беседа под ним, а эмодзи темы — значком на «4 часа» кружка; так человек сразу видит, о какой беседе или теме
 * экран (одна дверь — одно место). На экранах с маскотом тот же знак двери стоит значком на углу окошка — ростом 48
 * (`telegram.css`), имя и беседа — под окошком (`sign={false}`). `named={false}` — имя места уже в заголовке экрана: дважды подряд его не пишем,
 * остаётся кружок и беседа темы. Тема без известного имени в заголовке названа «этой темой» — беседа под кружком
 * говорит, чья она. `sign={false}` — знак места уже стоит значком на углу окошка с маскотом (`Screen`, `badge`):
 * остаются имя и беседа, а когда сказать нечего — ничего.
 */
export function PlaceMark({
  place,
  named = true,
  sign = true,
}: {
  place: TelegramPlace;
  named?: boolean;
  sign?: boolean;
}) {
  const name = place.topicName ?? place.chatTitle;
  const chat = place.topicName || (place.topic && !named) ? place.chatTitle : null;
  if (!sign && !named && !chat) return null;
  return (
    <div className="tg-place">
      {sign && <PlaceSign place={place} size={64} />}
      {named && <span className="tg-place__name">{name}</span>}
      {chat && <span className="tg-place__chat">{chat}</span>}
    </div>
  );
}

/** Заголовок экрана создания: тема по имени, тема без имени (L1) или беседа. */
function createTitle(t: Translate, place: TelegramPlace): string {
  if (place.topicName) return t(($) => $.telegram.create.titleTopic, { name: place.topicName });
  if (place.topic) return t(($) => $.telegram.create.titleTopicUnnamed);
  return t(($) => $.telegram.create.titleChat, { name: place.chatTitle });
}

/**
 * Встречи нет, человек — админ беседы (§7.3): «Создать встречу» — новая, или «Привязать существующую» (шаг 4б) —
 * встречу, которая уже идёт в Cord, по коду её создателя (`bind/Redeem.tsx`); «Как это работает» — пояснение под
 * кнопками. Встреча беседы называется как беседа или тема и в Cord не переименовывается (шаг 4а, решение владельца
 * 12.12): название ставит служба, поля нет. Ответ создания — пропуск: админ сразу во встрече; отказ — экран отказа
 * (`TelegramApp`). Место открыто из хаба (шаг 5) — ещё «Закрыть» (`onClose`): назад в хаб; у двери беседы её нет,
 * закрывает сам Telegram.
 */
export function CreateMeeting({
  place,
  onCreate,
  onBind,
  onClose,
}: {
  place: TelegramPlace;
  onCreate: () => Promise<void>;
  /** «Привязать существующую» — экран кода. */
  onBind: () => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const how = useId();
  const [busy, setBusy] = useState(false);
  const [explained, setExplained] = useState(false);
  const create = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onCreate();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Screen
      art="present"
      badge={<PlaceSign place={place} size={64} />}
      mark={<PlaceMark place={place} named={false} sign={false} />}
      title={createTitle(t, place)}
      body={
        place.topicName || place.topic
          ? t(($) => $.telegram.create.bodyTopic)
          : t(($) => $.telegram.create.bodyChat)
      }
    >
      <Button variant="primary" size="lg" icon={<Plus />} loading={busy} onClick={() => void create()}>
        {t(($) => $.telegram.create.submit)}
      </Button>
      {/* Подпись — та же, что во втором шаге панели Cord («Открыть Cord» → «Привязать существующую»), на всех языках. */}
      <Button variant="secondary" size="lg" icon={<Link2 />} disabled={busy} onClick={onBind}>
        {t(($) => $.telegram.connect.existing)}
      </Button>
      {onClose && (
        <Button variant="secondary" size="lg" icon={<X />} onClick={onClose}>
          {t(($) => $.common.close)}
        </Button>
      )}
      <Button
        variant="quiet"
        icon={<CircleHelp />}
        aria-expanded={explained}
        aria-controls={how}
        onClick={() => setExplained((open) => !open)}
      >
        {t(($) => $.telegram.bind.how)}
      </Button>
      <p id={how} className="tg-bind-how" hidden={!explained}>
        {t(($) => $.telegram.bind.howBody)}
      </p>
    </Screen>
  );
}

/** Встречи нет, человек — участник: её создаёт админ. «Проверить снова» — вдруг уже создал. */
export function NoMeeting({
  place,
  onRefresh,
  onClose,
}: {
  place: TelegramPlace;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Screen
      art="ready"
      badge={<PlaceSign place={place} size={64} />}
      mark={<PlaceMark place={place} sign={false} />}
      title={t(($) => $.telegram.empty.title)}
      body={t(($) => $.telegram.empty.body)}
    >
      <Button variant="primary" size="lg" icon={<RefreshCw />} onClick={onRefresh}>
        {t(($) => $.telegram.empty.refresh)}
      </Button>
      <Button variant="secondary" size="lg" icon={<X />} onClick={onClose}>
        {t(($) => $.common.close)}
      </Button>
    </Screen>
  );
}

/**
 * Mini App открыт не дверью беседы (личка бота, меню), а хаба человеку нет (шаг 5: служба ответила `hub: false` или
 * старше шага 5): встречи живут в беседах.
 */
export function OpenFromChat({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Screen
      art="point"
      badge={
        <ScreenIcon>
          <MessagesSquare size={24} />
        </ScreenIcon>
      }
      title={t(($) => $.telegram.lobby.title)}
      body={t(($) => $.telegram.lobby.body)}
    >
      <Button variant="primary" size="lg" icon={<X />} onClick={onClose}>
        {t(($) => $.common.close)}
      </Button>
    </Screen>
  );
}
