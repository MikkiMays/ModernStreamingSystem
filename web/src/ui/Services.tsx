import { useMemo, useState } from 'react';
import { ArrowLeft, Presentation } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import type { Meeting } from '../core/meeting';
import { encrypted } from '../core/meeting-encryption';
import { allowed } from '../core/permissions';
import { TelegramLinkApi } from '../core/telegram-link';
import { useStore } from './primitives';
import { Button } from './kit';
import { CinemaGroup } from './cinema/CinemaGroup';
import { GamesGroup } from './GamesGroup';
import { IntegrationIntro } from './IntegrationIntro';
import { IntegrationShelf } from './IntegrationShelf';
import { musicHint, shelfName, telegramFact, telegramOpens, type ShelfId } from './integration-shelf';
import { MusicWidget } from './music/MusicWidget';
import { useMusic } from './music/useMusic';
import { gameActivity, musicActivity } from './services-status';
import { backToStage } from './stage-context';
import { failureText } from '../core/failure';
import { ConnectTelegram } from './telegram/ConnectTelegram';

/**
 * Панель интеграций встречи: витрина (`IntegrationShelf`) и внутри — группа.
 *
 * Музыка внутри — сразу плеер (R44): площадки и поиск — вкладками в нём самом (`MusicWidget`), а не
 * отдельным экраном выбора при каждом входе. Тот же плеер открывается и с мини-плеера над звонком
 * (R31). Состояние музыки, команды и права — общим хуком встречи (`useMusic`).
 *
 * Telegram — панель «Подключить Telegram» (шаг 4б): только создателю и только когда служба готова (`telegramOpens`);
 * каталог службы спрашивается лишь у создателя — остальным карточка «Скоро» и без него.
 */
type Group = 'cinema' | 'music' | 'games';
const OPENS: readonly ShelfId[] = ['cinema', 'music', 'games'];
/** Что делит сцену с доской (R159). */
type Rival = Group | 'board';

export function Services({ meeting }: { meeting: Meeting }) {
  /**
   * Какая группа открыта. `null` — витрина. Переход между ними не мгновенный: у панели есть
   * короткая анимация появления, иначе подмена содержимого читается как сбой, а не как шаг.
   */
  const { t } = useTranslation();
  const [group, setGroup] = useState<Group | 'board' | 'telegram' | null>(null);
  const snapshot = useStore(meeting.snapshot);
  const music = useMusic(meeting);
  const { can } = music;
  /**
   * Что во встрече занято прямо сейчас — и что чему мешает.
   *
   * Спорят не все со всеми, а за одно и то же. Кинозал и покер делят **сцену**: там и там
   * смотреть нужно в середину экрана, и вместе они не помещаются. Кинозал и музыка делят
   * **уши**: два звука разом — это не две интеграции, а ни одной. А музыка со столом не спорит
   * вовсе, и играть под неё в карты — ровно то, чего от домашней игры и ждут.
   *
   * Запреты стоят в ядре; здесь они лишь видны заранее, до нажатия.
   */
  const musicStatus = musicActivity(t, music.state, music.down);
  const gamesStatus = gameActivity(t, snapshot.poker, snapshot.durak, snapshot.chess, snapshot.gartic);
  const running: Record<Rival, boolean> = {
    cinema: !!snapshot.watch,
    music: musicStatus.active,
    games: gamesStatus.active,
    board: !!snapshot.board,
  };
  // Доска — на той же сцене, что кинозал и игры: открыть её поверх них нельзя, и наоборот.
  const RIVALS: Record<Rival, Rival[]> = {
    cinema: ['music', 'games', 'board'],
    music: ['cinema'],
    games: ['cinema', 'board'],
    board: ['cinema', 'games'],
  };
  const blockedBy = (group: Rival): Rival | null =>
    running[group] ? null : (RIVALS[group].find((rival) => running[rival]) ?? null);
  const creator = allowed(snapshot, meeting.admission.participantId, 'telegram.link');
  const link = useMemo(
    () => new TelegramLinkApi(meeting.admission.roomId, meeting.admission.credential),
    [meeting],
  );
  // Служба кэширует ответ каталога минуту — и здесь он свежий минуту: панель открывают и закрывают по многу раз.
  const catalog = useQuery({
    queryKey: ['telegram-catalog'],
    queryFn: () => link.catalog(),
    enabled: creator,
    staleTime: 60_000,
    retry: false,
  });
  const bound = snapshot.titleLocked === true;
  const telegram = telegramOpens(creator, catalog.data, bound);
  const [boardError, setBoardError] = useState('');
  const [bringing, setBringing] = useState(false);
  /**
   * Карточка доски: идёт — вернуться к ней на сцену; нет — сначала шаг «Добавить во встречу» (R164),
   * как у музыки: доска разворачивается на сцене у всех сразу, и одно нажатие по карточке не должно
   * этого делать само.
   */
  const openBoard = () => {
    if (snapshot.board) {
      backToStage(meeting);
      return;
    }
    setBoardError('');
    setGroup('board');
  };
  const bringBoard = async () => {
    setBoardError('');
    setBringing(true);
    try {
      await meeting.command('board.open');
      // Доска уже на сцене: панель возвращается к витрине, где карточка говорит «Доска открыта».
      setGroup(null);
    } catch (error) {
      setBoardError(failureText(error, 'board'));
    } finally {
      setBringing(false);
    }
  };

  // Доску тем временем открыл кто-то другой — спрашивать уже не о чем: назад к витрине. Состояние
  // правится прямо при отрисовке (а не эффектом), чтобы шаг не мелькнул ещё раз.
  if (group === 'board' && snapshot.board) setGroup(null);
  // Панель Telegram — только пока её можно открыть: право создателя ушло (встреча закончилась) — назад к витрине.
  if (group === 'telegram' && !telegram) setGroup(null);

  // Встреча закончилась: добавлять некуда, и карточки «разрешил только себе» были бы неправдой.
  if (snapshot.closedAt) return <p className="services-ended">{t(($) => $.meeting.end.closed)}</p>;

  if (!group || (group === 'board' && snapshot.board)) {
    const blocked = Object.fromEntries(
      ([...OPENS, 'board'] as Rival[])
        .map((id) => [id, blockedBy(id)] as const)
        .filter(([, rival]) => rival)
        .map(([id, rival]) => [id, shelfName(t, rival as ShelfId)]),
    );
    return (
      <div className="services-panel" key="groups">
        <IntegrationShelf
          hints={{
            music: musicHint(t, music.sources),
            // Принести доску организатор разрешил только себе — карточка говорит это сразу.
            ...(!snapshot.board && !can('board.open')
              ? { board: t(($) => $.services.music.enableLocked) }
              : {}),
            ...(telegram
              ? {
                  telegram: bound
                    ? t(($) => $.integrations.shelf.telegram.bound)
                    : t(($) => $.integrations.shelf.telegram.connect),
                }
              : {}),
          }}
          opens={{ telegram }}
          facts={telegram ? {} : { telegram: telegramFact(t, creator, catalog.data, bound) }}
          live={{
            cinema: running.cinema ? t(($) => $.services.cinemaLive) : undefined,
            music: musicStatus.active ? musicStatus.label : undefined,
            games: gamesStatus.active ? gamesStatus.label : undefined,
            board: running.board ? t(($) => $.services.boardLive) : undefined,
          }}
          blockedBy={blocked}
          // Доску ядро в зашифрованной встрече отвергает (`E2EE_CONTENT`): её штрихи увидел бы сервер.
          off={encrypted(meeting.admission) ? { board: t(($) => $.encryption.off.board) } : undefined}
          onOpen={(id) => {
            if (id === 'board') {
              openBoard();
              return;
            }
            if (id === 'telegram') {
              setGroup('telegram');
              return;
            }
            if (!(OPENS as readonly string[]).includes(id)) return;
            setGroup(id as Group);
          }}
        />
        {music.error && (
          <p className="services-error" role="alert">
            {music.error}
          </p>
        )}
      </div>
    );
  }

  if (group === 'board')
    return (
      <div className="services-panel" key="board">
        <Button
          variant="quiet"
          size="sm"
          className="music-panel__back"
          icon={<ArrowLeft />}
          onClick={() => setGroup(null)}
        >
          {t(($) => $.services.music.back)}
        </Button>
        <IntegrationIntro
          icon={<Presentation size={24} />}
          title={shelfName(t, 'board')}
          action={
            can('board.open') ? (
              <Button
                variant="primary"
                full
                loading={bringing}
                icon={<Presentation />}
                onClick={() => void bringBoard()}
              >
                {t(($) => $.services.board.add)}
              </Button>
            ) : undefined
          }
          locked={t(($) => $.services.music.enableLocked)}
          error={boardError}
        >
          <p>{t(($) => $.services.board.intro)}</p>
        </IntegrationIntro>
      </div>
    );

  if (group === 'telegram')
    return (
      <div className="services-panel" key="telegram">
        <Button
          variant="quiet"
          size="sm"
          className="music-panel__back"
          icon={<ArrowLeft />}
          onClick={() => setGroup(null)}
        >
          {t(($) => $.services.music.back)}
        </Button>
        <ConnectTelegram
          api={link}
          bound={bound}
          telegramSession={meeting.telegram}
          room={meeting.admission}
          now={() => meeting.serverNow()}
          onGone={() => setGroup(null)}
        />
      </div>
    );

  if (group === 'cinema')
    return (
      <div className="services-panel" key="cinema">
        <CinemaGroup meeting={meeting} onBack={() => setGroup(null)} />
      </div>
    );

  if (group === 'games')
    return (
      <div className="services-panel" key="games">
        <GamesGroup meeting={meeting} onBack={() => setGroup(null)} />
      </div>
    );

  return (
    <div className="services-panel music-panel" key="music">
      <Button
        variant="quiet"
        size="sm"
        className="music-panel__back"
        icon={<ArrowLeft />}
        onClick={() => setGroup(null)}
      >
        {t(($) => $.services.music.back)}
      </Button>
      <MusicWidget meeting={meeting} music={music} />
    </div>
  );
}
