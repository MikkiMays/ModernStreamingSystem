import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MessagesSquare, Plus, RefreshCw, X } from 'lucide-react';
import { avatarSource } from '../core/avatar';
import type { Translate } from '../i18n';
import { Button } from '../ui/kit';
import type { TelegramPlace } from './api';
import { Screen, ScreenIcon } from './Screen';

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

/**
 * Картинка службы, которую можно показать: путь со своего домена (`avatarSource`, как у лиц людей) и ещё не
 * отказавший. Не загрузилась (служба недоступна, картинку вычистили) — `null`, и место рисуется без неё; новый
 * адрес — новая попытка.
 */
function usePicture(src: string | null | undefined): [string | null, () => void] {
  const picture = avatarSource(src);
  const [failed, setFailed] = useState<string | null>(null);
  return [picture === failed ? null : picture, () => setFailed(picture)];
}

/**
 * Место беседы, как его рисует сам Telegram: кружок с фото беседы (нет фото или не загрузилось — первая буква) и
 * имя. У темы — её имя и беседа под ним, а эмодзи темы — значком на «4 часа» кружка; так человек сразу видит, о
 * какой беседе или теме экран (одна дверь — одно место). `named={false}` — имя места уже в заголовке экрана: дважды
 * подряд его не пишем, остаётся кружок и беседа темы. Тема без известного имени в заголовке названа «этой темой» —
 * беседа под кружком говорит, чья она. Кружок — рисунок: имя и беседа сказаны текстом, читалке он не нужен.
 */
export function PlaceMark({ place, named = true }: { place: TelegramPlace; named?: boolean }) {
  const name = place.topicName ?? place.chatTitle;
  const chat = place.topicName || (place.topic && !named) ? place.chatTitle : null;
  const [picture, pictureFailed] = usePicture(place.picture);
  const [emoji, emojiFailed] = usePicture(place.emoji);
  return (
    <div className="tg-place">
      <span className="tg-place__mark" aria-hidden="true">
        {picture ? (
          <img className="tg-place__picture" src={picture} alt="" onError={pictureFailed} />
        ) : (
          initial(name)
        )}
        {emoji && (
          <span className="tg-place__emoji">
            <img src={emoji} alt="" onError={emojiFailed} />
          </span>
        )}
      </span>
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
 * Встречи нет, человек — админ беседы (§7.3): одна кнопка «Создать встречу». Встреча беседы называется как беседа
 * или тема и в Cord не переименовывается (шаг 4а, решение владельца 12.12): название ставит служба, поля нет.
 * Ответ — пропуск: админ сразу во встрече; отказ — экран отказа (`TelegramApp`). Место открыто из хаба (шаг 5) —
 * ещё «Закрыть» (`onClose`): назад в хаб; у двери беседы её нет, закрывает сам Telegram.
 */
export function CreateMeeting({
  place,
  onCreate,
  onClose,
}: {
  place: TelegramPlace;
  onCreate: () => Promise<void>;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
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
      mark={<PlaceMark place={place} named={false} />}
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
      {onClose && (
        <Button variant="secondary" size="lg" icon={<X />} onClick={onClose}>
          {t(($) => $.common.close)}
        </Button>
      )}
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
      mark={<PlaceMark place={place} />}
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
      mark={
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
