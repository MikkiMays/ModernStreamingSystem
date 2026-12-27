// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { checkVectors, loadVectors, type VectorFiles } from './vectors';

const files = await loadVectors();
const count = (name: string) =>
  (JSON.parse(readFileSync(new URL(`../cfe1/vectors/${name}.json`, import.meta.url), 'utf8')) as unknown[])
    .length;

it('все эталоны сходятся, и посчитан каждый кадр, отказ и заглушка', async () => {
  const total = ['opus', 'red', 'vp8', 'vp9', 'h264', 'h265', 'av1', 'refuse', 'stubs']
    .map(count)
    .reduce((a, b) => a + b);
  expect(await checkVectors(files)).toEqual({ passed: total, total, failed: [] });
});

/** Испорченный эталон обязан быть назван — иначе проверка ничего не проверяет. */
const spoil = (change: (copy: VectorFiles) => void) => {
  const copy = structuredClone(files);
  change(copy);
  return checkVectors(copy);
};
it('не то на проводе, не то на выходе, не та причина, не та заглушка — названы', async () => {
  const flip = (text: string) => `${text.slice(0, -1)}${text.endsWith('0') ? '1' : '0'}`;
  const wire = await spoil(({ frames }) => {
    const one = frames.find(({ name }) => name === 'vp8-key')!;
    one.output = flip(one.output!);
  });
  expect(wire.failed).toEqual(['vp8-key']);
  expect(wire.passed).toBe(wire.total - 1);
  expect(
    (
      await spoil(({ frames }) => {
        const one = frames.find(({ name }) => name === 'opus')!;
        one.opened = flip(one.opened!);
      })
    ).failed,
  ).toEqual(['opus']);
  expect((await spoil(({ refusals }) => void (refusals[0]!.reason = 'malformed'))).failed).toEqual([
    files.refusals[0]!.name,
  ]);
  expect((await spoil(({ stubs }) => void (stubs[0]!.frame += '00'))).failed).toEqual([files.stubs[0]!.name]);
});
it('кадр, который шифровать нельзя, обязан не выйти', async () => {
  const name = files.frames.find(({ output }) => output === null)!.name;
  const { failed } = await spoil(({ frames }) => {
    frames.find((one) => one.name === name)!.output = '00';
  });
  expect(failed).toEqual([name]);
});
