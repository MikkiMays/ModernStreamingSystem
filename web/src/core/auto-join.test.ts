import { afterEach, expect, it } from 'vitest';
import { autoJoins } from './auto-join';

afterEach(() => localStorage.clear());

it('беседа, открытая человеком, входит сразу; восстановленная перезагрузкой — ждёт нажатия', () => {
  const chat = { kind: 'account', target: { place: 'pAAAA' }, title: 'Семья' } as const;
  expect(autoJoins(chat)).toBe(true);
  expect(autoJoins({ ...chat, resumed: true })).toBe(false);
});
