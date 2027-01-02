import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EncryptionState } from '../../core/meeting-encryption';
import type { Moments } from './desk';
import { EncryptionPanel } from './EncryptionPanel';
import { encryptionState as state, quietMoments, tilesOf } from './testing';
import { waits } from './view';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

const people = [
  { id: 'anna', name: 'Анна с сервера' },
  { id: 'mama', name: 'Мама с сервера' },
  { id: 'dima', name: 'Дима с сервера' },
  { id: 'lena', name: 'Лена с сервера' },
];
const peers = {
  anna: { name: 'Аня', linked: true },
  mama: { name: 'Мама', linked: false },
  dima: { name: 'Дима', linked: false },
};
const show = (value: EncryptionState, moments: Partial<Moments> = {}, chat = false) => {
  const onAdmit = vi.fn();
  const onPeople = vi.fn();
  const at = (now: EncryptionState) => (
    <EncryptionPanel
      state={now}
      moments={quietMoments({ elapsed: new Set(waits(now).keys()), ...moments })}
      people={people}
      chat={chat}
      onAdmit={onAdmit}
      onPeople={onPeople}
    />
  );
  const view = render(at(value));
  return { onAdmit, onPeople, set: (now: EncryptionState) => view.rerender(at(now)) };
};
const section = (name: string) => screen.getByRole('region', { name });
const rows = (name: string) =>
  within(section(name))
    .getAllByRole('listitem')
    .map((row) => row.textContent);

const mixed = state({
  peers,
  view: {
    rcp: ['anna', 'mama'],
    ask: ['dima'],
    tiles: tilesOf({ anna: 'ok', mama: 'ok', dima: 'waiting', lena: 'waiting' }),
  },
});

it('«Вас слышат и видят» — строки получателей ключа, имя из карточки, чем проверен, и их число', () => {
  show(mixed);
  expect(rows('Вас слышат и видят')).toEqual(['ААняпо ссылке', 'ММамабез проверки']);
  expect(section('Вас слышат и видят')).toHaveTextContent(/Вас слышат и видят\s*2/);
});

it('«Не слышат вас» — причина и «Впустить» у того, кто просится', () => {
  const { onAdmit } = show(mixed);
  expect(rows('Не слышат вас')).toEqual(['ДДимаждёт, пока впустятВпустить', 'ЛЛена с сервераподключается']);
  wait(600);
  fireEvent.click(screen.getByRole('button', { name: 'Впустить Дима' }));
  expect(onAdmit.mock.calls).toEqual([['dima']]);
});

it('строка сдвинулась под рукой — нажатие не считается, пока она не отстоит своё место', () => {
  const asking = (ids: string[]) =>
    state({
      peers: { ...peers, lena: { name: 'Лена', linked: false } },
      view: { ask: ids, tiles: tilesOf(Object.fromEntries(ids.map((id) => [id, 'waiting']))) },
    });
  const { onAdmit, set } = show(asking(['dima', 'lena']));
  const admit = () => screen.getByRole('button', { name: 'Впустить Лена' });
  // Панель только что открыли.
  expect(admit()).toHaveAttribute('aria-disabled', 'true');
  wait(600);
  expect(admit()).not.toHaveAttribute('aria-disabled');
  set(asking(['lena']));
  expect(admit()).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(admit());
  wait(599);
  fireEvent.click(admit());
  expect(onAdmit).not.toHaveBeenCalled();
  wait(1);
  fireEvent.click(admit());
  expect(onAdmit.mock.calls).toEqual([['lena']]);
});

it('впускаем — кнопка занята; не вышло — говорит об этом и снова нажимается', () => {
  show(mixed, { admitting: new Set(['dima']) });
  expect(screen.getByRole('button', { name: 'Впускаем…' })).toBeDisabled();
  cleanup();
  show(mixed, { failed: new Set(['dima']) });
  expect(rows('Не слышат вас')[0]).toContain('Не получилось впустить');
  expect(screen.getByRole('button', { name: 'Впустить Дима' })).toBeEnabled();
});

it('«без проверки» выделено цветом только у устройства с секретом', () => {
  show(mixed);
  expect(screen.getByText('без проверки').closest('[data-tone]')).toHaveAttribute('data-tone', 'warning');
  cleanup();
  show(state({ hasLink: false, peers, view: { rcp: ['mama'], tiles: tilesOf({ mama: 'ok' }) } }));
  expect(screen.getByText('без проверки').closest('[data-tone]')).toBeNull();
});

it('один во встрече — так и сказано, а раздела «Не слышат вас» нет', () => {
  show(state());
  expect(section('Вас слышат и видят')).toHaveTextContent('Пока никто: вы во встрече одни');
  expect(screen.queryByRole('region', { name: 'Не слышат вас' })).not.toBeInTheDocument();
});

it('люди есть, а ключ не получил никто — «Пока никто», но не «вы одни»', () => {
  show(state({ view: { tiles: tilesOf({ lena: 'waiting' }) } }));
  expect(section('Вас слышат и видят')).toHaveTextContent(/^Вас слышат и видят\s*Пока никто$/);
});

it('карточка есть, а ключа не будет — «ключ не выдан», впускать не предлагается', () => {
  show(state({ peers, view: { overflow: true, tiles: tilesOf({ anna: 'ok' }) } }));
  expect(rows('Не слышат вас')).toEqual(['ААняключ не выдан']);
});

it('меня не впустили, а мой ключ у кого-то уже есть — «вас никто не слышит» не сказано, он назван', () => {
  show(
    state({
      hasLink: false,
      peers,
      elders: new Set(['anna']),
      view: {
        overall: 'waiting',
        rcp: ['dima'],
        ask: ['anna'],
        tiles: tilesOf({ anna: 'waiting', dima: 'waiting' }),
      },
    }),
  );
  expect(
    screen.getByRole('heading', { name: 'Вас ещё не впустили: вы пока никого не слышите' }),
  ).toBeVisible();
  expect(rows('Вас слышат и видят')).toEqual(['ДДимабез проверки']);
  expect(rows('Не слышат вас')).toEqual(['ААняможет вас впустить']);
});

it('меня не впустили — первая фраза об этом, раздела «Вас слышат» нет', () => {
  show(
    state({
      hasLink: false,
      peers,
      view: { overall: 'waiting', ask: ['anna'], tiles: tilesOf({ anna: 'waiting' }) },
    }),
  );
  expect(
    screen.getByText('Вас ещё не впустили: вы никого не слышите, и вас никто не слышит'),
  ).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Вас слышат и видят' })).not.toBeInTheDocument();
});

it('меня не впустили — вошедший раньше «может вас впустить», и впускать его не предлагается', () => {
  const { onAdmit } = show(
    state({
      hasLink: false,
      peers,
      elders: new Set(['anna']),
      view: {
        overall: 'waiting',
        ask: ['anna', 'dima'],
        tiles: tilesOf({ anna: 'waiting', dima: 'waiting' }),
      },
    }),
  );
  const row = (name: string) => within(section('Не слышат вас')).getByText(name).closest('li')!;
  const [anna, dima] = [row('Аня'), row('Дима')];
  expect(anna).toHaveTextContent('может вас впустить');
  expect(within(anna).queryByRole('button')).toBeNull();
  expect(dima).toHaveTextContent('ждёт, пока впустят');
  wait(600);
  fireEvent.click(within(dima).getByRole('button', { name: 'Впустить Дима' }));
  expect(onAdmit).toHaveBeenCalledWith('dima');
});

it.each([
  ['mixed', mixed, /«Без проверки» значит: человек вошёл по коду/],
  ['по коду', state({ hasLink: false }), /^Вы вошли по коду, поэтому ваше устройство не может проверить/],
  ['беседа', state({ hasLink: false, telegram: true }), /^Это встреча беседы Telegram/],
])('пояснение к уровню: %s', (_name, value, text) => {
  show(value);
  expect(screen.getByText(text)).toBeInTheDocument();
});

it('проверены все — пояснять нечего', () => {
  show(state({ peers, view: { rcp: ['anna'], tiles: tilesOf({ anna: 'ok' }) } }));
  expect(screen.queryByText(/значит: человек вошёл по коду|не может проверить/)).not.toBeInTheDocument();
});

it('«Сервер Cord видит» и «пока выключены» — постоянные списки', () => {
  show(state());
  expect(rows('Сервер Cord видит')).toHaveLength(5);
  expect(rows('В такой встрече пока выключены')).toEqual(['чат и файлы', 'доска', 'превью показа экрана']);
  expect(screen.getByText(/^Ссылка-приглашение несёт секрет/)).toBeInTheDocument();
  expect(screen.getByText(/^Вы открыли Cord в браузере/)).toBeInTheDocument();
});

it('во встрече есть чат: он шифруется, сервер видит о нём не текст, а выключены только файлы', () => {
  show(mixed, {}, true);
  expect(screen.getByText(/^Голос, камера, показ экрана и чат шифруются на устройствах/)).toBeInTheDocument();
  const seen = rows('Сервер Cord видит');
  expect(seen).toHaveLength(6);
  expect(seen).toContain('чат: кто и когда написал и примерную длину сообщения — но не текст');
  expect(rows('В такой встрече пока выключены')).toEqual(['файлы', 'доска', 'превью показа экрана']);
});

it('у встречи беседы Telegram ссылки с секретом нет — и строки о ней тоже', () => {
  show(state({ hasLink: false, telegram: true }));
  expect(screen.queryByText(/^Ссылка-приглашение/)).not.toBeInTheDocument();
});

it('нет ключа — «Переподключиться» зовёт возврат, а продолжить без шифрования не предлагает', () => {
  const rejoin = vi.fn();
  show(state({ rejoin, view: { overall: 'no-key', tiles: tilesOf({ anna: 'no-key' }) } }));
  expect(screen.getByText('Нет ключа шифрования')).toBeInTheDocument();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Переподключиться' }));
  expect(rejoin).toHaveBeenCalledTimes(1);
});

it('три причины скрытого получателя — первыми, имена в изоляции направления', () => {
  show(
    state({
      peers,
      view: {
        warnings: [
          { sender: 'anna', hid: '1', name: 'Вадим', reason: 'departed' },
          { sender: 'anna', hid: '2', name: null, reason: 'unknown' },
          { sender: 'mama', hid: '3', name: 'Олег', reason: 'outside' },
        ],
        warningsMore: 2,
      },
    }),
  );
  const [first] = screen.getAllByRole('region');
  expect(
    within(first!)
      .getAllByRole('listitem')
      .map((row) => row.textContent),
  ).toEqual([
    'Аня ещё шифрует для вышедшего участника Вадим',
    'Аня шифрует для устройства, которого нет в вашем списке участников',
    'Мама шифрует для Олег, а по сведениям сервера этого участника во встрече нет',
    'Таких получателей больше: ещё 2',
  ]);
  expect(first!.querySelectorAll('bdi')).toHaveLength(5);
});

it('вышел только что — раздел не о скрытом, а об ожидании новых ключей: своё имя у каждого отправителя', () => {
  const left = (sender: string, hid: string, name: string) =>
    ({ sender, hid, name, reason: 'departed', recent: true }) as const;
  const warnings = [left('anna', '1', 'Вадим'), left('anna', '2', '\u2069Олег'), left('mama', '3', 'Вадим')];
  show(state({ peers, view: { warnings } }));
  expect(screen.queryByText('Скрытый получатель')).toBeNull();
  const wait = 'Звук и видео вернутся, когда они придут.';
  expect(rows('Ждём новые ключи от Аня')).toEqual([
    `Вадим больше не во встрече, а новых ключей от Аня ещё нет. ${wait}`,
    `Олег больше не во встрече, а новых ключей от Аня ещё нет. ${wait}`,
  ]);
  expect(rows('Ждём новые ключи от Мама')).toHaveLength(1);
  const [first] = screen.getAllByRole('region');
  expect(first!.querySelectorAll('bdi')).toHaveLength(5);
  expect(first!.querySelector('[data-tone="warning"]')).toBeNull();
});

it('пустое на вид имя скрытого получателя — «Участник», знаков направления в нём нет', () => {
  const said = (name: string) => {
    show(state({ peers, view: { warnings: [{ sender: 'anna', hid: '1', name, reason: 'departed' }] } }));
    const text = screen.getByText(/ещё шифрует для вышедшего/).textContent;
    cleanup();
    return text;
  };
  expect(said('\u3164')).toBe('Аня ещё шифрует для вышедшего участника Участник');
  expect(said('\u2069Вадим')).toBe('Аня ещё шифрует для вышедшего участника Вадим');
});

it('больше шести строк — «Все участники» ведёт во вкладку', () => {
  const crowd = Array.from({ length: 8 }, (_, at) => `p${at}`);
  const { onPeople } = show(
    state({ view: { rcp: crowd, tiles: tilesOf(Object.fromEntries(crowd.map((id) => [id, 'ok']))) } }),
  );
  expect(rows('Вас слышат и видят')).toHaveLength(6);
  fireEvent.click(screen.getByRole('button', { name: 'Все участники' }));
  expect(onPeople).toHaveBeenCalledTimes(1);
});
