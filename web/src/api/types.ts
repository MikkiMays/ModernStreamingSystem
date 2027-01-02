import type { components } from './generated';
import type { ProviderId } from '../core/cinema/providers';

/** `said` ставит страница: слово сервера об имени там, где `name` — уже не оно (`core/peer-names.ts`). */
export type Participant = components['schemas']['Participant'] & { said?: string };
export type Status = Participant['status'];
export type Message = components['schemas']['Message'];
export type MessagePage = components['schemas']['MessagePage'];
export type Snapshot = Omit<
  components['schemas']['Snapshot'],
  'watch' | 'poker' | 'durak' | 'chess' | 'gartic' | 'you' | 'board' | 'participants'
> & {
  participants: Participant[];
  watch: Watch | null;
  poker: PokerTable | null;
  durak: DurakTable | null;
  chess?: ChessTable | null;
  gartic?: GarticTable | null;
  /** Доска на сцене (R159); старое ядро поля не присылает. Сама сцена — сокетом доски. */
  board?: BoardView | null;
  /**
   * Права этого участника — готовым списком ядра (`core/permissions.ts`). Старое ядро поля не
   * присылает; у постороннего оно `null`.
   */
  you?: RoomYou | null;
};
/** Открытая доска (R159): кто открыл, когда и кому рисовать — всем или только ведущему. */
export type BoardView = Omit<components['schemas']['BoardView'], 'drawers'> & { drawers: 'all' | 'host' };
/** Что участник может во встрече: имена действий матрицы ядра (`room/Permissions.java`). */
export type RoomYou = {
  can: string[];
  /** «Вы ещё здесь?» (A2): до какого момента ответить, мс по часам сервера; нет — не спрашивали. */
  presenceBy?: number | null;
};
/** Снимок сужен (см. `Watch`), поэтому всё, что его содержит, сужается вместе с ним. */
export type Admission = Omit<components['schemas']['Admission'], 'snapshot'> & { snapshot: Snapshot };
export type Ack = components['schemas']['Ack'];
export type Command = components['schemas']['Command'];
export type Attachment = components['schemas']['Attachment'];
export type Capabilities = components['schemas']['Capabilities'];
export type Replay = Omit<components['schemas']['Replay'], 'snapshot'> & { snapshot: Snapshot | null };
/**
 * Что комната смотрит вместе. Провайдер и вид приходят строками — здесь они сужаются до того,
 * что ядро действительно принимает: иначе каждое место, где по ним ветвятся, проверяло бы
 * заново, а забытая ветка молча ничего не показывала бы.
 */
export type Watch = Omit<components['schemas']['Watch'], 'provider' | 'kind' | 'title'> & {
  provider: ProviderId;
  kind: 'video' | 'channel';
  title: string | null;
};
/**
 * Покерный стол так, как его видит этот браузер.
 *
 * Строковые поля ядра сужаются здесь до того, что оно действительно присылает: иначе каждая
 * ветка по фазе игры проверялась бы заново, а забытая молча ничего не рисовала бы. Чужих карт в
 * этих типах нет не потому, что их «не показывают», — их нет в ответе сервера ([[TableView]]).
 */
export type PokerPhase = 'lobby' | 'preflop' | 'flop' | 'turn' | 'river' | 'showdown' | 'over';
export type PokerMode = 'friendly' | 'tournament' | 'turbo';
export type PokerAction = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';
export type PokerTable = Omit<
  components['schemas']['TableView'],
  'phase' | 'mode' | 'you' | 'summary' | 'visualEvents'
> & {
  visualEvents?: GameVisualEvent[];
  phase: PokerPhase;
  mode: PokerMode;
  you: PokerYou | null;
  /** Итоги игры — только когда она кончилась; всё остальное время `null`. */
  summary: PokerGame | null;
};
export type PokerSeat = components['schemas']['SeatView'];
export type PokerYou = Omit<components['schemas']['YouView'], 'actions'> & { actions: PokerAction[] };
export type PokerResult = components['schemas']['ResultView'];
export type PokerAward = components['schemas']['AwardView'];
export type PokerNote = components['schemas']['NoteView'];
export type PokerPot = components['schemas']['PotView'];
/**
 * Игра, которая кончилась.
 *
 * Итог, а не лог: кто играл, сколько докупался, сколько поставил, кто сорвал самый крупный банк.
 * Приезжает отдельной ручкой (`/games`), а не в снимке комнаты — десять таких таблиц в каждом
 * снимке означали бы килобайты на каждое чужое повышение.
 */
export type PokerGame = Omit<components['schemas']['GameSummary'], 'ending'> & {
  ending: PokerEnding;
};
/**
 * Чем кончилась игра.
 *
 * Ядро присылает это строкой — снимок комнаты читается и той версией, которая новых концов не
 * знает. Полнота проверяется здесь, где это ничего не стоит: подписи к концам лежат в
 * `Record<PokerEnding, string>`, и забытый конец не компилируется.
 */
export type PokerEnding = 'winner' | 'closed' | 'idle' | 'meeting';
export type PokerPlayer = components['schemas']['PlayerSummary'];
export type PokerHighlight = components['schemas']['Highlight'];

/**
 * Стол дурака так, как его видит этот браузер.
 *
 * Сужение то же самое, что у покера, и по той же причине: ядро присылает фазу, режим и действия
 * строками, а забытая ветка по строке молча ничего не рисует. Чужих карт в этих типах нет не
 * потому, что их «не показывают», — их нет в ответе сервера (`DurakView`).
 */
export type DurakPhase = 'lobby' | 'bout' | 'over';
export type DurakMode = 'podkidnoy' | 'perevodnoy';
/** Чем кончился бой, который ещё лежит на столе. */
export type DurakBoutEnd = 'beaten' | 'taken';
export type DurakAction = 'attack' | 'beat' | 'take' | 'pass' | 'transfer';
export type DurakTable = Omit<
  components['schemas']['DurakView'],
  'phase' | 'mode' | 'you' | 'boutEnd' | 'visualEvents' | 'reactions'
> & {
  visualEvents?: GameVisualEvent[];
  reactions?: GameReaction[];
  phase: DurakPhase;
  mode: DurakMode;
  you: DurakYou | null;
  boutEnd: DurakBoutEnd | null;
};
export type DurakSeat = components['schemas']['DurakSeat'];
export type DurakYou = Omit<components['schemas']['DurakYou'], 'actions'> & {
  actions: DurakAction[];
};
export type DurakPair = components['schemas']['CardPair'];
export type DurakScore = components['schemas']['DurakScore'];
/** Итог одной партии вместе со счётом вечера на её момент. */
export type DurakGame = components['schemas']['DurakSummary'];
export type DurakGamePlayer = components['schemas']['DurakPlayer'];
export type DurakNote = components['schemas']['DurakNote'];
export type DurakResult = components['schemas']['DurakResult'];

export type RoomEvent = Omit<components['schemas']['Event'], 'version' | 'type'> & {
  version: 1;
  type:
    | 'room.changed'
    | 'message.created'
    | 'files.changed'
    | 'screen.started'
    | 'screen.first_viewer'
    | 'maintenance.warning'
    | 'e2ee.card'
    | 'e2ee.profile';
};
/** Карточки шифрования строк встречи — как их прислали участники; ядро их не проверяет. */
export type E2eeCards = components['schemas']['E2eeCards'];

export type GameVisualEvent = Omit<components['schemas']['GameVisualEvent'], 'type'> & {
  type: 'deal' | 'draw' | 'play' | 'transfer' | 'take' | 'discard';
};
export type GameReaction = components['schemas']['DurakReaction'];
export type ChessTable = components['schemas']['ChessView'];
export type GarticTable = components['schemas']['GarticView'];
