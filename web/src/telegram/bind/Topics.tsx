import { useEffect, useId, useState, type CSSProperties, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Hash, LoaderCircle, Plus } from 'lucide-react';
import { usePicture } from '../../core/avatar';
import { failureText } from '../../core/failure';
import { Button } from '../../ui/kit';
import type { TelegramApi, TelegramTopic, TelegramTopics } from '../api';
import './bind.css';

/** Имя темы — до 128 знаков (Telegram и служба, `places.clean`). */
const NAME_MAX = 128;
/** Цвет значка темы Telegram — только `#RRGGBB`. */
const TOPIC_COLOR = /^#[0-9a-f]{6}$/i;

/**
 * Значок темы, как его рисует Telegram: эмодзи темы, без него — кружок цвета темы с её буквой; вся беседа (General) —
 * решётка. Рисунок: тему называет строка рядом.
 */
function TopicIcon({ topic }: { topic: TelegramTopic | null }) {
  const [emoji, failed] = usePicture(topic?.emoji);
  if (!topic)
    return (
      <span className="tg-topic-icon tg-topic-icon--general" aria-hidden="true">
        <Hash size={16} />
      </span>
    );
  if (emoji)
    return (
      <span className="tg-topic-icon" aria-hidden="true">
        <img src={emoji} alt="" onError={failed} />
      </span>
    );
  const color = topic.color && TOPIC_COLOR.test(topic.color) ? topic.color : null;
  return (
    <span
      className="tg-topic-icon tg-topic-icon--letter"
      aria-hidden="true"
      style={color ? ({ '--topic': color } as CSSProperties) : undefined}
    >
      {Array.from(topic.name.trim())[0]?.toLocaleUpperCase() ?? '#'}
    </span>
  );
}

/**
 * «Темы» беседы-форума (шаг 4б) — одним списком: вся беседа (General) и открытые темы по имени, у каждой — есть ли
 * встреча. Два случая:
 * - `bind` — запуск по коду камерой: куда привязать встречу. Строка без встречи нажимается вся; со встречей — тихая
 *   отметка «Встреча есть» (у места уже есть встреча — второй не будет). Ниже — «Новая тема»: тема заводится и
 *   встреча привязывается к ней;
 * - `manage` — лист «Встреча беседы» у админа: у темы без встречи — «Создать встречу», ниже — «Новая тема со
 *   встречей».
 *
 * `onPlace` — выбранное место (`p…`): привязать к нему или создать в нём встречу; новая тема — сначала `newTopic`,
 * затем её место. Отказ — словами под списком; список остаётся.
 */
export function Topics({
  api,
  mode,
  onPlace,
}: {
  api: Pick<TelegramApi, 'topics' | 'newTopic'>;
  mode: 'bind' | 'manage';
  onPlace: (place: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const field = useId();
  const [list, setList] = useState<TelegramTopics | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');

  useEffect(() => {
    let active = true;
    api.topics().then(
      (answer) => active && setList(answer),
      (problem: unknown) => active && setError(failureText(problem, 'telegram')),
    );
    return () => {
      active = false;
    };
  }, [api]);

  const go = async (key: string, job: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    setError('');
    try {
      await job();
    } catch (problem) {
      setError(failureText(problem, 'telegram'));
    } finally {
      setBusy(null);
    }
  };
  const create = (event: FormEvent) => {
    event.preventDefault();
    const clean = name.trim();
    if (!clean) return;
    void go('new', async () => {
      const { place } = await api.newTopic(clean);
      await onPlace(place.id);
    });
  };

  if (!list)
    return error ? (
      <p className="tg-bind-note" role="alert">
        {error}
      </p>
    ) : (
      <p className="tg-bind-note" role="status">
        <LoaderCircle size={16} className="spin" aria-hidden="true" />{' '}
        {t(($) => $.telegram.bind.topics.loading)}
      </p>
    );

  const rows: { place: string; name: string; topic: TelegramTopic | null; meeting: boolean }[] = [
    {
      place: list.general.place,
      name: t(($) => $.telegram.bind.topics.whole),
      topic: null,
      meeting: list.general.meeting,
    },
    ...list.topics
      .filter((topic) => !topic.closed)
      .map((topic) => ({ place: topic.place, name: topic.name, topic, meeting: topic.meeting })),
  ];
  const has = (meeting: boolean) =>
    meeting ? <span className="tg-hub__row-chat">{t(($) => $.telegram.bind.topics.has)}</span> : null;

  return (
    <div className="tg-topics">
      <ul className="tg-hub__group tg-topics__list">
        {rows.map((row) => (
          <li key={row.place}>
            {mode === 'bind' ? (
              <button
                type="button"
                className="tg-hub__row tg-topics__row"
                disabled={row.meeting || !!busy}
                aria-busy={busy === row.place || undefined}
                onClick={() => void go(row.place, () => onPlace(row.place))}
              >
                <TopicIcon topic={row.topic} />
                <span className="tg-hub__row-text">
                  <span className="tg-hub__row-name">{row.name}</span>
                  {has(row.meeting)}
                </span>
                {row.meeting ? null : busy === row.place ? (
                  <LoaderCircle size={16} className="spin" aria-hidden="true" />
                ) : (
                  <ChevronRight size={16} className="tg-topics__chevron" aria-hidden="true" />
                )}
              </button>
            ) : (
              <div className="tg-hub__row tg-topics__row">
                <TopicIcon topic={row.topic} />
                <span className="tg-hub__row-text">
                  <span className="tg-hub__row-name">{row.name}</span>
                  {has(row.meeting)}
                </span>
                {!row.meeting && (
                  // Подпись короткая — имя темы у строки; читалке — целиком: «Создать встречу: Север».
                  <Button
                    size="sm"
                    icon={<Plus />}
                    loading={busy === row.place}
                    disabled={!!busy}
                    aria-label={t(($) => $.telegram.bind.topics.createIn, { name: row.name })}
                    onClick={() => void go(row.place, () => onPlace(row.place))}
                  >
                    {t(($) => $.telegram.bind.topics.create)}
                  </Button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {naming ? (
        <form className="tg-topics__new" onSubmit={create}>
          <label className="tg-topics__label" htmlFor={field}>
            {t(($) => $.telegram.bind.topics.name)}
          </label>
          <input
            id={field}
            className="ui-input"
            value={name}
            maxLength={NAME_MAX}
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <Button type="submit" variant="primary" loading={busy === 'new'} disabled={!name.trim() || !!busy}>
            {mode === 'bind'
              ? t(($) => $.telegram.bind.topics.createBind)
              : t(($) => $.telegram.bind.topics.createMeeting)}
          </Button>
        </form>
      ) : (
        <Button variant="quiet" icon={<Plus />} disabled={!!busy} onClick={() => setNaming(true)}>
          {mode === 'bind'
            ? t(($) => $.telegram.bind.topics.new)
            : t(($) => $.telegram.bind.topics.newMeeting)}
        </Button>
      )}
      {error && (
        <p className="tg-bind-note tg-bind-note--error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
