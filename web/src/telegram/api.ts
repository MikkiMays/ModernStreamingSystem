import { ApiError, request } from '../api/client';
import type { Admission } from '../api/types';
import { t } from '../i18n';

/**
 * Клиент службы Telegram для Mini App (шаг 3; ответы — `services/telegram/internal/api`, README службы).
 *
 * `initData` уходит один раз — в `app/session` (`Authorization: tma …`); дальше всё идёт с сессией службы
 * (`Authorization: Session …`, 12 ч, к человеку и месту). Экран места обновляется тоже по сессии (`app/place`, шаг
 * 3.1, M1): `initData` живёт час, а Mini App бывает открыт полдня. Каждый ответ места несёт продлённую сессию, а
 * открытая страница продлевает её сама ({@link TelegramApi.keepFresh}). Сессия живёт только в памяти этой страницы:
 * ни `localStorage`, ни `sessionStorage` — закрыли Mini App, и её нет. Профиль устройства сюда не идёт: вход во
 * встречу беседы — личностью человека, которую служба держит у себя.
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
}

/** Служба проверяет членство у Telegram (`getChatMember`): ответ дольше обычных 8 с ядра. */
const SESSION_WAIT_MS = 15_000;
/**
 * Вход и создание: служба доводит работу с ядром до конца не дольше 30 с, а создание ещё правит дверь в
 * беседе. Ждём чуть дольше её срока — иначе человек увидел бы «не ответил» у встречи, которая уже есть.
 */
const ENTRY_WAIT_MS = 35_000;
/**
 * Сессия службы живёт 12 ч от последнего продления (`app/place`, не дальше 7 суток от входа по `initData`). Старше
 * 6 ч — открытая страница продлевает её тихо: экран «Встречи пока нет» или встреча на 13 часов не упрутся в конец
 * сессии, когда человек нажмёт «Проверить снова» или «Вернуться во встречу».
 */
const RENEW_AFTER_MS = 6 * 3600_000;
/** Как часто открытая страница смотрит на возраст сессии; ещё — при возврате страницы на экран. */
const RENEW_CHECK_MS = 30 * 60_000;

type Answer = TelegramWelcome & { session: string };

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

export class TelegramApi {
  /** Сессия службы — только здесь, в памяти страницы. */
  private token: string | null = null;
  /** Когда служба выдала нынешнюю сессию (`Date.now()`) — от этого момента считается тихое продление. */
  private issued = 0;
  private renewing = false;
  /** Сессия, которую служба продлить отказалась ({@link lapsed}): её тихо больше не продлеваем — до новой. */
  private refused: string | null = null;

  constructor(private readonly initData: string) {}

  /**
   * Дверь: кто человек, какое место, есть ли встреча — и свежая сессия службы. Первый раз — `app/session` по
   * `initData`; дальше («Проверить снова», «Обновить», «Войти во встречу» после отказа) — `app/place` по сессии,
   * `initData` не уходит. Сессии нет — снова по `initData` ({@link lapsed}).
   */
  async open(): Promise<TelegramWelcome> {
    if (!this.token) return this.accept(await this.ask('/telegram/app/session', `tma ${this.initData}`));
    try {
      return this.accept(await this.ask('/telegram/app/place', `Session ${this.token}`));
    } catch (error) {
      if (!lapsed(error)) throw error;
      return this.reopen();
    }
  }

  /**
   * Тихо продлевать сессию, пока страница открыта: раз в 30 минут и при возврате страницы на экран, если сессии больше
   * 6 часов, — `app/place`. Отказ ничего не меняет: его встретит действие человека (`open`, вход) и скажет экраном.
   * Сбой сети или службы повторится через полчаса; сессию, которой у службы нет, тихо больше не спрашиваем.
   * Возвращает отписку.
   */
  keepFresh(): () => void {
    const check = () => {
      const token = this.token;
      if (!token || token === this.refused || this.renewing) return;
      if (Date.now() - this.issued <= RENEW_AFTER_MS) return;
      this.renewing = true;
      void this.ask('/telegram/app/place', `Session ${token}`)
        .then((answer) => this.accept(answer))
        .catch((error: unknown) => {
          if (lapsed(error)) this.refused = token;
        })
        .finally(() => (this.renewing = false));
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
   * Запрос с сессией службы. Сессия кончилась (`TG_SESSION`: 12 ч без продления, служба сменила ключ) — новая по
   * тому же `initData` и один повтор ({@link reopen}).
   */
  private async withSession<T>(path: string, body: object): Promise<T> {
    if (!this.token) await this.open();
    try {
      return await this.send<T>(path, body);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'TG_SESSION') throw error;
      await this.reopen();
      return this.send<T>(path, body);
    }
  }

  /**
   * Сессии нет — новая по `initData`. Тот старше часа, и служба его уже не примет (`TG_INIT_DATA`): для человека это
   * не «вход не подтверждён», а «сеанс закончился» — Cord был открыт слишком долго, открыть его из беседы заново.
   */
  private async reopen(): Promise<TelegramWelcome> {
    try {
      return this.accept(await this.ask('/telegram/app/session', `tma ${this.initData}`));
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'TG_INIT_DATA') throw error;
      throw new ApiError(
        401,
        'TG_SESSION',
        t(($) => $.errors.TG_SESSION),
        { code: 'TG_SESSION' },
      );
    }
  }

  /** `app/session` (`tma …`) или `app/place` (`Session …`): ответ одной формы — место и новая сессия. */
  private ask(path: string, authorization: string): Promise<Answer> {
    return request<Answer>(path, {
      method: 'POST',
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(SESSION_WAIT_MS),
    });
  }

  private accept({ session, ...welcome }: Answer): TelegramWelcome {
    this.token = session;
    this.issued = Date.now();
    return welcome;
  }

  private send<T>(path: string, body: object): Promise<T> {
    return request<T>(path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { Authorization: `Session ${this.token}` },
      signal: AbortSignal.timeout(ENTRY_WAIT_MS),
    });
  }
}
