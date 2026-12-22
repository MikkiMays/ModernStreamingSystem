import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Avatar } from '../../ui/primitives';
import type { HubFace, HubLive, HubPlace, TelegramHub } from '../api';
import { PlaceSign } from '../Place';
import { Home } from './Home';

/*
  «Главная» хаба (шаг 5, задача 8): «где сейчас мои люди и куда зайти». Идущие встречи — столбцом: самая людная —
  плакатом с лицами сидящих в кольце «идёт» и кнопкой «Войти», остальные — строками под ним. Ниже — «Мои беседы»:
  места, где человек открывал Cord, по свежести. `Home` — вид без запросов: данные хаба приходят готовыми (`useHub`,
  Ruling 12), а опрос и его отказы проверяет `Hub.test.tsx`.

  Волна оформления (22.12.2026): первый экран — всегда плакат с маскотом и действием (идёт встреча / «Сейчас тихо» /
  бесед ещё нет), а в строке места, где кто-то сидит, под названием — маленькие лица сидящих.
*/
const media = (letter: string) => `/api/v1/telegram/media/${letter.repeat(22)}`;
const place = (id: string, extra: Partial<HubPlace> = {}): HubPlace => ({
  id,
  chatTitle: 'Игры по вечерам',
  topicName: 'DOTA',
  topic: true,
  picture: null,
  emoji: null,
  color: null,
  meeting: true,
  openedAt: '2026-12-12T18:03:11Z',
  ...extra,
});
const face = (name: string, avatar: string | null = null): HubFace => ({ name, avatar });
const live = (id: string, people: number, faces: HubFace[] = []): HubLive => ({ place: id, people, faces });
const hub = (extra: Partial<TelegramHub> = {}): TelegramHub => ({
  live: [],
  places: [],
  friends: [],
  ...extra,
});

function mount(data: TelegramHub) {
  const onOpenPlace = vi.fn();
  const view = render(<Home hub={data} onOpenPlace={onOpenPlace} />);
  return { onOpenPlace, view };
}

afterEach(() => {
  cleanup();
  // Память неудавшихся картинок — одна на страницу; сеть «вернулась» — следующий тест начинает с чистой.
  act(() => void window.dispatchEvent(new Event('online')));
});

describe('«Главная»: сейчас идут', () => {
  const seven = [face('Маша'), face('Олег'), face('Аня'), face('Пётр'), face('Ира')];

  it('самая людная идущая встреча — плакатом: тема, беседа, до пяти лиц, «+2» при семи, число и «Войти»', () => {
    const { onOpenPlace } = mount(
      hub({
        // Служба шлёт по убыванию числа, но карточка — самая людная и без этого.
        live: [live('pNorth', 2, [face('Лена')]), live('pDota', 7, seven)],
        places: [place('pDota'), place('pNorth', { topicName: 'Север' })],
      }),
    );
    // Заголовок раздела — читалке (глазами «идёт» говорит плакат): он есть, но скрыт классом, а не убран.
    expect(screen.getByRole('heading', { level: 2, name: 'Сейчас идут' })).toHaveClass(
      'tg-hub__title--quiet',
    );
    const card = screen.getByRole('article', { name: 'DOTA' });
    expect(within(card).getByRole('heading', { level: 3, name: 'DOTA' })).toBeVisible();
    expect(within(card).getByText('Игры по вечерам')).toBeVisible();
    // Пять лиц и «+2»: лица названы читалке по имени (картинка — рисунок), число в кружке — «ещё 2».
    expect(within(card).getAllByRole('listitem')).toHaveLength(6);
    for (const name of ['Маша', 'Олег', 'Аня', 'Пётр', 'Ира'])
      expect(within(card).getByText(name)).toBeInTheDocument();
    expect(within(card).getByLabelText('ещё 2')).toHaveTextContent('+2');
    // Сколько людей — словами над названием; точка «идёт» рядом — рисунок.
    expect(within(card).getByText('7 человек во встрече')).toBeVisible();
    expect(card.querySelector('.tg-live-dot')).toHaveAttribute('aria-hidden', 'true');
    // Маскот радуется; он рисунок — читалке о нём не говорится.
    expect(card).toHaveAttribute('data-pose', 'cheer');
    expect(card.querySelector('.tg-poster__mascot')).toHaveAttribute('alt', '');
    expect(card.querySelector('.tg-poster__figure')).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(within(card).getByRole('button', { name: 'Войти' }));
    expect(onOpenPlace).toHaveBeenCalledWith('pDota');
  });

  it('лиц меньше пяти и все названы — без «+N»; лицо с картинкой службы — её адрес, без картинки — буква', () => {
    mount(
      hub({
        live: [live('pDota', 2, [face('Маша', media('M')), face('Олег')])],
        places: [place('pDota')],
      }),
    );
    const card = screen.getByRole('article', { name: 'DOTA' });
    expect(within(card).queryByLabelText(/^ещё/)).toBeNull();
    const [masha, oleg] = within(card).getAllByRole('listitem');
    expect(masha!.querySelector('img')).toHaveAttribute('src', media('M'));
    expect(oleg!.querySelector('img')).toBeNull();
    expect(oleg!.querySelector('.avatar')).toHaveTextContent('О');
    expect(within(card).getByText('2 человека во встрече')).toBeVisible();
  });

  it('вторая идущая — строкой под плакатом: нажатие строки зовёт onOpenPlace', () => {
    const { onOpenPlace } = mount(
      hub({
        live: [live('pDota', 7, seven), live('pNorth', 2, [face('Лена'), face('Вика')])],
        places: [place('pDota'), place('pNorth', { chatTitle: 'Север', topicName: null, topic: false })],
      }),
    );
    expect(screen.getAllByRole('article')).toHaveLength(1);
    const section = screen.getByRole('region', { name: 'Сейчас идут' });
    const row = within(section).getByRole('button', { name: /^Север/ });
    expect(within(row).getByRole('img', { name: '2 человека во встрече' })).toBeVisible();
    fireEvent.click(row);
    expect(onOpenPlace).toHaveBeenCalledWith('pNorth');
  });

  it('идущих нет — раздела «Сейчас идут» нет', () => {
    mount(hub({ places: [place('pDota')] }));
    expect(screen.queryByRole('heading', { name: 'Сейчас идут' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Войти' })).toBeNull();
  });
});

describe('«Главная»: никто не сидит — плакат «Сейчас тихо»', () => {
  it('«Зайти первым» ведёт в беседу со встречей, где человек был последним; беседа названа на плакате', () => {
    const { onOpenPlace } = mount(
      hub({
        places: [
          // Свежее всех, но встречи в ней нет: «Зайти первым» открыл бы «Встречи пока нет».
          place('pNone', { topicName: 'Пустая', meeting: false, openedAt: '2026-12-12T21:00:00Z' }),
          place('pOld', { topicName: 'Старая', openedAt: '2026-12-01T10:00:00Z' }),
          place('pFresh', { topicName: 'Свежая', openedAt: '2026-12-12T20:00:00Z' }),
        ],
      }),
    );
    const poster = screen.getByRole('article', { name: 'Сейчас тихо' });
    expect(within(poster).getByRole('heading', { level: 2, name: 'Сейчас тихо' })).toBeVisible();
    expect(
      within(poster).getByText('Никто не во встрече. Зайдите первым — остальные подтянутся.'),
    ).toBeVisible();
    expect(poster.querySelector('.tg-poster__place')).toHaveTextContent('Свежая');
    expect(poster).toHaveAttribute('data-pose', 'ready');
    fireEvent.click(within(poster).getByRole('button', { name: 'Зайти первым' }));
    expect(onOpenPlace).toHaveBeenCalledWith('pFresh');
  });

  it('ни в одной беседе нет встречи — «Никто не во встрече.» и «Добавить Cord в беседу», если бот назвался', () => {
    const onAddCord = vi.fn();
    const quiet = hub({ places: [place('pNone', { meeting: false })] });
    const view = render(<Home hub={quiet} onOpenPlace={vi.fn()} onAddCord={onAddCord} />);
    const poster = screen.getByRole('article', { name: 'Сейчас тихо' });
    expect(within(poster).getByText('Никто не во встрече.')).toBeVisible();
    expect(within(poster).queryByRole('button', { name: 'Зайти первым' })).toBeNull();
    expect(poster.querySelector('.tg-poster__place')).toBeNull();
    fireEvent.click(within(poster).getByRole('button', { name: 'Добавить Cord в беседу' }));
    expect(onAddCord).toHaveBeenCalledOnce();
    // Каталог службы не ответил — кнопки нет: плакат только говорит.
    view.unmount();
    mount(quiet);
    expect(within(screen.getByRole('article', { name: 'Сейчас тихо' })).queryByRole('button')).toBeNull();
  });

  it('кто-то сидит — плаката «Сейчас тихо» нет', () => {
    mount(hub({ live: [live('pDota', 1, [face('Маша')])], places: [place('pDota')] }));
    expect(screen.queryByRole('article', { name: 'Сейчас тихо' })).toBeNull();
  });
});

/*
  Слово владельца (22.12.2026): «при встречах в чатах, если там кто-то сидит, должны быть маленькие аватарки под этой
  встречей». Лица — под названием и беседой в самой строке; справа остаются точка «идёт» и число.
*/
describe('«Главная»: маленькие лица сидящих в строке беседы', () => {
  const tiny = (row: HTMLElement) =>
    row.querySelector<HTMLElement>('.tg-hub__row-text > .people-faces--tiny');

  it('в «Моих беседах»: где сидят — лица под названием, до пяти и «+N»; где никого — лиц нет', () => {
    const eight = ['Маша', 'Олег', 'Аня', 'Пётр', 'Ира', 'Лев'].map((name) => face(name));
    mount(
      hub({
        live: [live('pBig', 8, eight), live('pSmall', 2, [face('Лена', media('L')), face('Вика')])],
        places: [
          place('pBig', { topicName: 'Людная', openedAt: '2026-12-12T20:00:00Z' }),
          place('pSmall', { topicName: 'Малая', openedAt: '2026-12-12T19:00:00Z' }),
          place('pQuiet', { topicName: 'Тихая', openedAt: '2026-12-12T18:00:00Z' }),
        ],
      }),
    );
    const region = screen.getByRole('region', { name: 'Мои беседы' });
    const big = tiny(within(region).getByRole('button', { name: /Людная/ }))!;
    // Пять лиц из восьми сидящих — и «+3» числом рядом.
    expect(big.querySelectorAll('.people-face:not(.people-face--more)')).toHaveLength(5);
    expect(big.querySelector('.people-face--more')).toHaveTextContent('+3');
    // Лица — рисунок: читалке строка говорит названием и числом людей справа.
    expect(big).toHaveAttribute('aria-hidden', 'true');
    const smallRow = within(region).getByRole('button', { name: /Малая/ });
    const small = tiny(smallRow)!;
    expect(small.querySelectorAll('.people-face')).toHaveLength(2);
    expect(small.querySelector('.people-face--more')).toBeNull();
    expect(small.querySelector('img')).toHaveAttribute('src', media('L'));
    expect(small.querySelectorAll('.avatar')[1]).toHaveTextContent('В');
    // Лица стоят после названия и беседы — третьей строкой.
    expect(small.previousElementSibling).toHaveClass('tg-hub__row-chat');
    expect(within(smallRow).getByRole('img', { name: '2 человека во встрече' })).toHaveTextContent('2');
    expect(tiny(within(region).getByRole('button', { name: /Тихая/ }))).toBeNull();
  });

  it('в строках «Сейчас идут» под плакатом — те же лица', () => {
    mount(
      hub({
        live: [live('pDota', 7, []), live('pNorth', 2, [face('Лена'), face('Вика')])],
        places: [place('pDota'), place('pNorth', { chatTitle: 'Север', topicName: null, topic: false })],
      }),
    );
    const row = within(screen.getByRole('region', { name: 'Сейчас идут' })).getByRole('button', {
      name: /^Север/,
    });
    expect(tiny(row)!.querySelectorAll('.people-face')).toHaveLength(2);
  });

  it('служба лиц не назвала — ряда нет: число справа уже сказало, сколько людей', () => {
    mount(hub({ live: [live('pDota', 4)], places: [place('pDota')] }));
    const row = within(screen.getByRole('region', { name: 'Мои беседы' })).getByRole('button', {
      name: /DOTA/,
    });
    expect(tiny(row)).toBeNull();
    expect(within(row).getByRole('img', { name: '4 человека во встрече' })).toBeVisible();
  });
});

describe('«Главная»: мои беседы', () => {
  const titles = () =>
    within(screen.getByRole('region', { name: 'Мои беседы' }))
      .getAllByRole('button')
      .map((row) => row.querySelector('.tg-hub__row-name')!.textContent);

  it('«Мои беседы» — по openedAt убыванию; мест без openedAt в списке нет', () => {
    mount(
      hub({
        places: [
          place('pOld', { topicName: 'Старая', openedAt: '2026-12-01T10:00:00Z' }),
          place('pNew', { topicName: 'Свежая', openedAt: '2026-12-12T20:00:00Z' }),
          // Пришло из `live` или `friends`: здесь человек Cord не открывал.
          place('pStranger', { topicName: 'Чужая', openedAt: null }),
          place('pMid', { topicName: 'Средняя', openedAt: '2026-12-10T08:30:00Z' }),
        ],
      }),
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Мои беседы' })).toBeVisible();
    expect(titles()).toEqual(['Свежая', 'Средняя', 'Старая']);
  });

  it('нажатие беседы зовёт onOpenPlace с её номером', () => {
    const { onOpenPlace } = mount(hub({ places: [place('pDota')] }));
    fireEvent.click(screen.getByRole('button', { name: /DOTA/ }));
    expect(onOpenPlace).toHaveBeenCalledWith('pDota');
  });

  it('тема без имени — «Тема», беседа под ней; беседа целиком — её название, второй строки нет', () => {
    mount(
      hub({
        places: [
          place('pTopic', { topicName: null, openedAt: '2026-12-12T20:00:00Z' }),
          place('pChat', { chatTitle: 'Север', topicName: null, topic: false }),
        ],
      }),
    );
    const [topic, chat] = within(screen.getByRole('region', { name: 'Мои беседы' })).getAllByRole('button');
    expect(topic!.querySelector('.tg-hub__row-name')).toHaveTextContent('Тема');
    expect(topic!.querySelector('.tg-hub__row-chat')).toHaveTextContent('Игры по вечерам');
    expect(chat!.querySelector('.tg-hub__row-name')).toHaveTextContent('Север');
    expect(chat!.querySelector('.tg-hub__row-chat')).toBeNull();
  });

  it('беседа без названия — «Cord», как называет её встречу служба, а не пустая строка', () => {
    mount(hub({ places: [place('pChat', { chatTitle: '', topicName: null, topic: false })] }));
    expect(screen.getByRole('button', { name: /Cord/ }).querySelector('.tg-hub__row-name')).toHaveTextContent(
      'Cord',
    );
  });

  it('место без встречи — «Встречи пока нет»; со встречей, где никого, — пусто; идёт — точка и число', () => {
    mount(
      hub({
        live: [live('pLive', 3)],
        places: [
          place('pNone', { topicName: 'Пустая', meeting: false, openedAt: '2026-12-12T20:00:00Z' }),
          place('pQuiet', { topicName: 'Тихая', openedAt: '2026-12-12T19:00:00Z' }),
          place('pLive', { topicName: 'Людная', openedAt: '2026-12-12T18:00:00Z' }),
        ],
      }),
    );
    const region = screen.getByRole('region', { name: 'Мои беседы' });
    expect(within(region).getByRole('button', { name: /Пустая/ })).toHaveTextContent('Встречи пока нет');
    const quiet = within(region).getByRole('button', { name: /Тихая/ });
    expect(quiet).not.toHaveTextContent('Встречи пока нет');
    expect(within(quiet).queryByRole('img')).toBeNull();
    const busy = within(region).getByRole('button', { name: /Людная/ });
    expect(within(busy).getByRole('img', { name: '3 человека во встрече' })).toHaveTextContent('3');
  });

  it('ничего нет — «Здесь появятся ваши беседы» и как сюда попасть, без кнопок', () => {
    mount(hub());
    expect(screen.getByRole('heading', { name: 'Здесь появятся ваши беседы' })).toBeVisible();
    expect(
      screen.getByText(
        'Откройте Cord кнопкой в беседе или теме Telegram — она появится здесь, и войти в неё можно будет одним нажатием.',
      ),
    ).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Мои беседы' })).toBeNull();
  });

  it('пустая «Главная» с каталогом — кнопка «Добавить Cord в беседу» (шаг 4б)', () => {
    const onAddCord = vi.fn();
    render(<Home hub={hub()} onOpenPlace={vi.fn()} onAddCord={onAddCord} />);
    fireEvent.click(screen.getByRole('button', { name: 'Добавить Cord в беседу' }));
    expect(onAddCord).toHaveBeenCalledOnce();
  });

  it('встречи идут, а своих бесед нет — «Сейчас идут» без пустого состояния', () => {
    mount(hub({ live: [live('pDota', 2)], places: [place('pDota', { openedAt: null })] }));
    expect(screen.getByRole('article', { name: 'DOTA' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Здесь появятся ваши беседы' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Мои беседы' })).toBeNull();
  });

  it('в разметке нет номеров людей и встреч — только имена и номера мест в обработчиках', () => {
    const { view } = mount(
      hub({
        live: [live('pDota', 3, [face('Маша', media('M'))])],
        places: [place('pDota')],
        friends: [{ id: 'fffffffffffffff1', name: 'Маша', avatar: null, place: 'pDota' }],
      }),
    );
    expect(view.container.innerHTML).not.toContain('fffffffffffffff1');
    expect(view.container.innerHTML).not.toContain('pDota');
  });
});

describe('«Главная»: знак места', () => {
  const sign = (name: RegExp) =>
    screen.getByRole('button', { name }).querySelector<HTMLElement>('.tg-place__mark')!;

  it('тема без эмодзи с цветом — кружок цвета темы с её буквой; с эмодзи — картинка эмодзи', () => {
    mount(
      hub({
        places: [
          place('pColor', { topicName: 'Север', color: '#6FB9F0', openedAt: '2026-12-12T20:00:00Z' }),
          place('pEmoji', { topicName: 'Юг', color: '#6FB9F0', emoji: media('E') }),
        ],
      }),
    );
    const colored = sign(/Север/).querySelector<HTMLElement>('.tg-place__topic')!;
    expect(colored).toHaveTextContent('С');
    expect(colored.style.getPropertyValue('--topic')).toBe('#6FB9F0');
    expect(sign(/Север/).querySelector('.tg-place__emoji img')).toBeNull();
    expect(sign(/Юг/).querySelector('.tg-place__emoji img')).toHaveAttribute('src', media('E'));
    expect(sign(/Юг/).querySelector('.tg-place__topic')).toBeNull();
  });

  it('тема без эмодзи и без цвета, беседа целиком — без значка; цвет не #RRGGBB — тоже', () => {
    mount(
      hub({
        places: [
          place('pPlain', { topicName: 'Север', openedAt: '2026-12-12T20:00:00Z' }),
          place('pChat', { chatTitle: 'Юг', topicName: null, topic: false, color: '#6FB9F0' }),
          place('pOdd', { topicName: 'Запад', color: 'red;background:url(x)' }),
        ],
      }),
    );
    for (const name of [/Север/, /Юг/, /Запад/])
      expect(sign(name).querySelector('.tg-place__emoji')).toBeNull();
  });

  it('эмодзи не загрузилось — кружок цвета темы, если цвет есть', () => {
    mount(hub({ places: [place('pEmoji', { topicName: 'Юг', color: '#8EEE98', emoji: media('X') })] }));
    fireEvent.error(sign(/Юг/).querySelector('.tg-place__emoji img')!);
    expect(sign(/Юг/).querySelector('.tg-place__topic')).toHaveTextContent('Ю');
  });

  it('беседа без фото — буква беседы на паре цветов по её названию; фото — картинкой', () => {
    mount(
      hub({
        places: [
          place('pLetter', { topicName: 'DOTA', openedAt: '2026-12-12T20:00:00Z' }),
          place('pPhoto', { topicName: 'Север', picture: media('P') }),
        ],
      }),
    );
    const letter = sign(/DOTA/);
    // Знак — беседы: у всех тем одной беседы — её буква и её цвет, а тему называет значок и строка.
    expect(letter).toHaveTextContent('И');
    expect(letter.dataset.tone).toMatch(/^[0-4]$/);
    expect(letter.dataset.size).toBe('48');
    expect(sign(/Север/).querySelector('img.tg-place__picture')).toHaveAttribute('src', media('P'));
  });
});

/*
  Ruling 4: память неудавшихся адресов одна на лица (`Avatar`) и знаки мест (`PlaceSign`): адрес, который не
  загрузился в одном, не просится и в другом; сеть вернулась (`online`) — оба спрашивают снова.
*/
describe('картинки: одна память неудач на лица и знаки мест', () => {
  const sameAddress = media('Z');
  const subject = place('pShared', { picture: sameAddress });

  it('не загрузился знак места — лицо с тем же адресом сразу буквой; online — оба снова картинкой', () => {
    const sign = render(<PlaceSign place={subject} size={48} />);
    fireEvent.error(sign.container.querySelector('img.tg-place__picture')!);
    expect(sign.container.querySelector('img')).toBeNull();
    const avatar = render(<Avatar name="Маша" src={sameAddress} />);
    expect(avatar.container.querySelector('img')).toBeNull();
    act(() => void window.dispatchEvent(new Event('online')));
    expect(sign.container.querySelector('img.tg-place__picture')).toHaveAttribute('src', sameAddress);
    expect(avatar.container.querySelector('img')).toHaveAttribute('src', sameAddress);
  });

  it('не загрузилось лицо — знак места с тем же адресом сразу буквой', () => {
    const avatar = render(<Avatar name="Маша" src={sameAddress} />);
    fireEvent.error(avatar.container.querySelector('img')!);
    const sign = render(<PlaceSign place={subject} size={64} />);
    expect(sign.container.querySelector('img')).toBeNull();
    expect(sign.container.querySelector('.tg-place__mark')).toHaveTextContent('D');
  });
});
