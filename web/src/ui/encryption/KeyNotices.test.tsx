import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EncryptionState } from '../../core/meeting-encryption';
import type { Meeting } from '../../core/meeting';
import { Store } from '../../core/store';
import { PHONE_QUERY } from '../kit';
import { deskOf } from './desk';
import { KeyNotices } from './KeyNotices';
import { encryptionState as state, tilesOf } from './testing';
import { WaitingForKeys } from './WaitingForKeys';

vi.mock('../../core/sounds', () => ({ signal: vi.fn() }));
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const names = ['Мама', 'Дима', 'Олег', 'Яна'];
/** Просящиеся; у каждого теста свои строки: «не впускать» помнится страницей. */
const guests = (test: string, count = 1) => {
  const ids = names.slice(0, count).map((_, at) => `${test}-${at}`);
  return {
    ids,
    peers: Object.fromEntries(ids.map((id, at) => [id, { name: names[at]!, linked: false }])),
    view: { ask: ids, tiles: tilesOf(Object.fromEntries(ids.map((id) => [id, 'waiting']))) },
  };
};
const open = (value: EncryptionState | null, silent = false) => {
  const ids = value?.view?.tiles.map(({ member }) => member) ?? [];
  const meeting = {
    encryption: new Store(value),
    snapshot: new Store({ participants: ids.map((id) => ({ id, name: `${id} с сервера` })) }),
  } as unknown as Meeting;
  const onPeople = vi.fn();
  const at = (quiet: boolean) => <KeyNotices meeting={meeting} silent={quiet} onPeople={onPeople} />;
  const view = render(at(silent));
  return {
    meeting,
    onPeople,
    view,
    set: (next: EncryptionState) => act(() => meeting.encryption.set(next)),
    silence: (quiet: boolean) => view.rerender(at(quiet)),
  };
};
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const card = (name: RegExp) => screen.getByRole('group', { name });

describe('вопрос у двери', () => {
  it('открытая встреча и встреча, где никто не просится, — на сцене ничего', () => {
    const { view } = open(null);
    expect(view.container).toBeEmptyDOMElement();
    cleanup();
    open(state());
    wait(5000);
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(/^$/);
  });

  it('устройству с секретом — «назвался»: имя из карточки, в изоляции направления', () => {
    const { peers, view } = guests('linked');
    open(state({ peers, view }));
    const question = card(/^Гость назвался „Мама“$/);
    expect(question).toHaveTextContent(
      'Вошёл по коду и не проверен. Пока его не впустят, он не слышит и не видит встречу.',
    );
    expect(question.querySelector('bdi')).toHaveTextContent(/^Мама$/);
    // Картинку называет сервер — здесь только буква имени.
    expect(question.querySelector('img')).toBeNull();
    expect(question.querySelector('.avatar')).toHaveTextContent('М');
  });

  it('устройству без секрета — другие слова: проверить оно не может никого', () => {
    const { peers, view } = guests('plain');
    open(state({ hasLink: false, peers, view }));
    expect(card(/^„Мама“ просится во встречу$/)).toHaveTextContent(
      'Проверить участников ваше устройство не может. Впустите, если ждёте этого человека.',
    );
  });

  it('«Впустить» занята до ответа, через пять секунд — «Не получилось впустить» и можно ещё раз', () => {
    const { peers, view, ids } = guests('admit');
    const approve = vi.fn();
    open(state({ approve, peers, view }));
    wait(600);
    fireEvent.click(within(card(/Мама/)).getByRole('button', { name: 'Впустить Мама' }));
    expect(approve.mock.calls).toEqual([[ids[0]]]);
    expect(within(card(/Мама/)).getByRole('button', { name: 'Впускаем…' })).toBeDisabled();
    wait(5000);
    expect(within(card(/Мама/)).getByRole('alert')).toHaveTextContent('Не получилось впустить');
    expect(within(card(/Мама/)).getByRole('button', { name: 'Впустить Мама' })).toBeEnabled();
  });

  it('впустили — карточка уходит, успех слышит только диктор', () => {
    const { peers, view, ids } = guests('done');
    const { set } = open(state({ peers, view }));
    wait(600);
    fireEvent.click(screen.getByRole('button', { name: 'Впустить Мама' }));
    set(state({ peers, view: { rcp: ids, tiles: tilesOf({ [ids[0]!]: 'ok' }) } }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Мама во встрече');
  });

  it('«Не впускать» убирает карточку и не возвращает её, ключа при этом не касаясь', () => {
    const { peers, view } = guests('deny', 2);
    const approve = vi.fn();
    const { set } = open(state({ approve, peers, view }));
    wait(600);
    fireEvent.click(within(card(/Мама/)).getByRole('button', { name: 'Не впускать' }));
    expect(screen.queryByRole('group', { name: /Мама/ })).toBeNull();
    set(state({ approve, peers, view: { ...view } }));
    expect(screen.queryByRole('group', { name: /Мама/ })).toBeNull();
    expect(card(/Дима/)).toBeInTheDocument();
    expect(approve).not.toHaveBeenCalled();
  });

  describe('нажатие, предназначенное одному, другого не впускает', () => {
    const buttons = (name: RegExp) =>
      ['Впустить', 'Не впускать'].map((label) =>
        within(card(name)).getByRole('button', { name: new RegExp(`^${label}`) }),
      );
    const press = (name: RegExp) => buttons(name).forEach((button) => fireEvent.click(button));

    it('первая карточка ушла — вставшая на её место нажатий не слушает, пока не отстоит своё', () => {
      const { peers, view, ids } = guests('steady', 2);
      const approve = vi.fn();
      const { set } = open(state({ approve, peers, view }));
      wait(600);
      set(state({ approve, peers, view: { ...view, ask: ids.slice(1) } }));
      for (const button of buttons(/Дима/)) {
        expect(button).toHaveAttribute('aria-disabled', 'true');
        // Не `disabled`: фокус с такой кнопки прыгнул бы.
        expect(button).toBeEnabled();
      }
      press(/Дима/);
      wait(599);
      press(/Дима/);
      expect(approve).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Впускаем…' })).toBeNull();
      wait(1);
      const [admit] = buttons(/Дима/);
      expect(admit).not.toHaveAttribute('aria-disabled');
      fireEvent.click(admit!);
      expect(approve.mock.calls).toEqual([[ids[1]]]);
    });

    it('только что появившаяся карточка — тоже', () => {
      const { peers, view } = guests('fresh');
      const approve = vi.fn();
      const { set } = open(state());
      wait(5000);
      set(state({ approve, peers, view }));
      press(/Мама/);
      expect(approve).not.toHaveBeenCalled();
      expect(card(/Мама/)).toBeInTheDocument();
    });

    it('место — это высота на экране: плашка сверху ушла, карточка с тем же номером поднялась', () => {
      const top = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.previousElementSibling ? 100 : 0;
      });
      const { peers, view } = guests('banner');
      const approve = vi.fn();
      const { set } = open(state({ approve, peers, view: { ...view, overflow: true } }));
      wait(600);
      expect(buttons(/Мама/)[0]).not.toHaveAttribute('aria-disabled');
      set(state({ approve, peers, view }));
      press(/Мама/);
      expect(approve).not.toHaveBeenCalled();
      wait(600);
      fireEvent.click(buttons(/Мама/)[0]!);
      expect(approve).toHaveBeenCalledTimes(1);
      top.mockRestore();
    });

    it('«Вы ещё здесь?» стояло на том же месте — после ответа карточка появляется заново', () => {
      const { peers, view } = guests('presence');
      const approve = vi.fn();
      const { meeting } = open(state({ approve, peers, view }));
      const ask = (presenceBy: number | null) =>
        act(() =>
          meeting.snapshot.update((now) => ({ ...now, you: { ...now.you, presenceBy } }) as typeof now),
        );
      wait(600);
      ask(1);
      expect(screen.queryByRole('group')).toBeNull();
      wait(5000);
      ask(null);
      press(/Мама/);
      expect(approve).not.toHaveBeenCalled();
    });
  });

  it('не больше двух карточек, остальные — строкой, она ведёт к участникам', () => {
    const { peers, view } = guests('many', 4);
    const { onPeople } = open(state({ peers, view }));
    expect(screen.getAllByRole('group')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Ещё просятся: 2' }));
    expect(onPeople).toHaveBeenCalledTimes(1);
  });

  it('в узком окне — одна карточка: две закрыли бы всю сцену; окно расширили — снова две', () => {
    let narrow = true;
    const notify = new Set<() => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: narrow && query === PHONE_QUERY,
      addEventListener: (_: string, listener: () => void) => notify.add(listener),
      removeEventListener: (_: string, listener: () => void) => notify.delete(listener),
    }));
    const { peers, view } = guests('narrow', 3);
    open(state({ peers, view }));
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Ещё просятся: 2' })).toBeInTheDocument();
    narrow = false;
    act(() => notify.forEach((changed) => changed()));
    expect(screen.getAllByRole('group')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Ещё просятся: 1' })).toBeInTheDocument();
  });

  it('появление объявляется, а фокус остаётся, где был', () => {
    const { peers, view } = guests('focus');
    const { set } = open(state());
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    set(state({ peers, view }));
    expect(card(/Мама/)).toBeInTheDocument();
    expect(field).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Мама просится войти по коду');
    field.remove();
  });

  it('устройство без секрета «по коду» не говорит: этого оно не знает', () => {
    const { peers, view } = guests('plain-said');
    open(state({ hasLink: false, peers, view }));
    expect(screen.getByRole('status')).toHaveTextContent(/^Мама просится во встречу$/);
  });

  it('объявлен каждый и по одному разу: двое разом — оба, тёзка — тоже', () => {
    const { peers, view, ids } = guests('said', 3);
    const same = { ...peers, [ids[2]!]: peers[ids[0]!]! };
    const { set } = open(state({ peers: same, view: { ...view, ask: ids.slice(0, 2) } }));
    const region = screen.getByRole('status');
    const said = () => [...region.children].map((line) => line.textContent);
    // Не целиком заново, а только прибавившееся.
    expect(region).toHaveAttribute('aria-atomic', 'false');
    expect(said()).toEqual(['Мама просится войти по коду', 'Дима просится войти по коду']);
    const [first, second] = region.children;
    set(state({ peers: same, view }));
    expect(said()).toHaveLength(3);
    expect(said()[2]).toBe('Мама просится войти по коду');
    expect([region.children[0], region.children[1]]).toEqual([first, second]);
  });

  it('меня самого не впустили: о вошедших раньше не спрашивает, о вошедших позже — да', () => {
    const { peers, view, ids } = guests('elders', 2);
    open(state({ hasLink: false, elders: new Set([ids[0]!]), peers, view: { ...view, overall: 'waiting' } }));
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(card(/Дима/)).toBeInTheDocument();
  });

  it('связь восстанавливается — молчит: ключи без связи не чинятся', () => {
    const { peers, view } = guests('silent');
    const { silence } = open(state({ peers, view: { ...view, overflow: true } }), true);
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.queryByText('Нужно переподключиться')).toBeNull();
    silence(false);
    expect(card(/Мама/)).toBeInTheDocument();
    expect(screen.getByText('Нужно переподключиться')).toBeInTheDocument();
  });
});

describe('плашки о ключах', () => {
  const anna = { anna: { name: 'Аня', linked: true } };

  it('скрытый получатель: пять секунд тишины, потом тревога; «Подробнее» открывает панель', () => {
    const { meeting } = open(
      state({
        peers: anna,
        view: {
          tiles: tilesOf({ anna: 'ok' }),
          warnings: [{ sender: 'anna', hid: 'h', name: null, reason: 'unknown' }],
        },
      }),
    );
    wait(4999);
    expect(screen.queryByRole('alert')).toBeNull();
    wait(1);
    const alarm = screen.getByRole('alert');
    expect(alarm).toHaveTextContent('У участника Аня есть получатель, которого вы не видите');
    expect(alarm).toHaveTextContent(
      'Его звук и видео на вашем устройстве приостановлены, пока списки не сойдутся.',
    );
    expect(
      within(alarm)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Подробнее']);
    fireEvent.click(within(alarm).getByRole('button'));
    expect(deskOf(meeting.encryption).panel.get()).toBe(true);
  });

  it('получатель только что вышел: спокойные слова без тревоги; минута прошла — прежние, тревогой', () => {
    const left = { sender: 'anna', hid: 'h', name: 'Вера', reason: 'departed' } as const;
    const { set, meeting } = open(state({ peers: anna, view: { warnings: [{ ...left, recent: true }] } }));
    wait(5000);
    expect(screen.queryByRole('alert')).toBeNull();
    const text =
      'Вера больше не во встрече, а новых ключей от Аня ещё нет. Звук и видео вернутся, когда они придут.';
    const calm = document.querySelector<HTMLElement>('.recovery-banner')!;
    expect(calm).toHaveTextContent('Ждём новые ключи от Аня');
    expect(calm).toHaveAttribute('role', 'status');
    expect(calm).toHaveTextContent(text);
    // Имена задают люди: каждое — на своей подложке.
    expect([...calm.querySelectorAll('bdi')].map((name) => name.textContent)).toEqual(['Аня', 'Вера', 'Аня']);
    fireEvent.click(within(calm).getByRole('button', { name: 'Подробнее' }));
    expect(deskOf(meeting.encryption).panel.get()).toBe(true);
    set(state({ peers: anna, view: { warnings: [left] } }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'У участника Аня есть получатель, которого вы не видите',
    );
    expect(document.querySelectorAll('.recovery-banner')).toHaveLength(1);
  });

  it('автоматический возврат — без кнопок и без тревоги', () => {
    open(state({ phase: 'rejoining' }));
    expect(screen.getByText('Обновляем ключи шифрования…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([
    ['ключа нет', { overall: 'no-key' as const }, 'Нет ключа шифрования'],
    ['участников сменилось слишком много', { overflow: true }, 'Нужно переподключиться'],
  ])('%s: единственный выход — «Переподключиться»', (_name, view, title) => {
    const rejoin = vi.fn();
    open(state({ rejoin, view }));
    expect(screen.getByText(title)).toBeInTheDocument();
    // Продолжить без шифрования не предлагается нигде.
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(['Переподключиться']);
    fireEvent.click(buttons[0]!);
    expect(rejoin).toHaveBeenCalledTimes(1);
  });

  it('все, от кого нет ключа, по снимку переподключаются — ни плашки, ни кнопки; вернулся один — плашка', () => {
    const ids = { anna: 'no-key', boris: 'no-key' } as const;
    const { meeting } = open(state({ view: { overall: 'no-key', tiles: tilesOf(ids) } }));
    const are = (status: string) => {
      const participants = Object.keys(ids).map((id) => ({ id, name: id, status }));
      act(() => meeting.snapshot.set({ participants } as unknown as ReturnType<typeof meeting.snapshot.get>));
    };
    expect(screen.getByRole('alert')).toBeInTheDocument();
    are('RECOVERING');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    are('CONNECTED');
    expect(screen.getByRole('alert')).toHaveTextContent('Нет ключа шифрования');
  });

  it('вошёл по коду, а во встрече никого — одна спокойная строка после тишины входа', () => {
    open(state({ hasLink: false, view: { overall: 'waiting' } }));
    const line = 'Вы вошли по коду: тех, кто придёт, нужно будет впускать';
    expect(screen.queryByText(line)).toBeNull();
    wait(1500);
    expect(screen.getByText(line)).toBeInTheDocument();
  });
});

describe('экран ожидания', () => {
  const scene = <p>сцена</p>;
  const show = (value: EncryptionState | null) =>
    render(<WaitingForKeys meeting={{ encryption: new Store(value) }}>{scene}</WaitingForKeys>);

  it('меня не впустили — вместо сцены', () => {
    show(state({ hasLink: false, view: { overall: 'waiting', tiles: tilesOf({ anna: 'waiting' }) } }));
    expect(screen.getByRole('heading', { name: 'Ждём, пока вас впустят' })).toBeInTheDocument();
    expect(screen.getByText(/Впустить вас может любой участник/)).toBeInTheDocument();
    expect(screen.queryByText('сцена')).toBeNull();
  });

  it('ключа моей отправки нет ни у кого — так и сказано; хоть у кого-то есть — строки нет', () => {
    const waiting = (rcp: string[]) =>
      state({ hasLink: false, view: { overall: 'waiting', rcp, tiles: tilesOf({ anna: 'waiting' }) } });
    const encryption = new Store<EncryptionState | null>(waiting([]));
    render(<WaitingForKeys meeting={{ encryption }}>{scene}</WaitingForKeys>);
    expect(screen.getByText('Вас пока никто не слышит и не видит')).toBeInTheDocument();
    act(() => encryption.set(waiting(['dima'])));
    expect(screen.queryByText('Вас пока никто не слышит и не видит')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Ждём, пока вас впустят' })).toBeInTheDocument();
  });

  it.each([
    ['открытая встреча', null],
    ['ключи есть', state()],
    ['вошёл по коду в пустую встречу', state({ hasLink: false, view: { overall: 'waiting' } })],
    [
      'беседа Telegram',
      state({
        hasLink: false,
        telegram: true,
        view: { overall: 'waiting', tiles: tilesOf({ anna: 'waiting' }) },
      }),
    ],
  ])('%s — сцена как всегда', (_name, value) => {
    show(value);
    expect(screen.getByText('сцена')).toBeInTheDocument();
  });
});
