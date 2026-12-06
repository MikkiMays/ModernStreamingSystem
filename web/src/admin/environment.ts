import { useCallback, useState } from 'react';
import type { Environment, Machine } from './api';

/**
 * Среда пульта (Р-149): «Продукт» и «Стенд» никогда не складываются; выбор один на весь пульт и переживает
 * перезагрузку. Машина разработки с пультом — стенд, всё остальное — продукт.
 */
const KEY = 'cord:admin:environment';

export const environmentOf = (role: string): Environment => (role === 'dev+admin' ? 'dev' : 'product');

export function readEnvironment(): Environment {
  try {
    return localStorage.getItem(KEY) === 'dev' ? 'dev' : 'product';
  } catch {
    return 'product';
  }
}

/**
 * Среда экрана и среды, которые вообще есть. Стенда с 06.12.2026 нет — тогда выбор не показывается и среда одна:
 * продукт (или стенд, если на машине пульта есть только он). Переключатель возвращается сам, когда в списке машин
 * снова две среды.
 */
export function useEnvironment(
  machines: Machine[],
): [Environment, (next: Environment) => void, Environment[]] {
  const [chosen, setState] = useState<Environment>(readEnvironment);
  const set = useCallback((next: Environment) => {
    setState(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {
      /* Выбор среды живёт до перезагрузки. */
    }
  }, []);
  const available = (['product', 'dev'] as const).filter((environment) =>
    machines.some((machine) => environmentOf(machine.role) === environment),
  );
  const environment = available.includes(chosen) ? chosen : (available[0] ?? 'product');
  return [environment, set, available];
}

/** Ядро среды: машина с ядром и учётными данными к нему; у продукта — «ядро продукта», у стенда — сам стенд. */
export function coreOf(machines: Machine[], environment: Environment): Machine | null {
  return (
    machines.find((machine) => machine.core?.credential && environmentOf(machine.role) === environment) ??
    null
  );
}
