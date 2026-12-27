import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EncryptionState } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { PeerName, Phrase } from './names';
import { encryptionState as state, tilesOf } from './testing';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const inside = { tiles: tilesOf({ anna: 'waiting' }) };
const show = (value: EncryptionState | null, props: { own?: boolean; name?: string } = {}) => {
  const encryption = new Store(value);
  const view = render(
    <p data-testid="name">
      <PeerName meeting={{ encryption }} id="anna" name={props.name ?? 'Анна с сервера'} own={props.own} />
    </p>,
  );
  return { encryption, view, at: () => screen.getByTestId('name') };
};

it('открытая встреча: имя сервера голым текстом, как было', () => {
  expect(show(null).at().innerHTML).toBe('Анна с сервера');
});

it('имя — из карточки, в изоляции направления и без пометки', () => {
  const { at } = show(state({ view: inside, peers: { anna: { name: 'أحمد', linked: true } } }));
  const name = at().querySelector('bdi')!;
  expect(name).toHaveTextContent('أحمد');
  expect(name).not.toHaveAttribute('title');
  expect(name).not.toHaveAttribute('data-from');
});

it('до карточки — имя сервера: полторы секунды как обычное, потом приглушённое и с подсказкой', () => {
  const { encryption, at } = show(state({ view: inside }));
  expect(at().querySelector('bdi')).toHaveTextContent('Анна с сервера');
  act(() => vi.advanceTimersByTime(1499));
  expect(at().querySelector('bdi')).not.toHaveAttribute('data-from');
  act(() => vi.advanceTimersByTime(1));
  expect(at().querySelector('bdi')).toHaveAttribute('data-from', 'server');
  expect(at().querySelector('bdi')).toHaveAttribute(
    'title',
    'Имя сообщил сервер: участник его ещё не подтвердил',
  );
  act(() => encryption.set(state({ view: inside, peers: { anna: { name: 'Аня', linked: true } } })));
  expect(at().querySelector('bdi')).toHaveTextContent('Аня');
  expect(at().querySelector('bdi')).not.toHaveAttribute('data-from');
});

it('тот, кто ждёт у двери ведущего, карточки ещё не присылал: имя помечено сразу', () => {
  expect(show(state()).at().querySelector('bdi')).toHaveAttribute('data-from', 'server');
});

it.each(['starting', 'rejoining'] as const)('%s: карточек нет ни у кого — имена тоже помечены', (phase) => {
  const { at } = show(state({ phase, view: null }));
  act(() => vi.advanceTimersByTime(1499));
  expect(at().querySelector('bdi')).not.toHaveAttribute('data-from');
  act(() => vi.advanceTimersByTime(1));
  expect(at().querySelector('bdi')).toHaveAttribute('data-from', 'server');
});

it('знак направления не выводит имя из изоляции: «(вы)» после него остаётся на месте', () => {
  const name = '\u2069\u202eамаМ';
  expect(show(state(), { name }).at().textContent).toBe('амаМ');
  cleanup();
  expect(show(state(), { name, own: true }).at().textContent).toBe('амаМ');
  cleanup();
  // Открытая встреча — как была: слово сервера без правки.
  expect(show(null, { name }).at().textContent).toBe(name);
});

it('своё имя я знаю сам', () => {
  const { at } = show(state(), { own: true });
  act(() => vi.advanceTimersByTime(5000));
  expect(at().querySelector('bdi')).toHaveTextContent('Анна с сервера');
  expect(at().querySelector('bdi')).not.toHaveAttribute('data-from');
});

it('пустое на вид имя — «Участник»', () => {
  const { at } = show(state({ view: inside, peers: { anna: { name: 'ㅤ ㅤ', linked: false } } }));
  expect(at()).toHaveTextContent('Участник');
});

describe('имя внутри фразы интерфейса', () => {
  const phrase = (parts: { sender: { name: string; marked?: boolean }; name: { name: string } }) => {
    render(
      <p data-testid="phrase">
        <Phrase text={({ sender, name }) => `${sender} шифрует для ${name}`} parts={parts} />
      </p>,
    );
    return screen.getByTestId('phrase');
  };

  it('остаётся текстом, даже если похоже на разметку или на вставку', () => {
    const at = phrase({ sender: { name: '<b>{{name}}</b>' }, name: { name: 'Вадим' } });
    expect(at).toHaveTextContent('<b>{{name}}</b> шифрует для Вадим');
    expect(at.querySelectorAll('bdi')).toHaveLength(2);
  });

  it('стоит отдельным предметом: в нём только имя, целиком — в подсказке, слова интерфейса — снаружи', () => {
    const long = 'Имя, которое само похоже на целую фразу интерфейса';
    const at = phrase({ sender: { name: long, marked: true }, name: { name: 'Вадим' } });
    const [sender, name] = at.querySelectorAll('.named-phrase > bdi.peer-name');
    expect(sender!.textContent).toBe(long);
    expect(sender).toHaveAttribute('title', `${long}\nИмя сообщил сервер: участник его ещё не подтвердил`);
    expect(name).toHaveAttribute('title', 'Вадим');
    const own = [...at.querySelector('.named-phrase')!.childNodes].filter(
      (node) => node.nodeName === '#text',
    );
    expect(own.map((node) => node.textContent).join('')).toBe(' шифрует для ');
  });
});
