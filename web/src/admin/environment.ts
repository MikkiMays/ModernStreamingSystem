import { useSyncExternalStore } from 'react';
import { Store } from '../core/store';
import type { Environment, Machine } from './api';

/**
 * Среда пульта (Р-149; с 20.12.2026 — «Прод» `cord.online` на `cord-ru` и «Дев» `callcord.ru` на машине пульта): одна
 * на весь пульт, выбирается в рельсе (на телефоне — под шапкой) и переживает перезагрузку. Числа сред никогда не
 * складываются; экраны берут её из `Console`, а изменяющий запрос несёт её службе (`X-Fleet-Environment`) — машина
 * другой среды получает отказ, даже если в соседней вкладке выбрана другая среда.
 */
const KEY = 'cord:admin:environment';

export const ENVIRONMENTS = ['product', 'dev'] as const satisfies readonly Environment[];

export function readEnvironment(): Environment {
  try {
    return localStorage.getItem(KEY) === 'dev' ? 'dev' : 'product';
  } catch {
    return 'product';
  }
}

/** Выбор человека — то, что помнится; действующая среда может отличаться, если выбранной на пульте нет. */
export const adminEnvironment = new Store<Environment>(readEnvironment());

export function setAdminEnvironment(next: Environment) {
  adminEnvironment.set(next);
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* Приватное окно: выбор живёт до перезагрузки. */
  }
}

/**
 * Действующая среда — та, что на экране. Её ставит каркас при каждой отрисовке, а запросы службы берут её для
 * заголовка: выбор «Дев» на пульте без стенда показывает продукт, и рычаг должен сказать «product», а не «dev».
 */
let active: Environment = adminEnvironment.get();

export function markActiveEnvironment(environment: Environment) {
  active = environment;
}

export function activeEnvironment(): Environment {
  return active;
}

/** Среда машины: поле службы (`environment`, с 20.12.2026 — явное `env` машины), у прежней службы — по роли. */
export function environmentOf(machine: { role: string; environment?: Environment }): Environment {
  return machine.environment ?? (machine.role === 'dev+admin' ? 'dev' : 'product');
}

/** Среды, у которых на пульте есть машины; пока список машин не пришёл — выбранная (без мигания «Прод» → «Дев»). */
export function availableEnvironments(machines: Machine[] | undefined, chosen: Environment): Environment[] {
  if (!machines?.length) return [chosen];
  return ENVIRONMENTS.filter((environment) => machines.some((m) => environmentOf(m) === environment));
}

/**
 * Действующая среда, выбор и среды, которые есть. Сред одна — переключателя нет, а среда — она (на пульте без стенда
 * выбор «Дев» не прячет продукт). Переключатель возвращается сам, когда в списке машин снова две среды.
 */
export function useEnvironment(
  machines: Machine[] | undefined,
): [Environment, (next: Environment) => void, Environment[]] {
  const chosen = useSyncExternalStore(adminEnvironment.subscribe, adminEnvironment.get, adminEnvironment.get);
  const available = availableEnvironments(machines, chosen);
  const environment = available.includes(chosen) ? chosen : (available[0] ?? 'product');
  return [environment, setAdminEnvironment, available];
}

/** Ядро среды: машина с ядром и учётными данными пульта; у продукта — ядро продукта, у стенда — сам стенд. */
export function coreOf(machines: Machine[], environment: Environment): Machine | null {
  return machines.find((m) => m.core?.credential && environmentOf(m) === environment) ?? null;
}
