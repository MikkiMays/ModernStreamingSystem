import { ApiError, request } from '../api/client';
import type { Admission } from '../api/types';

/**
 * Клиент службы Telegram для Mini App (шаг 3; ответы — `services/telegram/internal/api`, README службы).
 *
 * `initData` уходит один раз — в `app/session` (`Authorization: tma …`); дальше всё идёт с сессией службы
 * (`Authorization: Session …`, 12 ч, к человеку и месту). Сессия живёт только в памяти этой страницы: ни
 * `localStorage`, ни `sessionStorage` — закрыли Mini App, и её нет. Профиль устройства сюда не идёт: вход во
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
  /** Тема форума; `null` — беседа целиком или General. */
  topicName: string | null;
}

/** Ответ `app/session` без самой сессии: её клиент держит у себя. */
export interface TelegramWelcome {
  user: { name: string; language: string };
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

export class TelegramApi {
  /** Сессия службы — только здесь, в памяти страницы. */
  private token: string | null = null;

  constructor(private readonly initData: string) {}

  /** Дверь: кто человек, какое место, есть ли встреча. Заодно — новая сессия службы. */
  async open(): Promise<TelegramWelcome> {
    const { session, ...welcome } = await request<TelegramWelcome & { session: string }>(
      '/telegram/app/session',
      {
        method: 'POST',
        headers: { Authorization: `tma ${this.initData}` },
        signal: AbortSignal.timeout(SESSION_WAIT_MS),
      },
    );
    this.token = session;
    return welcome;
  }

  /** Войти во встречу места; `leave` — встреча, из которой ядро выведет («Выйти оттуда и войти сюда»). */
  enter(leave?: string): Promise<Admission> {
    return this.withSession('/telegram/app/enter', leave ? { leave } : {});
  }

  /** Создать встречу места (только админ беседы) и сразу войти в неё. Без названия — имя темы или беседы. */
  createMeeting(title?: string, leave?: string): Promise<Admission> {
    return this.withSession('/telegram/app/places/current/meeting', {
      ...(title ? { title } : {}),
      ...(leave ? { leave } : {}),
    });
  }

  /**
   * Запрос с сессией службы. Сессия кончилась (`TG_SESSION`: 12 ч прошло, служба сменила ключ) — новая по
   * тому же `initData` и один повтор. `initData` старше часа служба уже не примет (`TG_INIT_DATA`): тогда
   * человеку остаётся открыть Cord из беседы заново, и это скажет экран отказа.
   */
  private async withSession<T>(path: string, body: object): Promise<T> {
    if (!this.token) await this.open();
    try {
      return await this.send<T>(path, body);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'TG_SESSION') throw error;
      await this.open();
      return this.send<T>(path, body);
    }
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
