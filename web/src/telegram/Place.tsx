import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { MessagesSquare, Plus, RefreshCw, X } from 'lucide-react';
import { Button, Field, Input } from '../ui/kit';
import type { TelegramPlace } from './api';
import { Screen, ScreenIcon } from './Screen';

/** Сколько знаков в названии встречи принимает ядро (служба режет так же). */
const TITLE_MAX = 80;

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
 * Место беседы, как его рисует сам Telegram: кружок с первой буквой и имя. У темы — её имя и беседа под ним;
 * так человек сразу видит, о какой беседе или теме экран (одна дверь — одно место). `named={false}` — имя места
 * уже в заголовке экрана: дважды подряд его не пишем, остаётся кружок и беседа темы.
 */
export function PlaceMark({ place, named = true }: { place: TelegramPlace; named?: boolean }) {
  const name = place.topicName ?? place.chatTitle;
  return (
    <div className="tg-place">
      <span className="tg-place__mark" aria-hidden="true">
        {initial(name)}
      </span>
      {named && <span className="tg-place__name">{name}</span>}
      {place.topicName && <span className="tg-place__chat">{place.chatTitle}</span>}
    </div>
  );
}

/**
 * Встречи нет, человек — админ беседы (§7.3): название (по умолчанию — тема или беседа) и «Создать встречу».
 * Пустое название — его выберет служба (имя темы, иначе беседы). Ответ — пропуск: админ сразу во встрече.
 */
export function CreateMeeting({
  place,
  onCreate,
}: {
  place: TelegramPlace;
  onCreate: (title: string | undefined) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(place.topicName ?? place.chatTitle);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await onCreate(title.trim() || undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Screen
      mark={<PlaceMark place={place} named={false} />}
      title={
        place.topicName
          ? t(($) => $.telegram.create.titleTopic, { name: place.topicName })
          : t(($) => $.telegram.create.titleChat, { name: place.chatTitle })
      }
      body={t(($) => $.telegram.create.body)}
    >
      <form className="tg-form" onSubmit={(event) => void submit(event)}>
        <Field label={t(($) => $.telegram.create.field)}>
          <Input
            value={title}
            maxLength={TITLE_MAX}
            enterKeyHint="go"
            autoComplete="off"
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" size="lg" icon={<Plus />} loading={busy}>
          {t(($) => $.telegram.create.submit)}
        </Button>
      </form>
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

/** Mini App открыт не дверью беседы (личка бота, меню): встречи живут в беседах. Хаб — следующий шаг. */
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
