import { useSyncExternalStore } from 'react';
import type { AccountPlace } from './telegram-account';

/**
 * Своё у бесед Telegram в списке «Беседы» главной: имя у себя, закрепление, автоподключение и «убрать из списка».
 * Служба этого не хранит — записи свои у устройства, как автовход во встречи избранного.
 *
 * Автоподключение у бесед включено сразу (слово владельца 22.12.2026), поэтому помнится обратное — `ask`:
 * «спрашивать перед входом».
 */
export interface ChatNote {
  alias?: string;
  pinned?: boolean;
  ask?: boolean;
  /** Убрана из списка: `openedAt` беседы в тот миг. Откроют в ней Cord снова — вернётся сама. */
  hidden?: string;
}

const KEY = 'cord:chats:v1';
type Notes = Record<string, ChatNote>;
const NONE: Notes = {};
const listeners = new Set<() => void>();
let raw: string | null = null;
let parsed: Notes = NONE;

/** Записи бесед; повторный вызов без перемен отдаёт тот же объект — его ждёт `useSyncExternalStore`. */
function notes(): Notes {
  let next: string | null = null;
  try {
    next = localStorage.getItem(KEY);
  } catch {
    return NONE;
  }
  if (next === raw) return parsed;
  raw = next;
  try {
    const value: unknown = JSON.parse(next ?? '{}');
    parsed = value && typeof value === 'object' && !Array.isArray(value) ? (value as Notes) : NONE;
  } catch {
    parsed = NONE;
  }
  return parsed;
}

export function noteChat(place: string, patch: ChatNote) {
  // Пустые поля не хранятся: беседа без своего — без записи.
  const merged = Object.fromEntries(
    Object.entries({ ...notes()[place], ...patch }).filter(([, value]) => value),
  ) as ChatNote;
  const next = { ...notes() };
  if (Object.keys(merged).length) next[place] = merged;
  else delete next[place];
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    return;
  }
  listeners.forEach((listener) => listener());
}

/** Входить во встречу беседы сразу, без экрана входа. */
export const chatAutoJoin = (place: string) => !notes()[place]?.ask;

export function useChatNotes(): Notes {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    window.addEventListener('storage', listener);
    return () => {
      listeners.delete(listener);
      window.removeEventListener('storage', listener);
    };
  }, notes);
}

/** «Мои беседы»: где человек открывал Cord — закреплённые, затем свежие; убранные из списка — без них. */
export function shownChats(places: AccountPlace[], own: Notes): AccountPlace[] {
  return places
    .filter((place) => place.openedAt && own[place.id]?.hidden !== place.openedAt)
    .sort(
      (a, b) =>
        Number(own[b.id]?.pinned ?? false) - Number(own[a.id]?.pinned ?? false) ||
        Date.parse(b.openedAt!) - Date.parse(a.openedAt!),
    );
}
