// @vitest-environment node
import { expect, it } from 'vitest';
import { property, random, toHex } from './test-kit';

it('упавшее свойство называет зерно, и по нему пример повторяется в точности', async () => {
  let seen = '';
  const failed = property(3, (values) => {
    seen = toHex(values.bytes(16));
    throw new Error('broken');
  });
  const message = await failed.catch((error: Error) => error.message);
  expect(message).toMatch(/^CSK1_SEED=\d+: broken$/);
  const seed = Number(/\d+(?=: broken)/.exec(String(message))![0]);
  expect(toHex(random(seed).bytes(16))).toBe(seen);
});
