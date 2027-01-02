import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EncryptionState } from '../../core/meeting-encryption';
import type { Meeting } from '../../core/meeting';
import { Store } from '../../core/store';
import { deskOf } from './desk';
import { EncryptionMark } from './EncryptionMark';
import { encryptionState as state, tilesOf } from './testing';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const peers = { anna: { name: 'Аня', linked: true }, mama: { name: 'Мама', linked: false } };
const secured = state({ peers, view: { rcp: ['anna'], tiles: tilesOf({ anna: 'ok' }) } });
const mixed = state({ peers, view: { rcp: ['anna', 'mama'], tiles: tilesOf({ anna: 'ok', mama: 'ok' }) } });
const unchecked = state({ hasLink: false, peers, view: { rcp: ['mama'], tiles: tilesOf({ mama: 'ok' }) } });
const asking = state({
  hasLink: false,
  peers,
  view: { overall: 'waiting', tiles: tilesOf({ anna: 'waiting' }) },
});
const nokey = state({ view: { overall: 'no-key', tiles: tilesOf({ anna: 'no-key' }) } });

const open = (value: EncryptionState | null, mode = 1) => {
  const meeting = {
    encryption: new Store(value),
    admission: { participantId: 'self', snapshot: { e2ee: mode } },
    snapshot: new Store({
      participants: [
        { id: 'self', name: 'Я' },
        { id: 'anna', name: 'Аня' },
      ],
    }),
  } as unknown as Meeting;
  const onPeople = vi.fn();
  const view = render(<EncryptionMark meeting={meeting} onPeople={onPeople} />);
  return {
    meeting,
    onPeople,
    view,
    set: (next: EncryptionState | null) => act(() => meeting.encryption.set(next)),
  };
};
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it('открытая встреча знака не имеет', () => {
  const { view } = open(null);
  wait(5000);
  expect(view.container).toBeEmptyDOMElement();
});

it.each([
  ['secured', secured, 'Зашифровано', /сквозным шифрованием\. Открыть сведения$/, null],
  ['mixed', mixed, 'Не все проверены', /Не все участники проверены\. Открыть сведения$/, 'warning'],
  [
    'unchecked',
    unchecked,
    'Зашифровано, без проверки',
    /не может проверить участников\. Открыть сведения$/,
    null,
  ],
  ['settling', state({ phase: 'rejoining' }), 'Ключ устанавливается…', /^Ключ устанавливается…$/, 'progress'],
  ['asking', asking, 'Ждём, пока вас впустят', /^Ждём, пока вас впустят$/, 'progress'],
  ['nokey', nokey, 'Нет ключа', /^Нет ключа$/, 'warning'],
])('%s: надпись, полная фраза диктору и тон', (_kind, value, label, name, tone) => {
  open(value);
  wait(1500);
  const mark = screen.getByRole('button', { name });
  expect(mark).toHaveTextContent(label);
  expect(mark.getAttribute('data-tone')).toBe(tone);
  // Точка — только у состояний, на которые стоит обратить внимание.
  expect(!!mark.querySelector('.meeting-header__dot')).toBe(tone !== null);
  expect(mark).toHaveAttribute('aria-haspopup', 'dialog');
});

it('первые полторы секунды — значок без слов', () => {
  open(secured);
  wait(1499);
  expect(screen.getByRole('button', { name: 'Шифрование' })).toHaveTextContent(/^$/);
  wait(1);
  expect(screen.getByRole('button')).toHaveTextContent('Зашифровано');
});

it('предупреждение — только при секрете у устройства: у вошедшего по коду «без проверки» не событие', () => {
  const { set } = open(mixed);
  wait(1500);
  expect(screen.getByRole('button')).toHaveAttribute('data-tone', 'warning');
  set(unchecked);
  expect(screen.getByRole('button')).not.toHaveAttribute('data-tone');
});

it('диктору — переходы, по одному разу, и ничего на обычном входе', () => {
  const { set } = open(secured);
  wait(1500);
  const status = screen.getByRole('status');
  expect(status).toHaveTextContent(/^$/);
  set(mixed);
  expect(status).toHaveTextContent('Не все проверены');
  const said = status.firstChild;
  set(
    state({ ...mixed, view: { rcp: ['mama', 'anna'], tiles: tilesOf({ anna: 'ok', mama: 'ok' }) }, peers }),
  );
  expect(status.firstChild).toBe(said);
  set(secured);
  expect(status).toHaveTextContent('Зашифровано');
});

it('нажатие открывает панель, «Подробнее» на сцене — её же', () => {
  open(secured);
  wait(1500);
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole('dialog', { name: 'Шифрование' })).toHaveTextContent(
    'Сквозное шифрование включено',
  );
  cleanup();
  const { meeting } = open(secured);
  act(() => deskOf(meeting.encryption).panel.set(true));
  expect(screen.getByRole('dialog', { name: 'Шифрование' })).toBeInTheDocument();
});

it.each([
  [1, 'чат и файлы'],
  [2, 'файлы'],
])('встреча режима %i — в панели выключены «%s»', (mode, off) => {
  open(secured, mode);
  wait(1500);
  fireEvent.click(screen.getByRole('button'));
  const list = screen.getByRole('region', { name: 'В такой встрече пока выключены' });
  expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent(new RegExp(`^${off}$`));
});

it('«Все участники» закрывает панель и открывает вкладку', () => {
  const crowd = Array.from({ length: 8 }, (_, at) => `p${at}`);
  const { meeting, onPeople } = open(state({ view: { rcp: crowd } }));
  act(() => deskOf(meeting.encryption).panel.set(true));
  fireEvent.click(screen.getByRole('button', { name: 'Все участники' }));
  expect(onPeople).toHaveBeenCalledTimes(1);
  expect(deskOf(meeting.encryption).panel.get()).toBe(false);
});
