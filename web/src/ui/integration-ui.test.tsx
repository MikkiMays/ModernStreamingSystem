import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { MusicState, MusicTrack, PlatformTrack } from '../core/services';
import { IntegrationShelf } from './IntegrationShelf';
import { MusicQueue } from './MusicQueue';
import { MusicSearch, type MusicSearchAbilities } from './MusicSearch';

afterEach(cleanup);

const song = (id: string, patch: Partial<MusicTrack> = {}): MusicTrack => ({
  id,
  title: `Трек ${id}`,
  artist: 'Исполнитель',
  duration: 200,
  addedBy: 'Гость',
  source: 'youtube',
  cover: null,
  ...patch,
});

const music = (queue: MusicTrack[]): MusicState => ({
  roomId: 'room',
  enabled: true,
  paused: false,
  position: 0,
  revision: 3,
  status: 'playing',
  error: null,
  participantId: 'bot',
  repeat: false,
  queue,
});

describe('витрина', () => {
  it('готовые группы — кнопки, «Скоро» — не кнопки, Telegram — последним', () => {
    const onOpen = vi.fn();
    render(<IntegrationShelf onOpen={onOpen} />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.querySelector('b')?.textContent)).toEqual([
      'Игры',
      'Кинозал',
      'Музыка',
      'Доска рисования',
    ]);
    for (const name of ['Сцена стендап', 'Telegram'])
      expect(screen.getByText(name).closest('button')).toBeNull();
    expect(screen.getAllByText('Скоро')).toHaveLength(1);
    expect(screen.queryByText('Любая игра')).toBeNull();
    const items = screen.getAllByRole('listitem').map((li) => li.querySelector('b')?.textContent);
    expect(items.at(-1)).toBe('Telegram');
    fireEvent.click(screen.getByText('Музыка'));
    expect(onOpen).toHaveBeenCalledWith('music');
    // Доска (R159) — готовая карточка: открывает её на сцене.
    fireEvent.click(screen.getByText('Доска рисования'));
    expect(onOpen).toHaveBeenCalledWith('board');
  });

  it('Telegram без права привязать — строка о том, кто подключает: ни кнопки, ни «Скоро»', () => {
    render(<IntegrationShelf onOpen={() => {}} facts={{ telegram: 'Подключает создатель встречи' }} />);
    const telegram = screen.getByText('Telegram').closest('li')!;
    expect(telegram).toHaveTextContent('Подключает создатель встречи');
    expect(within(telegram).queryByText('Скоро')).toBeNull();
    expect(within(telegram).queryByRole('button')).toBeNull();
    expect(screen.getByRole('list', { name: 'Связь с беседой' })).toContainElement(telegram);
  });

  it('Telegram готов (opens) — кнопка за чертой, цветом Telegram и со своей строкой; ведёт в панель', () => {
    const onOpen = vi.fn();
    render(
      <IntegrationShelf
        onOpen={onOpen}
        opens={{ telegram: true }}
        hints={{ telegram: 'Привязать встречу к беседе' }}
      />,
    );
    const apart = screen.getByRole('list', { name: 'Связь с беседой' });
    const card = within(apart).getByRole('button', { name: /^Telegram/ });
    expect(card).toHaveTextContent('Привязать встречу к беседе');
    expect(within(apart).queryByText('Скоро')).toBeNull();
    // Остальные «Скоро» — как были.
    expect(screen.getAllByText('Скоро')).toHaveLength(1);
    fireEvent.click(card);
    expect(onOpen).toHaveBeenCalledWith('telegram');
  });

  it('занятую соседом группу не открыть, и видно, кем занята', () => {
    render(
      <IntegrationShelf onOpen={() => {}} blockedBy={{ music: 'Кинозал' }} live={{ cinema: 'Идёт показ' }} />,
    );
    expect(screen.getByText('Музыка').closest('button')).toBeDisabled();
    expect(screen.getByText('Сейчас активна другая интеграция — Кинозал')).toBeInTheDocument();
    expect(screen.getByText('Кинозал').closest('button')).toHaveAttribute('data-active', 'true');
  });
});

describe('очередь', () => {
  const state = music([song('a'), song('b'), song('c'), song('d')]);

  it('играющий трек не повторяется в «Далее», у остальных — ручка', () => {
    render(
      <MusicQueue
        state={state}
        canUse
        onClear={() => {}}
        onPromote={() => {}}
        onRemove={() => {}}
        onMove={() => {}}
      />,
    );
    expect(screen.queryByText('Трек a')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Переставить:/ })).toHaveLength(3);
  });

  it('стрелки на ручке переставляют на одно место, но не выше играющего', () => {
    const onMove = vi.fn();
    render(
      <MusicQueue
        state={state}
        canUse
        onClear={() => {}}
        onPromote={() => {}}
        onRemove={() => {}}
        onMove={onMove}
      />,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Переставить: Трек d' }), { key: 'ArrowUp' });
    expect(onMove).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'd' }),
      2,
      expect.objectContaining({ queue: [state.queue[0], state.queue[1], state.queue[3], state.queue[2]] }),
    );
    onMove.mockClear();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Переставить: Трек b' }), { key: 'ArrowUp' });
    expect(onMove).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Переставить: Трек b' }), { key: 'ArrowDown' });
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), 2, expect.anything());
  });

  it('после играющего пусто — секции «Далее» нет вовсе (R42)', () => {
    render(
      <MusicQueue
        state={music([song('a')])}
        canUse
        onClear={() => {}}
        onPromote={() => {}}
        onRemove={() => {}}
        onMove={() => {}}
      />,
    );
    expect(screen.queryByRole('region', { name: 'Музыкальная очередь' })).toBeNull();
    expect(screen.queryByText(/Дальше пусто/)).toBeNull();
  });

  it('без права — ручки выключены', () => {
    render(
      <MusicQueue
        state={state}
        canUse={false}
        onClear={() => {}}
        onPromote={() => {}}
        onRemove={() => {}}
        onMove={() => {}}
      />,
    );
    for (const handle of screen.getAllByRole('button', { name: /^Переставить:/ }))
      expect(handle).toBeDisabled();
  });
});

describe('поле площадки (T59)', () => {
  const found = (
    source: PlatformTrack['source'],
    title: string,
    patch: Partial<PlatformTrack> = {},
  ): PlatformTrack => ({
    url: `https://example.test/${source}/${title}`,
    title,
    artist: 'Исполнитель',
    duration: 180,
    available: true,
    source,
    ...patch,
  });
  const abilities = (patch: Partial<MusicSearchAbilities> = {}): MusicSearchAbilities => ({
    platform: 'youtube',
    offered: ['youtube', 'yandex'],
    canSearch: true,
    searchPlatform: vi.fn(async () => [found('youtube', 'Песня')]),
    addLink: vi.fn(async () => music([song('a'), song('новый', { title: 'Новый трек' })])),
    yandex: null,
    ...patch,
  });
  const type = (value: string) => {
    fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
    fireEvent.submit(screen.getByRole('search'));
  };

  it('название ищется только на выбранной площадке', async () => {
    const yandex = { connected: true, search: vi.fn(async () => []), add: vi.fn() };
    const can = abilities({ yandex });
    render(<MusicSearch abilities={can} onAdded={() => {}} />);
    expect(screen.getByLabelText('Найти на YouTube или вставить ссылку')).toBeInTheDocument();
    type('песня');
    expect(await screen.findByText('Песня')).toBeInTheDocument();
    expect(can.searchPlatform).toHaveBeenCalledTimes(1);
    expect(can.searchPlatform).toHaveBeenCalledWith('youtube', 'песня');
    expect(yandex.search).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: 'Найдено: YouTube' })).toBeInTheDocument();
  });

  it('видно пять найденных, остальные — по «Показать ещё»; больше десяти не бывает', async () => {
    const can = abilities({
      searchPlatform: vi.fn(async () => Array.from({ length: 14 }, (_, i) => found('youtube', `Песня ${i}`))),
    });
    render(<MusicSearch abilities={can} onAdded={() => {}} />);
    type('песня');
    await screen.findByText('Песня 0');
    expect(screen.getAllByRole('button', { name: /^Добавить в очередь/ })).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё 5' }));
    expect(screen.getAllByRole('button', { name: /^Добавить в очередь/ })).toHaveLength(10);
    expect(screen.queryByRole('button', { name: /^Показать ещё/ })).toBeNull();
  });

  it('у каждого найденного — картинка; нет её или не загрузилась — знак музыки на том же месте', async () => {
    const can = abilities({
      searchPlatform: vi.fn(async () => [
        found('youtube', 'С картинкой', { thumbnail: '/api/v1/services/music/art?u=1' }),
        found('youtube', 'Без картинки', { thumbnail: null }),
      ]),
    });
    render(<MusicSearch abilities={can} onAdded={() => {}} />);
    type('песня');
    const cover = (title: string) => screen.getByText(title).closest('li')!.querySelector('.music-cover')!;
    await screen.findByText('С картинкой');
    const image = cover('С картинкой').querySelector('img')!;
    expect(image).toHaveAttribute('src', '/api/v1/services/music/art?u=1');
    expect(cover('Без картинки').querySelector('svg')).not.toBeNull();
    fireEvent.error(image);
    expect(cover('С картинкой').querySelector('img')).toBeNull();
    expect(cover('С картинкой').querySelector('svg')).not.toBeNull();
  });

  it('нажатие по строке добавляет трек, и строка это помнит', async () => {
    const can = abilities();
    const onAdded = vi.fn();
    render(<MusicSearch abilities={can} onAdded={onAdded} />);
    type('песня');
    const row = await screen.findByRole('button', { name: /^Добавить в очередь/ });
    await act(async () => {
      fireEvent.click(screen.getByText('Песня'));
    });
    expect(can.addLink).toHaveBeenCalledWith('https://example.test/youtube/Песня');
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(row.querySelector('[data-done]')).not.toBeNull();
  });

  it('ролик длиннее часа помечен «Не добавить» сразу в выдаче, а не «+» (R116)', async () => {
    // Предел — у службы (`media.LONGEST`): она ставит `available: false`, а выдача говорит это до нажатия.
    const can = abilities({
      searchPlatform: vi.fn(async () => [
        found('youtube', 'Песня'),
        found('youtube', 'Микс', { duration: 3725, available: false }),
      ]),
    });
    render(<MusicSearch abilities={can} onAdded={() => {}} />);
    type('микс');
    const row = (await screen.findByText('Микс')).closest('li')!;
    expect(within(row).getByText('Не добавить')).toBeInTheDocument();
    expect(within(row).getByText(/62:05/)).toBeInTheDocument();
    expect(within(row).queryByRole('button')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Добавить в очередь/ })).toHaveLength(1);
  });

  it('ссылка своей площадки уходит сразу в очередь', async () => {
    const can = abilities();
    const onAdded = vi.fn();
    render(<MusicSearch abilities={can} onAdded={onAdded} />);
    await act(async () => type('https://youtu.be/dQw4w9WgXcQ'));
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(can.addLink).toHaveBeenCalledWith('https://youtu.be/dQw4w9WgXcQ');
    expect(can.searchPlatform).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Добавлено: Новый трек');
  });

  it('пока ссылка скачивается, второй Enter её не повторяет', async () => {
    let finish: (state: MusicState) => void = () => {};
    const can = abilities({
      addLink: vi.fn(() => new Promise<MusicState>((resolve) => (finish = resolve))),
    });
    render(<MusicSearch abilities={can} onAdded={() => {}} />);
    await act(async () => type('https://youtu.be/dQw4w9WgXcQ'));
    await act(async () => {
      fireEvent.submit(screen.getByRole('search'));
    });
    expect(can.addLink).toHaveBeenCalledTimes(1);
    await act(async () => finish(music([song('a'), song('b')])));
  });

  it('ссылка другой площадки здесь не добавляется — «Перейти» несёт её туда', () => {
    const can = abilities();
    const onSwitch = vi.fn();
    render(<MusicSearch abilities={can} onAdded={() => {}} onSwitch={onSwitch} />);
    type('https://music.yandex.ru/album/1/track/2');
    expect(can.addLink).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Это ссылка Яндекс Музыка');
    fireEvent.click(screen.getByRole('button', { name: 'Перейти: Яндекс Музыка' }));
    expect(onSwitch).toHaveBeenCalledWith('yandex', 'https://music.yandex.ru/album/1/track/2');
  });

  it('ссылка площадки, выключенной на сервере, — отказ словами', () => {
    const can = abilities({ offered: ['youtube'] });
    render(<MusicSearch abilities={can} onAdded={() => {}} onSwitch={vi.fn()} />);
    type('https://music.yandex.ru/album/1/track/2');
    expect(screen.getByRole('alert')).toHaveTextContent('Ссылки Яндекс Музыка на этом сервере выключены');
    expect(screen.queryByRole('button', { name: /^Перейти/ })).toBeNull();
  });

  it('чужая ссылка получает ответ без запроса', () => {
    const can = abilities();
    render(<MusicSearch abilities={can} onAdded={() => {}} />);
    type('https://example.com/song.mp3');
    expect(screen.getByRole('alert')).toHaveTextContent('Подойдут YouTube и Яндекс Музыка');
    expect(can.addLink).not.toHaveBeenCalled();
  });

  it('Яндекс: без аккаунта ссылка просит подключить аккаунт, с аккаунтом ищет только он', async () => {
    const offline = abilities({
      platform: 'yandex',
      yandex: { connected: false, search: vi.fn(), add: vi.fn() },
    });
    const { unmount } = render(<MusicSearch abilities={offline} onAdded={() => {}} />);
    type('https://music.yandex.ru/album/1/track/2');
    expect(screen.getByRole('alert')).toHaveTextContent('подключите аккаунт комнаты');
    unmount();

    const yandex = { connected: true, search: vi.fn(async () => []), add: vi.fn() };
    const online = abilities({ platform: 'yandex', yandex });
    render(<MusicSearch abilities={online} onAdded={() => {}} />);
    type('песня');
    expect(await screen.findByText('Ничего не нашлось')).toBeInTheDocument();
    expect(yandex.search).toHaveBeenCalledWith('песня');
    expect(online.searchPlatform).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: 'Найдено: Яндекс Музыка' })).toBeInTheDocument();
  });

  it('ссылка, принесённая с другой площадки, ждёт в поле — добавить одним Enter', () => {
    render(
      <MusicSearch
        abilities={abilities({
          platform: 'yandex',
          yandex: { connected: true, search: vi.fn(async () => []), add: vi.fn() },
        })}
        initialQuery="https://music.yandex.ru/album/1/track/2"
        onAdded={() => {}}
      />,
    );
    const field = screen.getByRole('searchbox');
    expect(field).toHaveValue('https://music.yandex.ru/album/1/track/2');
    expect(field).toHaveFocus();
  });
});
