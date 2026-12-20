import { ApiError, request } from '../api/client';
import type { Admission } from '../api/types';
import {
  telegramCatalog,
  type TelegramBinder,
  type TelegramBindMethod,
  type TelegramCatalog,
} from '../core/telegram-link';
import type { DeviceInfo } from '../core/telegram-device';
import { t } from '../i18n';

/**
 * Клиент службы Telegram для Mini App (шаг 3; ответы — `services/telegram/internal/api`, README службы).
 *
 * `initData` уходит один раз — в `app/session` (`Authorization: tma …`); дальше всё идёт с сессией службы
 * (`Authorization: Session …`, 12 ч, к человеку и месту; у хаба шага 5 — ещё сессия без места, см. класс). Экран места
 * обновляется тоже по сессии (`app/place`, шаг 3.1, M1): `initData` живёт час, а Mini App бывает открыт полдня. Каждый
 * ответ места несёт продлённую сессию, а открытая страница продлевает её сама ({@link TelegramApi.keepFresh}). Сессия
 * живёт только в памяти этой страницы: ни `localStorage`, ни `sessionStorage` — закрыли Mini App, и её нет. Профиль
 * устройства сюда не идёт: вход во встречу беседы — личностью человека, которую служба держит у себя.
 *
 * Отказы — `ApiError` из `api/client` с кодом службы (`TG_*`) или ядра как есть (`ALREADY_IN_MEETING` — с
 * `roomId` и `title` той встречи в `problem`); текст — на языке человека по реестру (`contracts/errors.json`).
 */
export type TelegramRole = 'admin' | 'member';

export interface TelegramPlace {
  /** Публичный номер места (`p…`) — то, что дверь передала в `startapp`. */
  id: string;
  chatTitle: string;
  /** Имя темы форума; `null` — беседа целиком, General или имя темы службе неизвестно. */
  topicName: string | null;
  /**
   * Место — тема форума, даже если её имени служба не знает: экран скажет «У этой темы…», а не «У беседы…» (L1).
   * Служба шага 3 поля не шлёт — тогда его нет, и это значит «не тема».
   */
  topic: boolean;
  /**
   * Фото беседы (шаг 4а) — путь службы со своего домена (`/api/v1/telegram/media/<ключ>`); `null` — фото нет или
   * служба его ещё не скопировала. Служба старше шага 4а поля не шлёт.
   */
  picture?: string | null;
  /** Эмодзи темы форума — так же путь службы или `null` (у беседы целиком и у темы без эмодзи). */
  emoji?: string | null;
}

/** Ответ `app/session` и `app/place` без самой сессии: её клиент держит у себя. */
export interface TelegramWelcome {
  /** `avatar` — фото человека из Telegram, путь службы или `null` (шаг 4а; хаб — шаг 5). */
  user: { name: string; language: string; avatar?: string | null };
  /** `null` — Mini App открыт не дверью беседы (из лички, меню бота). */
  place: TelegramPlace | null;
  role: TelegramRole | null;
  /** Встреча места; `null` — её пока нет. */
  meeting: { roomId: string; title: string } | null;
  /**
   * Шаг 5: у сессии без места — открыт ли человеку хаб (`false` — прежний экран «Откройте Cord из беседы»). У ответа
   * с местом поля нет; служба старше шага 5 его не шлёт.
   */
  hub?: boolean;
  /**
   * Шаг 4б: Mini App открыт ссылкой с длинным кодом привязки (камера телефона навелась на QR в Cord) — название
   * встречи живого кода; `null` — код не подошёл (устарел, отменён, использован). Поля нет — запуск не по коду (или
   * хаб человеку закрыт: тогда ответ прежний).
   */
  link?: { title: string } | null;
}

/** Дверь места в беседе (лист «Встреча беседы»): закреплена, стоит без закрепа, её удалили или её нет. */
export type TelegramDoor = 'pinned' | 'posted' | 'lost' | 'none';

/** Лист «Встреча беседы» админу (`GET app/places/current/meeting`, шаг 4б). */
export interface TelegramPlaceMeeting {
  roomId: string;
  title: string;
  method: TelegramBindMethod;
  /** RFC 3339: когда встречу привязали (у созданной местом — когда создали). */
  boundAt: string;
  /** `null` — привязавший удалил свои данные. */
  boundBy: TelegramBinder | null;
  door: TelegramDoor;
  /** Cord может закреплять сообщения: иначе кнопка входа стоит незакреплённой. */
  canPin: boolean;
  /** Cord может заводить темы (форум, право `can_manage_topics`). */
  canTopics: boolean;
  /** В беседе темы. */
  forum: boolean;
}

/** Тема форума в «Темах» (`GET app/topics`): её место, имя, значок и есть ли у неё встреча. */
export interface TelegramTopic {
  place: string;
  name: string;
  /** Эмодзи темы — путь службы или `null`. */
  emoji: string | null;
  /** `#RRGGBB` значка темы или `null`. */
  color: string | null;
  /** Тема закрыта в Telegram: дверь в ней не поставить. */
  closed: boolean;
  meeting: boolean;
}

/** «Темы»: место беседы целиком (General) и темы форума (до 100, по имени); не форум — `topics: []`. */
export interface TelegramTopics {
  general: { place: string; meeting: boolean };
  topics: TelegramTopic[];
}

/**
 * Ответ службы о темах как есть (`internal/api/topics.go`): встреча места — `{roomId, title}` или `null`, цвет значка —
 * число RGB (или уже `#RRGGBB`). Веб сводит его к {@link TelegramTopics}.
 */
interface TopicsAnswer {
  general: { place: string; meeting: unknown };
  topics: (Omit<TelegramTopic, 'meeting' | 'color'> & { meeting: unknown; color: number | string | null })[];
}

/** Цвет значка темы: число RGB службы или `#RRGGBB` — в `#RRGGBB`; нет цвета (0, пусто, иное) — `null`. */
function topicColor(color: number | string | null | undefined): string | null {
  if (typeof color === 'number')
    return color > 0 ? `#${(color & 0xffffff).toString(16).padStart(6, '0').toUpperCase()}` : null;
  return typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : null;
}

/**
 * Только что выданный гостевой пропуск (`POST app/passes`, шаг 4б, волна 2): номер (по нему его отзывают), ссылка гостю
 * `…/g#<пропуск>` и срок первого входа (RFC 3339). Ссылку служба больше не покажет: у неё — только хэш пропуска.
 */
export interface TelegramPassIssued {
  id: string;
  url: string;
  expiresAt: string;
}

/**
 * Пропуск в списке (`GET app/passes`): ждёт гостя (`waiting`) или забран (`used`); `entered` — гость по нему входил,
 * `guest` — имя, под которым ядро его впустило (`null` — гость ещё не входил: имя служба пишет только после входа);
 * `inviter` — кто выдал (`null` — он удалил данные), `mine` — выдал смотрящий, `expiresAt` — срок первого входа.
 */
export interface TelegramPass {
  id: string;
  state: 'waiting' | 'used';
  entered: boolean;
  guest: string | null;
  inviter: string | null;
  mine: boolean;
  expiresAt: string;
}

/** Пропуски встречи места — участнику свои, админу беседы все — и сколько ещё можно выдать за сутки. */
export interface TelegramPasses {
  passes: TelegramPass[];
  /** Остаток суток: свой (из 10) и всей встречи (из 50). */
  left: { mine: number; meeting: number };
}

/** Подготовленная ботом кнопка выбора беседы (`savePreparedKeyboardButton`) и номер запроса. */
export interface TelegramChatChoice {
  button: string;
  request: number;
}

/** Выбрал ли человек беседу: ждём или место беседы (`thread 0`) и форум ли она. */
export type TelegramChosen = { state: 'waiting' } | { state: 'ready'; place: string; forum: boolean };

/** Место в хабе (`GET app/hub`, шаг 5): поля места сессии и ещё цвет темы, есть ли встреча и когда открывал. */
export type HubPlace = TelegramPlace & {
  /** `#RRGGBB` значка темы Telegram; `null` — место беседы или цвета нет. */
  color: string | null;
  /** У места есть действующая встреча (идёт ли в ней кто-то — `live`). */
  meeting: boolean;
  /** Когда человек открывал это место (RFC 3339, UTC); `null` — не открывал, место пришло из `live` или `friends`. */
  openedAt: string | null;
};

/** Лицо сидящего во встрече: имя и путь картинки службы или `null`. */
export interface HubFace {
  name: string;
  avatar: string | null;
}

/** Идущая встреча места: сколько людей сидит (без «Невидимок») и до пяти лиц, кроме самого смотрящего. */
export interface HubLive {
  place: string;
  people: number;
  faces: HubFace[];
}

/** Друг — тот, с кем человек был во встрече; `place` — место идущей встречи, где он сейчас, или `null`. */
export interface HubFriend {
  /** Непрозрачный номер друга, стабильный для этого смотрящего (16 знаков). */
  id: string;
  name: string;
  avatar: string | null;
  place: string | null;
}

/** Ответ `GET app/hub`: идущие встречи, места и друзья. */
export interface TelegramHub {
  live: HubLive[];
  places: HubPlace[];
  friends: HubFriend[];
}

/** Профиль человека в хабе (`app/me`): имя из Telegram, своя картинка или его фото, номер Cord, «Невидимка». */
export interface TelegramMe {
  name: string;
  username: string | null;
  avatar: string | null;
  /** Картинка — своя, выбранная в Cord (её можно вернуть на фото из Telegram). */
  avatarOwn: boolean;
  /** `#CORD-` и номер. */
  cordNo: string;
  invisible: boolean;
}

/** Правка профиля: поля нет — не трогать; `avatar: null` — вернуть фото из Telegram. */
export interface TelegramMePatch {
  invisible?: boolean;
  avatar?: string | null;
}

/** Служба проверяет членство у Telegram (`getChatMember`): ответ дольше обычных 8 с ядра. */
const SESSION_WAIT_MS = 15_000;
/**
 * Вход и создание: служба доводит работу с ядром до конца не дольше 30 с, а создание ещё правит дверь в
 * беседе. Ждём чуть дольше её срока — иначе человек увидел бы «не ответил» у встречи, которая уже есть.
 */
const ENTRY_WAIT_MS = 35_000;
/**
 * «Удалить мои данные»: служба просит ядро забыть человека до трёх раз (по 8 с) и стирает учёт — до 40 с, а её сервер
 * отвечает не дольше 45 с. Ждём дольше его срока: при медленном ядре человек иначе увидел бы «не получилось», а данные
 * удалены, и повтор вёл бы на «Сеанс закончился» вместо экрана «Данные удалены».
 */
const ERASE_WAIT_MS = 50_000;
/**
 * Сессия службы живёт 12 ч от последнего продления (`app/place`, не дальше 7 суток от входа по `initData`). Старше
 * 6 ч — открытая страница продлевает её тихо: экран «Встречи пока нет» или встреча на 13 часов не упрутся в конец
 * сессии, когда человек нажмёт «Проверить снова» или «Вернуться во встречу».
 */
const RENEW_AFTER_MS = 6 * 3600_000;
/** Как часто открытая страница смотрит на возраст сессии; ещё — при возврате страницы на экран. */
const RENEW_CHECK_MS = 30 * 60_000;

type Answer = TelegramWelcome & { session: string };

/** Сессия службы и когда она выдана (`Date.now()`) — от этого момента считается тихое продление. */
interface Held {
  token: string;
  issued: number;
}

/**
 * Сессии для `app/place` нет: кончилась (`TG_SESSION` — 12 ч без продления, служба сменила ключ, личности человека
 * у неё нет) или служба старше веба и `app/place` не знает (404 без кода службы). Тогда — `app/session` по
 * `initData`.
 */
function lapsed(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === 'TG_SESSION' || (error.status === 404 && !error.code.startsWith('TG_')))
  );
}

const sessionOver = (error: unknown) => error instanceof ApiError && error.code === 'TG_SESSION';

/** «Сеанс закончился» — когда новой сессии не выйти: `initData` старше часа, Cord открыт слишком долго. */
function sessionEnded(): ApiError {
  return new ApiError(
    401,
    'TG_SESSION',
    t(($) => $.errors.TG_SESSION),
    { code: 'TG_SESSION' },
  );
}

/**
 * Две сессии (шаг 5, Ruling 3). Хаб (Mini App из лички, без места) держит сессию **без места** — по ней хаб, профиль
 * и выбор места (`app/place {place}`). Место, открытое из хаба, отвечает своей сессией **на место** — по ней вход,
 * создание встречи и обновление экрана места. Дверь беседы держит одну — сессию места. Обе продлеваются тихо
 * (`keepFresh`); вернулись в хаб — сессия места забыта ({@link TelegramApi.leavePlace}).
 */
export class TelegramApi {
  /** Сессия без места (`app/session` без `start_param`). Только здесь, в памяти страницы. */
  private hubHeld: Held | null = null;
  /** Сессия места: дверь беседы или место, открытое из хаба. */
  private placeHeld: Held | null = null;
  /**
   * Место, открытое из хаба: его сессия кончилась — новая сессия по `initData` будет без места, и в место нужно
   * войти снова (`app/place {place}`), иначе повтор входа получит `TG_PLACE_UNKNOWN`.
   */
  private target: string | null = null;
  /** Сессии, которые сейчас продлеваются тихо. */
  private renewing = new Set<string>();
  /** Сессии, которые служба продлить отказалась ({@link lapsed}): их тихо больше не продлеваем — до новой. */
  private refused = new Set<string>();

  constructor(private readonly initData: string) {}

  /**
   * Вход приложения Cord по коду (шаг 6.1, дверь Mini App — `DeviceDoor.tsx`): что за приложение просит войти и решение
   * человека — по `initData`, без сессии службы: Mini App открыт ссылкой кода, места у него нет.
   */
  deviceLook(code: string): Promise<DeviceInfo> {
    return this.byInitData<DeviceInfo>('/telegram/app/device/look', { code });
  }

  /** «Подтвердить» по ссылке — с кодом `pick`, выбранным со своего экрана (ревью безопасности шага 6.1). */
  deviceConfirm(code: string, approve: boolean, pick?: string): Promise<void> {
    return this.byInitData<void>('/telegram/app/device/confirm', {
      code,
      approve,
      ...(pick ? { pick } : {}),
    });
  }

  private byInitData<T>(path: string, body: object): Promise<T> {
    return request<T>(path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { Authorization: `tma ${this.initData}` },
      signal: AbortSignal.timeout(SESSION_WAIT_MS),
    });
  }

  /**
   * Дверь: кто человек, какое место, есть ли встреча — и свежая сессия службы. Первый раз — `app/session` по
   * `initData`; дальше («Проверить снова», «Обновить», «Войти во встречу» после отказа) — `app/place` по сессии
   * места (в хабе без места — по сессии хаба), `initData` не уходит. Сессии нет — снова по `initData` ({@link lapsed});
   * место было открыто из хаба — и снова в него.
   */
  async open(): Promise<TelegramWelcome> {
    // Место из хаба не открылось (отказ `app/place {place}`): «Обновить» спрашивает то же место, а не хаб.
    if (!this.placeHeld && this.target) return this.openAt(this.target);
    const held = this.placeHeld ?? this.hubHeld;
    if (!held) return this.accept(await this.ask('/telegram/app/session', `tma ${this.initData}`));
    try {
      return this.accept(await this.ask('/telegram/app/place', `Session ${held.token}`));
    } catch (error) {
      if (!lapsed(error)) throw error;
      return this.reopen();
    }
  }

  /**
   * Открыть другое место: из хаба — по сессии хаба, из места — по его сессии (шаг 4б: тема из листа «Встреча
   * беседы», беседа, выбранная камерой, — дверь беседы сессии хаба не даёт). Ответ — как у двери: место, роль,
   * встреча и сессия на это место; дальше вход, создание и привязка идут по ней. Сессия места кончилась — новая по
   * `initData` и снова сюда ({@link reopen}).
   */
  async openAt(place: string): Promise<TelegramWelcome> {
    this.target = place;
    const held = this.placeHeld;
    if (!held)
      return this.withHub(async (token) =>
        this.accept(await this.ask('/telegram/app/place', `Session ${token}`, { place })),
      );
    try {
      return this.accept(await this.ask('/telegram/app/place', `Session ${held.token}`, { place }));
    } catch (error) {
      if (!lapsed(error)) throw error;
      const welcome = await this.fresh();
      if (welcome.place?.id === place) return welcome;
      // Новая сессия — у двери (место по `initData`) или у хаба: переход — по ней, без второго круга.
      const token = welcome.place ? this.placeHeld!.token : this.hubToken();
      return this.accept(await this.ask('/telegram/app/place', `Session ${token}`, { place }));
    }
  }

  /** Вернулись в хаб: сессия места больше не нужна — и тихо продлевать её незачем (продление пишет посещение). */
  leavePlace(): void {
    this.placeHeld = null;
    this.target = null;
  }

  /** Есть ли Cord в Telegram и как зовут бота (без сессии; служба кэширует ответ на минуту); `null` — службы нет. */
  catalog(): Promise<TelegramCatalog | null> {
    return telegramCatalog();
  }

  /** Хаб: идущие встречи, места и друзья. */
  hub(): Promise<TelegramHub> {
    return this.withHub((token) => this.call<TelegramHub>('GET', '/telegram/app/hub', token));
  }

  /** Профиль человека в хабе. */
  me(): Promise<TelegramMe> {
    return this.withHub((token) => this.call<TelegramMe>('GET', '/telegram/app/me', token));
  }

  /** Правка профиля — тело как есть: `avatar: null` (вернуть фото из Telegram) не теряется. */
  updateMe(patch: TelegramMePatch): Promise<TelegramMe> {
    return this.withHub((token) => this.call<TelegramMe>('PATCH', '/telegram/app/me', token, patch));
  }

  /**
   * «Удалить мои данные» — ждёт ответа дольше прочих ручек ({@link ERASE_WAIT_MS}). Служба отзывает все сессии
   * человека и прежний `initData`: после удачи клиент забывает свои сессии, а с прежним `initData` служба новую уже не
   * выдаст — новым человеком он станет, только открыв Mini App заново.
   */
  async eraseMe(): Promise<void> {
    await this.withHub((token) =>
      this.call<void>('DELETE', '/telegram/app/me', token, undefined, ERASE_WAIT_MS),
    );
    this.hubHeld = null;
    this.leavePlace();
  }

  /**
   * Тихо продлевать сессии, пока страница открыта: раз в 30 минут и при возврате страницы на экран, если сессии больше
   * 6 часов, — `app/place` по ней. Хаб с открытым местом держит две — продлеваются обе, каждая своей. Отказ ничего не
   * меняет: его встретит действие человека (`open`, вход) и скажет экраном. Сбой сети или службы повторится через
   * полчаса; сессию, которой у службы нет, тихо больше не спрашиваем. Возвращает отписку.
   */
  keepFresh(): () => void {
    const renew = (held: Held | null) => {
      if (!held || this.refused.has(held.token) || this.renewing.has(held.token)) return;
      if (Date.now() - held.issued <= RENEW_AFTER_MS) return;
      this.renewing.add(held.token);
      void this.ask('/telegram/app/place', `Session ${held.token}`)
        .then((answer) => {
          // Пока продлевали, место закрыли (вернулись в хаб) или сессию уже сменили — ответ не нужен.
          if (held === this.hubHeld || held === this.placeHeld) this.accept(answer);
        })
        .catch((error: unknown) => {
          if (lapsed(error)) this.refused.add(held.token);
        })
        .finally(() => this.renewing.delete(held.token));
    };
    const check = () => {
      renew(this.hubHeld);
      renew(this.placeHeld);
    };
    const shown = () => {
      if (document.visibilityState === 'visible') check();
    };
    const timer = setInterval(check, RENEW_CHECK_MS);
    document.addEventListener('visibilitychange', shown);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', shown);
    };
  }

  /** Войти во встречу места; `leave` — встреча, из которой ядро выведет («Выйти оттуда и войти сюда»). */
  enter(leave?: string): Promise<Admission> {
    return this.withSession('/telegram/app/enter', leave ? { leave } : {});
  }

  /**
   * Создать встречу места (только админ беседы) и сразу войти в неё; `leave` — как у {@link enter}. Названия нет:
   * встреча беседы называется как беседа или тема, его ставит служба (шаг 4а).
   */
  createMeeting(leave?: string): Promise<Admission> {
    return this.withSession('/telegram/app/places/current/meeting', leave ? { leave } : {});
  }

  /**
   * Привязать к месту существующую встречу Cord по коду (только админ беседы, шаг 4б): короткий код — как введён
   * (служба сравнивает без учёта регистра), длинный — из QR. `via` — как код попал сюда: `qr` — сканер Mini App,
   * `camera` — камера телефона (Mini App открыт ссылкой из QR); нет — введён руками. Ответ — встреча места; войти в
   * неё — {@link enter}.
   */
  redeem(code: string, via?: 'qr' | 'camera'): Promise<{ meeting: { roomId: string; title: string } }> {
    return this.withSession('/telegram/app/places/current/redeem', via ? { code, via } : { code });
  }

  /** Лист «Встреча беседы» (только админ беседы): кто и когда привязал, дверь, права Cord в беседе. */
  placeMeeting(): Promise<TelegramPlaceMeeting> {
    return this.withSession('/telegram/app/places/current/meeting', undefined, 'GET');
  }

  /**
   * Отвязать встречу от места (админ беседы). `replace` — «Сменить встречу»: та же отвязка, в учёте — другой причиной;
   * дальше админ создаёт новую или привязывает другую.
   */
  unbind(replace = false): Promise<void> {
    return this.withSession(
      `/telegram/app/places/current/meeting${replace ? '?replace=1' : ''}`,
      undefined,
      'DELETE',
    );
  }

  /** «Вернуть кнопку в беседу»: служба ставит новую дверь и закрепляет её (админ беседы). */
  restoreDoor(): Promise<void> {
    return this.withSession('/telegram/app/door', {});
  }

  /** «Темы» беседы места (админ): General и темы форума с отметкой, есть ли встреча. */
  async topics(): Promise<TelegramTopics> {
    const answer = await this.withSession<TopicsAnswer>('/telegram/app/topics', undefined, 'GET');
    return {
      general: { place: answer.general.place, meeting: !!answer.general.meeting },
      topics: answer.topics.map((topic) => ({
        ...topic,
        meeting: !!topic.meeting,
        color: topicColor(topic.color),
      })),
    };
  }

  /** Новая тема форума (админ; Cord — с правом заводить темы): ответ — её место. Встречу в ней создаёт веб сам. */
  newTopic(name: string): Promise<{ place: TelegramPlace }> {
    return this.withSession('/telegram/app/topics', { name });
  }

  /** Выбор беседы камерой (сессия хаба): бот готовит кнопку `request_chat`, номер запроса — для {@link chosen}. */
  chooseChat(): Promise<TelegramChatChoice> {
    return this.withHub((token) =>
      this.call<TelegramChatChoice>('POST', '/telegram/app/choose-chat', token, {}),
    );
  }

  /** Выбрал ли человек беседу (сессия хаба): веб спрашивает раз в 2 с, пока бот не увидел её. */
  chosen(request: number): Promise<TelegramChosen> {
    return this.withHub((token) =>
      this.call<TelegramChosen>('POST', '/telegram/app/chosen', token, { request }),
    );
  }

  /**
   * Выдать гостевой пропуск во встречу места (участник беседы, шаг 4б, волна 2): 10 на участника и 50 на встречу за
   * сутки — за пределом `TG_RATE_LIMIT`.
   */
  issuePass(): Promise<TelegramPassIssued> {
    return this.withSession('/telegram/app/passes', {});
  }

  /** Пропуски встречи места: участнику — свои, админу беседы — все; и остаток суток. */
  passes(): Promise<TelegramPasses> {
    return this.withSession('/telegram/app/passes', undefined, 'GET');
  }

  /**
   * Отозвать пропуск (выдавший или админ беседы): забранный — гость выходит из встречи и по нему не вернётся. Уже
   * законченный — тоже удача.
   */
  revokePass(id: string): Promise<void> {
    return this.withSession(`/telegram/app/passes/${encodeURIComponent(id)}`, undefined, 'DELETE');
  }

  /**
   * Запрос с сессией места. Сессия кончилась (`TG_SESSION`: 12 ч без продления, служба сменила ключ) — новая по
   * тому же `initData` (место из хаба — и снова в него) и один повтор ({@link reopen}).
   */
  private async withSession<T>(path: string, body: object | undefined, method = 'POST'): Promise<T> {
    if (!this.placeHeld) await this.open();
    try {
      return await this.send<T>(path, body, method);
    } catch (error) {
      // Сессии места нет и после `open()` — новая сессия по `initData` места не даст: отказ как есть, без повтора.
      if (!sessionOver(error) || !this.placeHeld) throw error;
      await this.reopen();
      return this.send<T>(path, body, method);
    }
  }

  /** Запрос с сессией хаба; сессия кончилась — новая по `initData` и один повтор. */
  private async withHub<T>(job: (token: string) => Promise<T>): Promise<T> {
    if (!this.hubHeld) await this.fresh();
    try {
      return await job(this.hubToken());
    } catch (error) {
      if (!sessionOver(error)) throw error;
      await this.fresh();
      return job(this.hubToken());
    }
  }

  private hubToken(): string {
    // Сессии без места нет и по `initData` не выйти (Mini App открыт дверью беседы) — хаба здесь нет.
    if (!this.hubHeld) throw sessionEnded();
    return this.hubHeld.token;
  }

  /**
   * Сессии нет — новая по `initData`; место было открыто из хаба (или тема — из листа у двери беседы) — снова в него:
   * у хаба новая сессия без места, у двери — на место двери.
   */
  private async reopen(): Promise<TelegramWelcome> {
    const welcome = await this.fresh();
    // Новая сессия — хаба: прежняя сессия места кончилась, и в место снова входим по хабу.
    if (!welcome.place) this.placeHeld = null;
    if (this.target && welcome.place?.id !== this.target) return this.openAt(this.target);
    return welcome;
  }

  /**
   * Новая сессия по `initData`. Тот старше часа, и служба его уже не примет (`TG_INIT_DATA`): для человека это не
   * «вход не подтверждён», а «сеанс закончился» — Cord был открыт слишком долго, открыть его заново.
   */
  private async fresh(): Promise<TelegramWelcome> {
    try {
      return this.accept(await this.ask('/telegram/app/session', `tma ${this.initData}`));
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'TG_INIT_DATA') throw error;
      throw sessionEnded();
    }
  }

  /**
   * `app/session` (`tma …`) или `app/place` (`Session …`, в хабе — с `{place}`): ответ одной формы — место и новая
   * сессия.
   */
  private ask(path: string, authorization: string, body?: object): Promise<Answer> {
    return request<Answer>(path, {
      method: 'POST',
      ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(SESSION_WAIT_MS),
    });
  }

  /** Сессия места — у ответа с местом, сессия хаба — у ответа без него. */
  private accept({ session, ...welcome }: Answer): TelegramWelcome {
    const held = { token: session, issued: Date.now() };
    if (welcome.place) this.placeHeld = held;
    else this.hubHeld = held;
    return welcome;
  }

  /**
   * Вход, создание, привязка и лист — только по сессии места. Её нет и после `open()` (хаб без места, место уже
   * закрыли) — «Сеанс закончился», как у ручек хаба без сессии хаба ({@link hubToken}), а не запрос с пустой сессией.
   */
  private send<T>(path: string, body: object | undefined, method: string): Promise<T> {
    if (!this.placeHeld) return Promise.reject(sessionEnded());
    return request<T>(path, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { Authorization: `Session ${this.placeHeld.token}` },
      signal: AbortSignal.timeout(ENTRY_WAIT_MS),
    });
  }

  /** Ручки хаба (`GET app/hub`, `app/me`): сессия хаба; срок ожидания — как у сессии, если не назван свой. */
  private call<T>(
    method: string,
    path: string,
    token: string,
    body?: object,
    wait: number = SESSION_WAIT_MS,
  ): Promise<T> {
    return request<T>(path, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { Authorization: `Session ${token}` },
      signal: AbortSignal.timeout(wait),
    });
  }
}
