import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLanguage, type Language } from '../../i18n';
import type { HubFriend, HubPlace, TelegramHub } from '../api';
import { Friends } from './Friends';

/*
  «Друзья» хаба (шаг 5, задача 8): люди, с которыми человек был во встречах бесед. Кто сейчас во встрече моей беседы
  (и не «Невидимка» — их служба уже не называет) — первым, со строкой «где» и кнопкой «Зайти». Вид без запросов.
*/
const place = (id: string, extra: Partial<HubPlace> = {}): HubPlace => ({
  id,
  chatTitle: 'Игры по вечерам',
  topicName: 'DOTA',
  topic: true,
  picture: null,
  emoji: null,
  color: null,
  meeting: true,
  openedAt: null,
  ...extra,
});
const friend = (
  id: string,
  name: string,
  at: string | null = null,
  avatar: string | null = null,
): HubFriend => ({
  id,
  name,
  avatar,
  place: at,
});
const hub = (extra: Partial<TelegramHub> = {}): TelegramHub => ({
  live: [],
  places: [],
  friends: [],
  ...extra,
});

function mount(data: TelegramHub) {
  const onOpenPlace = vi.fn();
  const onHome = vi.fn();
  const view = render(<Friends hub={data} onOpenPlace={onOpenPlace} onHome={onHome} />);
  return { onOpenPlace, onHome, view };
}

afterEach(cleanup);

describe('«Друзья»', () => {
  it('друг во встрече темы — «в DOTA · Игры по вечерам» и «Зайти» с aria-label «Зайти к Маша»; нажатие — onOpenPlace', () => {
    const { onOpenPlace } = mount(
      hub({ places: [place('pDota')], friends: [friend('f1', 'Маша', 'pDota')] }),
    );
    const row = screen.getByRole('listitem');
    expect(within(row).getByText('Маша')).toBeVisible();
    expect(within(row).getByText('в DOTA · Игры по вечерам')).toBeVisible();
    const join = within(row).getByRole('button', { name: 'Зайти к Маша' });
    expect(join).toHaveTextContent('Зайти');
    fireEvent.click(join);
    expect(onOpenPlace).toHaveBeenCalledWith('pDota');
  });

  it('друг во встрече беседы — «в Север»', () => {
    mount(
      hub({
        places: [place('pNorth', { chatTitle: 'Север', topicName: null, topic: false })],
        friends: [friend('f1', 'Олег', 'pNorth')],
      }),
    );
    expect(screen.getByText('в Север')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Зайти к Олег' })).toBeVisible();
  });

  it('друг во встрече темы без имени — «в Тема · беседа»', () => {
    mount(hub({ places: [place('pTopic', { topicName: null })], friends: [friend('f1', 'Аня', 'pTopic')] }));
    expect(screen.getByText('в Тема · Игры по вечерам')).toBeVisible();
  });

  it('друг без места — без второй строки и без кнопки', () => {
    mount(hub({ friends: [friend('f1', 'Олег')] }));
    const row = screen.getByRole('listitem');
    expect(row).toHaveTextContent(/^ООлег$/);
    expect(within(row).queryByRole('button')).toBeNull();
    expect(row.querySelector('.tg-hub__row-chat')).toBeNull();
  });

  it('место друга не среди мест хаба — как без места: ни «где», ни «Зайти»', () => {
    mount(hub({ friends: [friend('f1', 'Олег', 'pUnknown')] }));
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/^в /)).toBeNull();
  });

  it('лицо друга — картинка службы по адресу, без картинки — буква', () => {
    const photo = `/api/v1/telegram/media/${'M'.repeat(22)}`;
    mount(hub({ friends: [friend('f1', 'Маша', null, photo), friend('f2', 'Олег')] }));
    const [masha, oleg] = screen.getAllByRole('listitem');
    expect(masha!.querySelector('img')).toHaveAttribute('src', photo);
    expect(oleg!.querySelector('img')).toBeNull();
    expect(oleg!.querySelector('.avatar')).toHaveTextContent('О');
  });

  it('заголовки «Сейчас во встречах» и «Все» — только когда есть обе части; сначала те, кто во встречах', () => {
    mount(
      hub({
        places: [place('pDota')],
        // Порядок службы — сначала с местом; вид держит его и без этого.
        friends: [friend('f1', 'Олег'), friend('f2', 'Маша', 'pDota'), friend('f3', 'Аня')],
      }),
    );
    const now = screen.getByRole('region', { name: 'Сейчас во встречах' });
    const all = screen.getByRole('region', { name: 'Все' });
    expect(
      within(now)
        .getAllByRole('listitem')
        .map((row) => row.querySelector('.tg-hub__row-name')!.textContent),
    ).toEqual(['Маша']);
    expect(
      within(all)
        .getAllByRole('listitem')
        .map((row) => row.querySelector('.tg-hub__row-name')!.textContent),
    ).toEqual(['Олег', 'Аня']);
    expect(now.compareDocumentPosition(all) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['все во встречах', [friend('f1', 'Маша', 'pDota'), friend('f2', 'Олег', 'pDota')]],
    ['никого во встречах', [friend('f1', 'Маша'), friend('f2', 'Олег')]],
  ])('%s — одна часть, без заголовков', (_name, friends) => {
    mount(hub({ places: [place('pDota')], friends }));
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('друзей нет — «Друзей пока нет» и пояснение; «К беседам» зовёт onHome', () => {
    const { onHome, onOpenPlace } = mount(
      hub({ places: [place('pDota', { openedAt: '2026-12-12T18:03:11Z' })] }),
    );
    expect(screen.getByRole('heading', { name: 'Друзей пока нет' })).toBeVisible();
    expect(screen.getByText('Здесь появятся люди, с которыми вы были во встречах бесед.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'К беседам' }));
    expect(onHome).toHaveBeenCalledTimes(1);
    expect(onOpenPlace).not.toHaveBeenCalled();
  });

  it('номер друга в разметку не попадает — он только ключ списка', () => {
    const { view } = mount(
      hub({ places: [place('pDota')], friends: [friend('fffffffffffffff1', 'Маша', 'pDota')] }),
    );
    expect(view.container.innerHTML).not.toContain('fffffffffffffff1');
    expect(view.container.innerHTML).not.toContain('pDota');
  });
});

/*
  WCAG 2.5.3 (итоговая проверка шага 5): видимая подпись «Зайти» входит в доступное имя кнопки на каждом из восьми
  языков — голосовое управление называет то, что видит (it «Partecipa», pt-BR «Entrar» прежде не входили).
*/
describe.each(['ru', 'en', 'es', 'fr', 'it', 'zh-Hans', 'de', 'pt-BR'] as Language[])(
  '«Зайти» на языке %s',
  (language) => {
    beforeEach(async () => {
      await act(() => applyLanguage(language));
    }, 60_000);
    afterAll(async () => {
      await act(() => applyLanguage('ru'));
    });

    it('видимая подпись кнопки — в её доступном имени, имя друга — тоже', () => {
      mount(hub({ places: [place('pDota')], friends: [friend('f1', 'Маша', 'pDota')] }));
      const join = within(screen.getByRole('listitem')).getByRole('button');
      const visible = (join.textContent ?? '').replace(/\s+/g, ' ').trim();
      const name = join.getAttribute('aria-label') ?? '';
      expect(visible.length).toBeGreaterThan(0);
      expect(name.toLocaleLowerCase(), name).toContain(visible.toLocaleLowerCase());
      expect(name).toContain('Маша');
    });
  },
);
