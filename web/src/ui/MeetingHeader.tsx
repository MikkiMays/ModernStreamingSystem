import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, MessagesSquare, MonitorUp, MonitorX, Pencil, Settings2, Star, UserPlus } from 'lucide-react';
import type { Meeting } from '../core/meeting';
import { allowed } from '../core/permissions';
import type { MediaState } from '../media/session';
import type { Participant } from '../api/types';
import { formatCode } from '../core/invitation';
import { formatDuration, readStartedAt, spokenDuration } from '../core/meeting-clock';
import type { Translate } from '../i18n';
import { IconButton } from './kit';
import { CinemaTraffic, MeetingEnds } from './abuse/Notices';
import { EncryptionMark } from './encryption/EncryptionMark';
import { HelpButton } from './support/HelpButton';
import { Logo } from './brand/Logo';
import { Ping } from './Ping';
import { useStore } from './primitives';
import { useSaved } from './useTelegramAccount';
import { RemoveFromAccountDialog, removingEjects } from './account/RemoveFromAccount';
import './meeting-header.css';

export interface HeaderStatus {
  label: string;
  tone: 'neutral' | 'progress' | 'warning';
}

/**
 * Что сказать рядом с названием (T25).
 *
 * Нормальное состояние молчит: «В эфире» в шапке говорило то, что и так видно по лицам на сцене,
 * и стояло отдельной таблеткой на самом заметном месте экрана. Остаются только состояния, о которых
 * надо знать, — и стоят они у названия встречи, к которой относятся.
 */
export function headerStatus(
  t: Translate,
  ended: string | null,
  self: Pick<Participant, 'status'> | undefined,
  media: Pick<MediaState, 'status'>,
): HeaderStatus | null {
  if (ended) return { label: t(($) => $.meeting.header.ended), tone: 'neutral' };
  if (self?.status === 'WAITING') return { label: t(($) => $.meeting.header.waiting), tone: 'neutral' };
  if (media.status === 'connected') return null;
  if (media.status === 'recovering') return { label: t(($) => $.meeting.header.recovering), tone: 'warning' };
  return { label: t(($) => $.meeting.header.connecting), tone: 'progress' };
}

/**
 * Сколько идёт встреча — по часам сервера, раз в секунду. Пока ядро не прислало `startedAt`
 * (во встрече ещё нет двоих, или ядро старше WP1), времени нет.
 */
function useDuration(meeting: Meeting, startedAt: number | null, running: boolean) {
  const [now, setNow] = useState(() => meeting.serverNow());
  useEffect(() => {
    if (startedAt === null || !running) return;
    setNow(meeting.serverNow());
    const timer = setInterval(() => setNow(meeting.serverNow()), 1000);
    return () => clearInterval(timer);
  }, [meeting, startedAt, running]);
  return startedAt === null ? null : now - startedAt;
}

export function MeetingHeader({
  meeting,
  canEdit,
  onInvite,
  onSettings,
  onPeople,
  onDiagnostics,
}: {
  meeting: Meeting;
  /** Ведущему название — ещё и кнопка настроек встречи. */
  canEdit: boolean;
  onInvite: () => void;
  onSettings: () => void;
  /** Вкладка «Участники» — «Все участники» в панели «Шифрование». */
  onPeople?: () => void;
  /** «Диагностика» этой встречи — из окна помощи (T36). */
  onDiagnostics?: () => void;
}) {
  const { t } = useTranslation();
  const snapshot = useStore(meeting.snapshot);
  const media = useStore(meeting.media.state);
  const ended = useStore(meeting.ended);
  const self = snapshot.participants.find((p) => p.id === meeting.admission.participantId);
  const status = headerStatus(t, ended, self, media);
  const startedAt = ended ? null : readStartedAt(snapshot);
  const duration = useDuration(meeting, startedAt, !ended);

  /*
    Встреча беседы Telegram (шаг 3, решение 14): ни кода, ни приглашения, ни звезды. Код и ссылка у неё не
    пускают (ядро отвечает `TELEGRAM_ONLY` или как на неверный код), избранного у неё нет, а профиля устройства,
    по которому живёт избранное, в Mini App нет вовсе. Гостевые пропуска — шаг 4.

    Встреча Cord, привязанная к беседе (шаг 4б), открыта мимо Mini App (`titleLocked` без `telegram`): код и ссылка её
    тоже больше не открывают — ни кода, ни приглашения. Звезда остаётся только у создателя: его избранное по-прежнему
    возвращает его во встречу (и после «Это я» — туда же), а остальным оно ничего не даст.

    Шаг 6 (решение 23, Ruling 8 сверки): звезда вошедшего через Telegram сохраняет встречу в аккаунт; у привязанной
    встречи — всё равно полки устройства (в аккаунт её не положить). Вход из аккаунта во встречу беседы — встреча
    беседы (`telegram`): звезды нет.
  */
  const bound = !meeting.telegram && snapshot.titleLocked === true;
  const shared = !meeting.telegram && !bound;
  const starred = !meeting.telegram && (!bound || self?.owner === true);
  /*
    Название встречи беседы задаёт Telegram (шаг 4а): карандаш у него обещал бы переименование, которого нет. Кнопка
    та же и ведёт туда же — в настройки встречи (вход, интеграции), — но со значком настроек.
  */
  const titleLocked = snapshot.titleLocked === true || meeting.telegram;
  /*
    Лист «Встреча беседы» (шаг 4б): у встречи, открытой местом беседы, — админу беседы и создателю встречи
    (`telegram.link`): кто и когда привязал, темы, «Вернуть кнопку», «Сменить встречу», «Отвязать». Рядовому участнику
    беседы делать там нечего. Гостю по пропуску (шаг 4б, волна 2) — тоже нет, даже если контекст несёт место.
  */
  const place = meeting.context?.guest ? undefined : meeting.context?.place;
  const sheet =
    !!place &&
    !ended &&
    (place.role === 'admin' || allowed(snapshot, meeting.admission.participantId, 'telegram.link'));

  return (
    <header className="meeting-header">
      <div className="meeting-header__identity">
        <Logo className="meeting-header__brand" />
        <span className="meeting-header__rule" aria-hidden="true" />
        <div className="meeting-header__text">
          {/* Туда же, где название написано, и идут, чтобы его исправить. Остальным нажимать не на
              что, и заголовок остаётся заголовком. */}
          {/* Заголовок остаётся заголовком и у ведущего: внутри кнопки он перестал бы им быть для
              диктора. Нажимается вся строка с карандашом — кнопка лежит поверх неё (`::after`). */}
          <div className="meeting-header__name" data-editable={(canEdit && !ended) || undefined}>
            <h1 className="meeting-header__title">{snapshot.title}</h1>
            {canEdit && !ended && (
              <button
                type="button"
                className="meeting-header__rename"
                aria-label={t(($) => $.meeting.header.settings)}
                title={t(($) => $.meeting.header.settings)}
                onClick={onSettings}
              >
                {titleLocked ? (
                  <Settings2 size={16} aria-hidden="true" />
                ) : (
                  <Pencil size={16} aria-hidden="true" />
                )}
              </button>
            )}
          </div>
          <div className="meeting-header__meta">
            {!ended && <EncryptionMark meeting={meeting} onPeople={onPeople} />}
            {shared && (
              <button
                type="button"
                className="meeting-header__code"
                aria-label={t(($) => $.meeting.header.code)}
                onClick={onInvite}
              >
                {snapshot.code ? formatCode(snapshot.code) : t(($) => $.meeting.header.invite)}
              </button>
            )}
            {duration !== null && (
              <span
                className="meeting-header__clock"
                role="timer"
                aria-label={t(($) => $.meeting.header.clockLabel, { duration: spokenDuration(t, duration) })}
                title={t(($) => $.meeting.header.clock)}
              >
                {formatDuration(duration)}
              </span>
            )}
            {status && (
              <span className="meeting-header__status" role="status" data-tone={status.tone}>
                <span className="meeting-header__dot" aria-hidden="true" />
                {status.label}
              </span>
            )}
            {/* «Показывать PING» — числа связи и картинки в той же строке, а не плашкой поверх (R20). */}
            {/* Узла встречи здесь нет (R230, владелец: «это нужно только в диагностике»). */}
            <Ping meeting={meeting} />
          </div>
          {!ended && <MeetingEnds snapshot={snapshot} />}
          {!ended && <CinemaTraffic snapshot={snapshot} />}
        </div>
      </div>
      <div className="meeting-header__actions">
        {/* Свой показ идёт — как у Meet («Вы показываете · Остановить показ», R183): видно всегда, и это
            путь остановки на телефоне, где кнопки показа в пульте нет (R77). */}
        {media.screen && !ended && (
          <div className="meeting-header__presenting">
            <span className="meeting-header__presenting-label" role="status">
              <MonitorUp size={16} aria-hidden="true" />
              <span>{t(($) => $.stage.sharing)}</span>
            </span>
            <button
              type="button"
              className="meeting-header__stop"
              aria-label={t(($) => $.dock.unshare)}
              title={t(($) => $.dock.unshare)}
              onClick={() => void meeting.media.stopScreen()}
            >
              <MonitorX size={16} aria-hidden="true" />
              <span>{t(($) => $.dock.unshare)}</span>
            </button>
          </div>
        )}
        {starred && (
          <FavoriteStar
            meeting={meeting}
            bound={bound}
            owner={self?.owner === true}
            waiting={!self || self.status === 'WAITING'}
          />
        )}
        {sheet && (
          <IconButton label={t(($) => $.telegram.sheet.title)} onClick={() => place.open()}>
            <MessagesSquare size={20} />
          </IconButton>
        )}
        {shared && (
          <IconButton label={t(($) => $.meeting.header.inviteAll)} onClick={onInvite}>
            <Link size={20} />
          </IconButton>
        )}
        {!shared && !ended && !meeting.context?.guest && (
          <IconButton label={t(($) => $.invite.friends.title)} onClick={onInvite}>
            <UserPlus size={20} />
          </IconButton>
        )}
        {/* Поддержка — гарнитурой рядом с избранным и ссылкой (R37, T36): ответы и обращение окном,
            разговор не прерывается. */}
        <HelpButton onDiagnostics={onDiagnostics} />
      </div>
    </header>
  );
}

/**
 * Звезда избранного. Отдельно от шапки: избранное спрашивается (и профиль устройства заводится) только там, где
 * звезда есть, — у встречи беседы Telegram её нет. Вошедшему через Telegram — звезда обеих полок (`useSaved`).
 *
 * Снять звезду со встречи на полке аккаунта, в которую эта вкладка вошла из аккаунта, — значит выйти из неё (I1
 * итоговой проверки волны А): сначала вопрос с последствием. Звезда вошедшего создателя пишет и избранное устройства
 * (`owner`, I2), если встреча открыта с устройства: по нему создатель вернётся ведущим и после «Удалить мои данные».
 * Встреча, открытая из аккаунта, в избранное устройства не идёт никогда; пока звезда не может сохранить её в аккаунт,
 * звезды нет (`hidden`, I1 итоговой проверки волны Б).
 */
function FavoriteStar({
  meeting,
  bound,
  owner,
  waiting,
}: {
  meeting: Meeting;
  bound: boolean;
  owner: boolean;
  waiting: boolean;
}) {
  const { t } = useTranslation();
  const roomId = meeting.admission.roomId;
  const star = useSaved(roomId, bound);
  const isFavorite = star.saved;
  // Предел избранного (П3): звезда «добавить» на десятой комнате неактивна и говорит почему —
  // теми же словами, что и отказ ядра, если до него всё же дойдёт. Вошедшего он не запирает (шаг 6).
  const { full, limit } = star;
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const toggleFavorite = async () => {
    setSaving(true);
    try {
      await star.toggle(meeting.admission, owner);
    } catch (error) {
      meeting.media.report(error);
    } finally {
      setSaving(false);
      setAsking(false);
    }
  };
  if (star.hidden) return null;
  // На пределе кнопка не `disabled`, а `aria-disabled`: выключенная теряет фокус и подсказку, а здесь подсказка
  // и есть ответ на вопрос «почему не добавляется».
  return (
    <>
      <IconButton
        label={
          full
            ? t(($) => $.meeting.header.full, { count: limit })
            : isFavorite
              ? t(($) => $.meeting.header.unsave)
              : t(($) => $.meeting.header.save)
        }
        pressed={isFavorite}
        className="meeting-header__favorite"
        aria-disabled={full || undefined}
        disabled={saving || waiting}
        onClick={() => {
          if (full) return;
          if (isFavorite && star.onAccount && removingEjects(roomId)) setAsking(true);
          else void toggleFavorite();
        }}
      >
        <Star size={20} fill={isFavorite ? 'currentColor' : 'none'} />
      </IconButton>
      <RemoveFromAccountDialog
        open={asking}
        onOpenChange={setAsking}
        busy={saving}
        onConfirm={() => void toggleFavorite()}
      />
    </>
  );
}
