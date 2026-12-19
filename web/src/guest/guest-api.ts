import { request } from '../api/client';
import type { Admission } from '../api/types';

/**
 * Дверь гостя службы Telegram (шаг 4б, волна 2; `services/telegram/internal/api/passes.go`) — для страницы `/g`.
 *
 * Пропуск живёт во фрагменте адреса (`…/g#<пропуск>`): фрагмент не уходит ни шлюзу, ни в его журналы, ни ботам
 * предпросмотра. Страница отдаёт его службе **только телом** `POST` — не путём и не заголовком. Опознания у гостя нет:
 * право — сам пропуск и ключ устройства.
 *
 * Ключ гостя — 32 случайных байта этого устройства (`crypto.getRandomValues`, base64url, 43 знака). Первый вход
 * забирает пропуск за ним (служба хранит только хэш ключа), и дальше по пропуску пускает только этот ключ. Поэтому
 * ключ заводится **до** первого входа и сразу сохраняется (`localStorage`, `cord.guest.<8 знаков SHA-256 пропуска>`):
 * ответ, потерянный в пути, гостя не запирает — повтор несёт тот же ключ. Хранилище недоступно (приватный режим,
 * запрет сайта) — ключ живёт в памяти страницы: закроют вкладку — с этого устройства пропуск уже не открыть. Хранилище
 * — у браузера, а не у устройства: встроенный браузер Telegram и обычный браузер телефона ключа друг друга не видят.
 * Окончательный отказ по пропуску (его нет, он погас, его забрало другое устройство) ключ стирает (`dropKey`): больше
 * он ни к чему не подходит.
 */

/** Билет гостя: кто приглашает (`null` — он удалил свои данные), название встречи, забран ли пропуск этим ключом. */
export interface GuestTicket {
  inviter: string | null;
  title: string;
  claimed: boolean;
}

/** Пропуск — 16 случайных байт службы в base64url без `=`. */
const PASS = /^[A-Za-z0-9_-]{22}$/;
/** Ключ гостя — 32 байта в base64url без `=`. */
const KEY = /^[A-Za-z0-9_-]{43}$/;
const KEY_BYTES = 32;
/** «Что за пропуск» — без ядра: ответ быстрый. */
const LOOK_WAIT_MS = 15_000;
/** Вход: служба доводит работу с ядром до конца не дольше 30 с — ждём чуть дольше её срока. */
const ENTER_WAIT_MS = 35_000;

/** Пропуск из фрагмента адреса; фрагмент не пропуск (нет, обрезан, чужой) — `null`. */
export function passFromHash(hash: string): string | null {
  const pass = hash.startsWith('#') ? hash.slice(1) : hash;
  return PASS.test(pass) ? pass : null;
}

/** «Что за пропуск»: пропуск не забирает. `key` — ключ этого устройства, если он уже есть (возвращение). */
export function look(pass: string, key?: string): Promise<GuestTicket> {
  return request<GuestTicket>('/telegram/passes/look', {
    method: 'POST',
    body: JSON.stringify(key ? { pass, key } : { pass }),
    signal: AbortSignal.timeout(LOOK_WAIT_MS),
  });
}

/**
 * Войти гостем: первый вход забирает пропуск за ключом `key`. Ответ — пропуск ядра во встречу. `leave` — встреча, из
 * которой ядро выведет («Выйти оттуда и войти сюда»).
 */
export function enter(pass: string, name: string, key: string, leave?: string): Promise<Admission> {
  return request<Admission>('/telegram/passes/enter', {
    method: 'POST',
    body: JSON.stringify({ pass, name, key, ...(leave ? { leave } : {}) }),
    signal: AbortSignal.timeout(ENTER_WAIT_MS),
  });
}

/** Ключи этой страницы — по имени записи (без `crypto.subtle` — по самому пропуску): и когда хранилища нет. */
const memory = new Map<string, string>();
/** Ключи, которые заводятся прямо сейчас, — по пропуску: второй вызов ждёт первый, а не заводит свой. */
const pending = new Map<string, Promise<string>>();

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/**
 * Имя записи ключа: `cord.guest.` и первые 8 знаков SHA-256 пропуска (hex) — в хранилище не лежит сам пропуск.
 * `null` — хэша не посчитать (`crypto.subtle` есть только у защищённой страницы).
 */
export async function keySlot(pass: string): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pass));
    return `cord.guest.${hex(new Uint8Array(digest).slice(0, 4))}`;
  } catch {
    return null;
  }
}

/** Ключ этого устройства для пропуска `pass`, если он уже заведён; нет — `undefined`. */
export async function heldKey(pass: string): Promise<string | undefined> {
  const slot = await keySlot(pass);
  const held = memory.get(slot ?? pass);
  if (held) return held;
  if (!slot) return undefined;
  try {
    const saved = localStorage.getItem(slot);
    if (saved && KEY.test(saved)) {
      memory.set(slot, saved);
      return saved;
    }
  } catch {
    // Хранилище закрыто — ключа из прошлого визита не достать.
  }
  return undefined;
}

/**
 * Ключ для входа: заведённый или новый — 32 байта `crypto.getRandomValues` (не `Math.random` и не из пропуска: по
 * нему служба отличает это устройство от любого другого со ссылкой). Новый сохраняется до того, как уйдёт. Одно
 * обещание на пропуск: два вызова внахлёст (двойное нажатие, «Войти» и «Вернуться» разом) получают один ключ — иначе
 * второй затёр бы первый, и устройство, чей первый вход забрал пропуск, само себя заперло бы.
 */
export function guestKey(pass: string): Promise<string> {
  let key = pending.get(pass);
  if (!key) {
    key = makeKey(pass).finally(() => pending.delete(pass));
    pending.set(pass, key);
  }
  return key;
}

/** Заведённый ключ пропуска или новый, сохранённый до ответа. */
async function makeKey(pass: string): Promise<string> {
  const held = await heldKey(pass);
  if (held) return held;
  const key = base64url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
  const slot = await keySlot(pass);
  memory.set(slot ?? pass, key);
  if (slot)
    try {
      localStorage.setItem(slot, key);
    } catch {
      // Хранилище закрыто — ключ остаётся в памяти страницы.
    }
  return key;
}

/**
 * Стереть ключ пропуска `pass` с устройства — из памяти страницы и из `localStorage`: отказ по пропуску окончательный
 * (`TG_PASS_UNKNOWN`, `TG_PASS_USED`, `TG_PASS_EXPIRED`), и ключ больше ни к чему не подходит. Хранилище закрыто — нечего
 * стирать.
 */
export async function dropKey(pass: string): Promise<void> {
  const slot = await keySlot(pass);
  memory.delete(slot ?? pass);
  if (!slot) return;
  try {
    localStorage.removeItem(slot);
  } catch {
    // Хранилище закрыто — ключ и не лежал в нём.
  }
}
