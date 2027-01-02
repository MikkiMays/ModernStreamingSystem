import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  ChevronRight,
  Copy,
  History,
  MoreHorizontal,
  Plus,
  Star,
  StarOff,
  Trash2,
  Video,
} from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Admission } from '../../api/types';
import type { Translate } from '../../i18n';
import { RoomApi } from '../../api/client';
import { formatCode, type Destination } from '../../core/invitation';
import { towards, type MeetingKind } from '../../core/meeting-mode';
import {
  askable,
  clearRecent,
  fetchPresence,
  forgetRecent,
  markEnded,
  offerCreateTitle,
  useRecentMeetings,
  type Presence,
  type RecentEntry,
} from '../../core/recent-meetings';
import {
  Badge,
  Button,
  Dialog,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  useToast,
} from '../kit';
import { MeetingName } from '../encryption/MeetingName';
import { useRemembered } from '../encryption/use-remembered';
import { useFavoriteMembership, useFavorites } from '../useFavorites';
import { failureText } from '../../core/failure';

/** Как часто спрашивать ядро, идут ли встречи, пока главная видна. */
const PRESENCE_MS = 30_000;

/**
 * Можно ли сейчас вернуться во встречу. Ответ ядра (`rooms/presence`) главнее записи: сохранённую встречу,
 * завершённую когда-то, снова открывают из избранного, и тогда она идёт. Пока ответа нет — нельзя: строка не должна
 * обещать вход, а через миг его забрать. Не ответило вовсе (`failed`) — можно попробовать, если в записи встреча не
 * завершена: снимок перед входом всё равно проверит.
 */
export function canReturn(entry: RecentEntry, presence?: Presence, failed = false): boolean {
  if (!entry.credential) return false;
  if (presence) return presence.state === 'live' || presence.state === 'open';
  return failed && !entry.closedAt;
}

/** Встречи истории и что с ними сейчас; спрашивают двое — раздел и значок в панели, — а вопрос ядру один. */
export function useMeetingHistory() {
  const entries = useRecentMeetings();
  const asked = askable(entries).map((entry) => entry.roomId);
  const presenceKey = ['recent-presence', asked.join(',')];
  const { data, isError } = useQuery({
    queryKey: presenceKey,
    queryFn: () => fetchPresence(entries),
    enabled: asked.length > 0,
    refetchInterval: () => (document.visibilityState === 'visible' ? PRESENCE_MS : false),
    staleTime: PRESENCE_MS / 2,
    placeholderData: keepPreviousData,
    retry: false,
  });
  return {
    entries,
    presence: data,
    presenceKey,
    failed: isError,
    /** Хоть в одной встрече сейчас есть люди — точка у «Истории» в панели. */
    live: entries.some((entry) => entry.credential && data?.get(entry.roomId)?.state === 'live'),
  };
}

/** Строки по дням, новые сверху: порядок списка сохраняется. */
function byDay(entries: RecentEntry[]): [number, RecentEntry[]][] {
  const days = new Map<number, RecentEntry[]>();
  for (const entry of entries) {
    const day = startOfDay(entry.lastAt);
    days.set(day, [...(days.get(day) ?? []), entry]);
  }
  return [...days];
}

/**
 * «История» — раздел главной (Р-169, слово владельца 23.12.2026: «зайти в историю и увидеть все прошлые за неделю, а
 * подключиться можно только к тем, которые ещё активны»). Прежде «Недавние» стояли списком под входом (R148).
 *
 * Сверху «Активные»: вся карточка — одна кнопка (R162), «…» рядом с ней, а не внутри: вложенная кнопка не нажимается с
 * клавиатуры. Ниже — прошлые по дням, строкой журнала: время, название, код. Они не нажимаются и не выглядят кнопкой;
 * «Создать с тем же названием» и «Убрать из истории» — в «…».
 */
export function MeetingHistory({
  onJoin,
  onCreate,
  onBack,
}: {
  onJoin: (destination: Destination) => void;
  onCreate: (kind: MeetingKind) => void;
  /** Узкий экран: панель под бургером — назад на главную стрелкой. */
  onBack?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const { entries, presence, presenceKey, failed } = useMeetingHistory();
  const favorites = useFavorites();
  const membership = useFavoriteMembership();
  const client = useQueryClient();
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const id = useId();
  const saved = new Set(favorites.data?.map((room) => room.roomId));
  const sealed = useRemembered();

  /**
   * Встреча кончилась между опросами: карточка сразу уходит из «Активных» в прошлые, не дожидаясь следующего
   * опроса, и после перезагрузки тоже (запись в списке).
   */
  const over = (entry: RecentEntry) => {
    markEnded(entry.roomId);
    client.setQueryData<Map<string, Presence>>(presenceKey, (known) =>
      new Map(known).set(entry.roomId, {
        roomId: entry.roomId,
        state: 'closed',
        people: 0,
        title: null,
        code: null,
      }),
    );
    toast.add({ title: t(($) => $.home.history.over) });
  };
  const rejoin = async (entry: RecentEntry) => {
    if (!entry.credential || !entry.participantId || busy) return;
    setBusy(entry.roomId);
    try {
      const admission = {
        roomId: entry.roomId,
        credential: entry.credential,
        participantId: entry.participantId,
        inviteUrl: null,
        recoverySeconds: 0,
      } as unknown as Admission;
      admission.snapshot = await new RoomApi(admission).snapshot();
      if (admission.snapshot.closedAt) over(entry);
      else onJoin({ kind: 'recent', admission });
    } catch (error) {
      const status = (error as { status?: number }).status;
      // Комнаты нет (404) или её история уже удалена (410) — встреча кончилась.
      if (status === 404 || status === 410) over(entry);
      // Пропуск больше не годится, а встреча, может быть, идёт: войти по коду, как гость, — но только в неё же.
      else if (status === 403) onJoin({ kind: 'code', code: entry.code, expect: towards(entry.roomId) });
      else
        toast.add({
          title: failureText(
            error,
            'recent',
            t(($) => $.home.history.failed),
          ),
          type: 'danger',
        });
    } finally {
      setBusy(null);
    }
  };
  const again = (entry: RecentEntry) => {
    offerCreateTitle(entry.title);
    // Вид — прежний: вместо шифрованной встречи обычная сама не появляется (Р-210).
    onCreate(sealed.has(entry.roomId) ? 'sealed' : 'open');
  };
  const copyCode = (entry: RecentEntry) =>
    void navigator.clipboard
      .writeText(formatCode(entry.code))
      .then(() => toast.add({ title: t(($) => $.home.history.copied), type: 'success' }))
      .catch(() => toast.add({ title: t(($) => $.home.history.copyFailed), type: 'danger' }));
  const toggleFavorite = (entry: RecentEntry) => {
    const was = saved.has(entry.roomId);
    void (
      was
        ? membership.remove(entry.roomId)
        : membership.save({ roomId: entry.roomId, credential: entry.credential! })
    )
      .then(() =>
        toast.add({
          title: was ? t(($) => $.home.history.unfavorited) : t(($) => $.home.history.favorited),
          type: 'success',
        }),
      )
      .catch((error: unknown) => toast.add({ title: failureText(error, 'favorites'), type: 'danger' }));
  };

  const language = i18n.resolvedLanguage ?? 'ru';
  const active = entries.filter((entry) => canReturn(entry, presence?.get(entry.roomId), failed));
  const past = entries.filter((entry) => !active.includes(entry));

  return (
    <section className="home-history" aria-labelledby={`${id}-title`}>
      <header className="home-history__head">
        {onBack && (
          <IconButton label={t(($) => $.home.shell.back)} onClick={onBack}>
            <ArrowLeft size={20} />
          </IconButton>
        )}
        <h1 id={`${id}-title`} className="home-history__title">
          {t(($) => $.home.history.title)}
        </h1>
        {entries.length > 0 && (
          <Button variant="quiet" size="sm" onClick={() => setClearing(true)}>
            {t(($) => $.home.history.clear)}
          </Button>
        )}
      </header>
      {entries.length ? (
        <p className="home-history__note">{t(($) => $.home.history.note)}</p>
      ) : (
        <div className="home-history__empty">
          <History size={24} aria-hidden="true" />
          <strong>{t(($) => $.home.history.empty)}</strong>
          <p>{t(($) => $.home.history.emptyText)}</p>
        </div>
      )}
      {active.length > 0 && (
        <section className="home-history__group" aria-labelledby={`${id}-active`}>
          <h2 id={`${id}-active`}>{t(($) => $.home.history.active)}</h2>
          <ul className="home-history__active">
            {active.map((entry) => (
              <ActiveRow
                key={entry.roomId}
                entry={entry}
                presence={presence?.get(entry.roomId)}
                when={visitedAt(entry.lastAt, language, t)}
                busy={busy === entry.roomId}
                favorite={saved.has(entry.roomId)}
                encrypted={sealed.has(entry.roomId)}
                onOpen={() => void rejoin(entry)}
                onCopy={() => copyCode(entry)}
                onFavorite={() => toggleFavorite(entry)}
                onForget={() => forgetRecent(entry.roomId)}
              />
            ))}
          </ul>
        </section>
      )}
      {byDay(past).map(([day, meetings]) => (
        <section key={day} className="home-history__group" aria-labelledby={`${id}-${day}`}>
          <h2 id={`${id}-${day}`}>{dayName(day, language, t)}</h2>
          <ul className="home-history__past">
            {meetings.map((entry) => (
              <PastRow
                key={entry.roomId}
                entry={entry}
                title={presence?.get(entry.roomId)?.title || entry.title}
                time={timeOf(entry.lastAt, language)}
                encrypted={sealed.has(entry.roomId)}
                onAgain={() => again(entry)}
                onForget={() => forgetRecent(entry.roomId)}
              />
            ))}
          </ul>
        </section>
      ))}
      <Dialog
        open={clearing}
        onOpenChange={setClearing}
        size="sm"
        title={t(($) => $.home.history.clearTitle)}
        description={t(($) => $.home.history.clearText)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setClearing(false)}>
              {t(($) => $.home.history.cancel)}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                clearRecent();
                setClearing(false);
              }}
            >
              {t(($) => $.home.history.clearConfirm)}
            </Button>
          </>
        }
      />
    </section>
  );
}

function ActiveRow({
  entry,
  presence,
  when,
  busy,
  favorite,
  encrypted,
  onOpen,
  onCopy,
  onFavorite,
  onForget,
}: {
  entry: RecentEntry;
  presence?: Presence;
  when: string;
  busy: boolean;
  /** Встреча уже в избранном: пункт меню убирает её оттуда. */
  favorite: boolean;
  /** Устройство помнит эту встречу шифрованной. */
  encrypted: boolean;
  onOpen: () => void;
  onCopy: () => void;
  onFavorite: () => void;
  onForget: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const title = presence?.title || entry.title;
  const live = presence?.state === 'live';
  const people = live ? t(($) => $.home.history.people, { count: presence.people }) : null;
  const rejoin = t(($) => $.home.history.rejoinNamed, { title });
  // Слова действия на карточке нет (R177): вся карточка — нажимаемая встреча со стрелкой, а действие — в имени
  // кнопки для диктора. Код, время и сколько людей — описанием.
  return (
    <li className="home-recent__row">
      <button
        type="button"
        className="home-recent__open"
        aria-label={encrypted ? `${rejoin}. ${t(($) => $.prejoin.encryption.meeting)}` : rejoin}
        aria-describedby={people ? `${id}-meta ${id}-people` : `${id}-meta`}
        aria-busy={busy || undefined}
        onClick={onOpen}
      >
        <span className="home-recent__icon" aria-hidden="true">
          {live ? <span className="home-recent__dot" /> : <Video size={16} />}
        </span>
        <span className="home-recent__text">
          <MeetingName name={title} encrypted={encrypted} className="home-recent__name" />
          {/* Код — последним: на телефоне многоточие срезает его (он есть в «…»), а не то, когда здесь были. */}
          <span className="home-recent__meta" id={`${id}-meta`}>
            {when}
            {presence?.state === 'open' && <> · {t(($) => $.home.history.nobody)}</>} ·{' '}
            {formatCode(entry.code)}
          </span>
        </span>
        {people && (
          <Badge variant="success" className="home-recent__people" id={`${id}-people`}>
            {people}
          </Badge>
        )}
        <span className="home-recent__chevron" aria-hidden="true">
          {busy ? <span className="ui-spinner" /> : <ChevronRight size={16} />}
        </span>
      </button>
      <RowMenu title={title}>
        <MenuItem icon={<Copy size={16} />} onClick={onCopy}>
          {t(($) => $.home.history.copyCode)}
        </MenuItem>
        <MenuItem icon={favorite ? <StarOff size={16} /> : <Star size={16} />} onClick={onFavorite}>
          {favorite ? t(($) => $.home.history.unfavorite) : t(($) => $.home.history.favorite)}
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<Trash2 size={16} />} destructive onClick={onForget}>
          {t(($) => $.home.history.forget)}
        </MenuItem>
      </RowMenu>
    </li>
  );
}

function PastRow({
  entry,
  title,
  time,
  encrypted,
  onAgain,
  onForget,
}: {
  entry: RecentEntry;
  title: string;
  time: string;
  /** Устройство помнит эту встречу шифрованной. */
  encrypted: boolean;
  onAgain: () => void;
  onForget: () => void;
}) {
  const { t } = useTranslation();
  return (
    <li className="home-past">
      <time dateTime={new Date(entry.lastAt).toISOString()}>{time}</time>
      <MeetingName name={title} encrypted={encrypted} className="home-past__name" />
      <span className="home-past__code">{formatCode(entry.code)}</span>
      <RowMenu title={title}>
        <MenuItem icon={<Plus size={16} />} onClick={onAgain}>
          {t(($) => $.home.history.again)}
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<Trash2 size={16} />} destructive onClick={onForget}>
          {t(($) => $.home.history.forget)}
        </MenuItem>
      </RowMenu>
    </li>
  );
}

function RowMenu({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <Menu>
      <MenuTrigger
        render={
          <IconButton
            size="sm"
            label={t(($) => $.home.history.menu, { title })}
            className="home-recent__menu"
          >
            <MoreHorizontal size={16} />
          </IconButton>
        }
      />
      <MenuContent align="end">{children}</MenuContent>
    </Menu>
  );
}

const startOfDay = (at: number) => {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
};
/** Начало вчерашнего дня — календарём, а не вычитанием суток: в день перевода часов их не 24 часа. */
const startOfYesterday = () => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
};
const timeOf = (at: number, language: string) =>
  new Date(at).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });

/** «Сегодня» / «Вчера» / «понедельник, 21 декабря» — в языке интерфейса. */
function dayName(day: number, language: string, t: Translate) {
  if (day === startOfDay(Date.now())) return t(($) => $.home.history.today);
  if (day === startOfYesterday()) return t(($) => $.home.history.yesterday);
  return new Date(day).toLocaleDateString(language, { weekday: 'long', day: 'numeric', month: 'long' });
}

/** «14:20» сегодня, «Вчера, 14:20», «21 дек., 14:20» — в языке интерфейса. */
function visitedAt(at: number, language: string, t: Translate) {
  const day = startOfDay(at);
  const time = timeOf(at, language);
  if (day === startOfDay(Date.now())) return time;
  if (day === startOfYesterday()) return `${t(($) => $.home.history.yesterday)}, ${time}`;
  return `${new Date(at).toLocaleDateString(language, { day: 'numeric', month: 'short' })}, ${time}`;
}
