import { expect, it } from 'vitest';
import { FakeClock } from '../csk1/shell/testing';
import { keepPast, takePast, type ChatPast } from './chat-past';

const past = (name: string): ChatPast => ({
  ...{ items: [], mine: [[name, `card ${name}`]], writers: [] },
  ...{ field: { text: name, unsent: '', sent: null }, attached: [], file: null },
});

it('достаётся той же встрече и один раз; чужой — нет, и после неё уже никому', () => {
  const clock = new FakeClock();
  const env = { now: () => clock.now, timer: clock.timer.bind(clock) };
  keepPast('room', past('a'), env);
  expect([takePast('room')?.mine, takePast('room'), clock.pending]).toEqual([[['a', 'card a']], null, []]);
  keepPast('room', past('a'), env);
  expect([takePast('other'), takePast('room'), clock.pending]).toEqual([null, null, []]);
});

it('возврат не состоялся — через минуту открытого текста в памяти нет; новый возврат ждёт свою минуту', async () => {
  const clock = new FakeClock();
  const env = { now: () => clock.now, timer: clock.timer.bind(clock) };
  keepPast('room', past('a'), env);
  await clock.advance(50_000);
  keepPast('room', past('b'), env);
  await clock.advance(50_000);
  expect(clock.pending).toHaveLength(1);
  await clock.advance(10_000);
  expect([takePast('room'), clock.pending]).toEqual([null, []]);
});
