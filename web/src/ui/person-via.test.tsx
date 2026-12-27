import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Participant, Snapshot } from '../api/types';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';

vi.mock('../core/session', () => ({ serverInfo: async () => ({ maxParticipants: 10, fileMaxBytes: 1024 }) }));

import { SHEET } from './breakpoints';
import { PersonVia } from './person-via';
import via from './person-via.css?raw';
import { Avatar } from './primitives';
import { Sidebar } from './Sidebar';
import { Stage } from './Stage';

/*
  Облик человека из Telegram во встрече беседы (шаг 4а). Его картинка приходит адресом службы со своего домена,
  а не data URI; откуда он — говорит значок Telegram на лице в списке и знак после имени на плитке. Служба может
  быть недоступна или картинку уже вычистили — тогда буква, как без картинки, и тот же адрес больше не просится:
  промахи по адресам картинок служба считает в общий предел отказов с адреса.
*/

const key = 'aB3_-xYz0123456789ABcd';
const media = `/api/v1/telegram/media/${key}`;
/** Свой адрес на каждый случай: не загрузившийся адрес страница помнит, пока открыта. */
const another = (letter: string) => `/api/v1/telegram/media/${letter.repeat(22)}`;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('пометка «Из Telegram»', () => {
  it('telegram на лице — кружок с именем «Из Telegram»', () => {
    render(<PersonVia via="telegram" at="face" />);
    const mark = screen.getByRole('img', { name: 'Из Telegram' });
    expect(mark).toHaveClass('person-via');
    expect(mark).toHaveAttribute('data-at', 'face');
    expect(mark).toHaveAttribute('title', 'Из Telegram');
    expect(mark.querySelector('svg')).not.toBeNull();
  });

  it('в подписи — знак в .person-via', () => {
    render(<PersonVia via="telegram" at="caption" />);
    const mark = screen.getByRole('img', { name: 'Из Telegram' });
    expect(mark).toHaveClass('person-via');
    expect(mark).toHaveAttribute('data-at', 'caption');
    expect(mark.querySelector('svg')).not.toBeNull();
  });

  it.each([[undefined], [''], ['whatsapp']])('via %s — ничего', (via) => {
    const { container } = render(<PersonVia via={via} at="face" />);
    expect(container).toBeEmptyDOMElement();
  });
});

/*
  Шаг 4б, волна 2: гость по пропуску — тем же значком источника, но без цвета бренда: нейтральный кружок с маленьким
  билетом. Он не из Telegram — его привёл участник беседы, и вторая строка в списке людей говорит кто.
*/
describe('пометка «Гость»', () => {
  it('guest на лице — кружок «Гость» с билетом', () => {
    render(<PersonVia via="guest" at="face" />);
    const mark = screen.getByRole('img', { name: 'Гость' });
    expect(mark).toHaveClass('person-via');
    expect(mark).toHaveAttribute('data-at', 'face');
    expect(mark).toHaveAttribute('data-via', 'guest');
    expect(mark).toHaveAttribute('title', 'Гость');
    expect(mark.querySelector('svg.lucide-ticket')).not.toBeNull();
  });

  it('в подписи плитки — тот же знак', () => {
    render(<PersonVia via="guest" at="caption" />);
    const mark = screen.getByRole('img', { name: 'Гость' });
    expect(mark).toHaveAttribute('data-at', 'caption');
    expect(mark.querySelector('svg.lucide-ticket')).not.toBeNull();
  });

  it('кружок гостя — нейтральный: фон --surface-3, знак цветом текста; у Telegram — цвет бренда', () => {
    /** Тело правила `selector {…}` в person-via.css (CSS в тестах не применяется — читается текстом). */
    const rule = (selector: string) => {
      const at = via.indexOf(`${selector} {`);
      return at < 0 ? '' : via.slice(at, via.indexOf('}', at));
    };
    const guest = rule(".person-via[data-via='guest'][data-at='face']");
    expect(guest).toMatch(/background:\s*var\(--surface-3\)/);
    expect(guest).toMatch(/color:\s*var\(--text\)/);
    expect(rule(".person-via[data-at='face']")).toMatch(/background:\s*var\(--brand-telegram\)/);
  });
});

describe('аватарка по адресу службы', () => {
  it('адрес службы — <img> с этим адресом', () => {
    const { container } = render(<Avatar name="Иван" src={media} />);
    expect(container.querySelector('img')).toHaveAttribute('src', media);
  });

  it('чужой адрес — буква, без запроса', () => {
    const { container } = render(<Avatar name="Иван" src="https://evil.example/a.png" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.avatar')).toHaveTextContent('И');
  });

  it('адрес службы не загрузился — буква', () => {
    const gone = another('A');
    const { container } = render(<Avatar name="Иван" src={gone} />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.avatar')).toHaveTextContent('И');
  });

  it('тот же адрес после ошибки больше не просится', () => {
    const gone = another('B');
    const { container, rerender } = render(<Avatar name="Иван" src={gone} />);
    fireEvent.error(container.querySelector('img')!);
    rerender(<Avatar name="Иван" src={gone} />);
    expect(container.querySelector('img')).toBeNull();
  });

  /*
    Промах служба считает в общий предел отказов с адреса (31-й за 10 минут — 429), а 404 не кэшируется (`no-store`):
    список участников закрыли и открыли, плитка ушла в ленту и вернулась — новая аватарка с тем же адресом пошла бы
    за ним снова. Поэтому не загрузившийся адрес страница помнит, пока открыта.
  */
  it('тот же адрес не просится и новой аватаркой — список закрыли и открыли', () => {
    const gone = another('C');
    const first = render(<Avatar name="Иван" src={gone} />);
    fireEvent.error(first.container.querySelector('img')!);
    first.unmount();
    const again = render(<Avatar name="Иван" src={gone} />);
    expect(again.container.querySelector('img')).toBeNull();
    expect(again.container.querySelector('.avatar')).toHaveTextContent('И');
  });

  /*
    React готовит дерево заранее и не всякое вставляет: прогрев за Suspense, прерванная отрисовка. `<img>` с адресом
    идёт за картинкой и из выброшенной заготовки — на кадрах шага 4а вычищенную картинку спрашивали дважды за вход.
  */
  it('адрес спрашивает только аватарка в документе, а не заготовка', () => {
    const connected: boolean[] = [];
    const setAttribute = Element.prototype.setAttribute;
    vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (
      this: Element,
      name: string,
      value: string,
    ) {
      if (this instanceof HTMLImageElement && name === 'src') connected.push(this.isConnected);
      setAttribute.call(this, name, value);
    });
    const { container } = render(<Avatar name="Иван" src={another('F')} />);
    expect(container.querySelector('img')).toHaveAttribute('src', another('F'));
    expect(connected).toEqual([true]);
  });

  /*
    Шаг 5, Ruling 4: хаб открыт часами, сеть моргнула — без этого лица остались бы буквами до перезагрузки страницы.
    Сеть вернулась (`online`) — память неудач забыта, и каждая аватарка спрашивает свой адрес ещё раз.
  */
  it('сеть вернулась (online) — тот же адрес снова <img>, и у уже открытой аватарки', () => {
    const gone = another('G');
    const { container } = render(<Avatar name="Иван" src={gone} />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    act(() => void window.dispatchEvent(new Event('online')));
    expect(container.querySelector('img')).toHaveAttribute('src', gone);
  });

  /* Свой data URI сервер не спрашивает и в предел отказов не идёт: в общую память его не кладём — это строка в 3,5 КБ. */
  it('data URI в память неудач не идёт: новая аватарка с ним — снова <img>', () => {
    const own = 'data:image/webp;base64,UklGRg==';
    const first = render(<Avatar name="Иван" src={own} />);
    fireEvent.error(first.container.querySelector('img')!);
    expect(first.container.querySelector('img')).toBeNull();
    first.unmount();
    const again = render(<Avatar name="Иван" src={own} />);
    expect(again.container.querySelector('img')).toHaveAttribute('src', own);
  });

  it('новый адрес после ошибки — снова <img>', () => {
    const gone = another('D');
    const { container, rerender } = render(<Avatar name="Иван" src={gone} />);
    fireEvent.error(container.querySelector('img')!);
    const next = another('E');
    rerender(<Avatar name="Иван" src={next} />);
    expect(container.querySelector('img')).toHaveAttribute('src', next);
  });
});

const person = (id: string, name: string, extra: Partial<Participant> = {}): Participant => ({
  id,
  name,
  avatar: '',
  status: 'CONNECTED',
  owner: false,
  generation: 0,
  recoveryDeadline: null,
  screen: false,
  service: null,
  ...extra,
});
const people = [
  person('me', 'Майя', { owner: true }),
  person('ivan', 'Иван', { via: 'telegram', avatar: media }),
  person('ann', 'Аня'),
];

/** `pinned` — чья плитка закреплена: остальные уходят в полосу лиц под ней. */
function fakeMeeting(
  pinned: string | null = null,
  participants: Participant[] = people,
  context: Record<string, unknown> | null = { mode: 'telegram', rejoin: vi.fn() },
) {
  return {
    admission: { roomId: 'room', participantId: 'me', credential: 'token', snapshot: {} },
    encryption: new Store(null),
    telegram: true,
    context,
    snapshot: new Store({
      id: 'room',
      participants,
      messages: [],
      integrationsAllowed: true,
      watch: null,
      poker: null,
      durak: null,
      you: { can: [] },
    } as unknown as Snapshot),
    fileRevision: new Store(0),
    ended: new Store(null),
    messagesKept: new Store(false),
    over: new Store(false),
    draft: new Store(''),
    viewing: new Store(null),
    stageAway: new Store(null),
    pinnedCamera: new Store(pinned),
    cinema: new Store(null),
    cinemaAt: new Store(null),
    uploader: { state: new Store({ name: '', progress: 0, status: 'idle' }) },
    api: { files: vi.fn(async () => []) },
    media: {
      tracks: new Store([]),
      speaking: new Store<string[]>([]),
      screenPreviews: new Store({}),
      videoPaused: new Store({}),
      volumes: new Store({}),
      preferences: new Store({ layout: 'grid' }),
      levels: { watch: () => () => {}, tier: () => 0 },
      setVolume: vi.fn(),
      toggleParticipantMute: vi.fn(),
    },
    pinCamera: vi.fn(),
    unpinCamera: vi.fn(),
    openStream: vi.fn(),
    command: vi.fn(() => Promise.resolve()),
    refresh: vi.fn(),
  } as unknown as Meeting;
}

/** Список людей встречи `meeting`: строка человека — по началу имени. */
function peopleList(meeting: Meeting) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Sidebar meeting={meeting} panel="people" setPanel={vi.fn()} onClose={vi.fn()} onInvite={vi.fn()} />
    </QueryClientProvider>,
  );
  return (name: string) =>
    [...document.querySelectorAll<HTMLElement>('.participant-row')].find((item) =>
      item.querySelector('.participant-info strong')?.textContent?.startsWith(name),
    )!;
}

/*
  Шаг 4б, волна 2: гость по пропуску в списке людей — значок «Гость» на лице и вторая строка «гость · приглашает
  Иван» вместо «Участник» (ядро присылает имя выдавшего пропуск в `invitedBy`). Выдавший удалил свои данные — имени
  нет, остаётся «гость». Человеку из Telegram такой строки не бывает, даже если поле пришло.
*/
describe('гость в списке людей', () => {
  const guests = [
    person('me', 'Майя', { owner: true, via: 'telegram' }),
    person('olga', 'Ольга', { via: 'guest', invitedBy: 'Иван Петров' }),
    person('lev', 'Лев', { via: 'guest' }),
    person('ivan', 'Иван', { via: 'telegram', invitedBy: 'Кто-то' }),
  ];

  it('вторая строка гостя — с именем пригласившего и без него', () => {
    const row = peopleList(fakeMeeting(null, guests));
    expect(row('Ольга').querySelector('.participant-info small')).toHaveTextContent(
      'гость · приглашает Иван Петров',
    );
    expect(row('Лев').querySelector('.participant-info small')).toHaveTextContent(/^гость$/);
    expect(
      within(row('Ольга').querySelector('.voice-avatar')!).getByRole('img', { name: 'Гость' }),
    ).toBeVisible();
  });

  it('у человека Telegram строки гостя нет — «Участник», как прежде', () => {
    const row = peopleList(fakeMeeting(null, guests));
    expect(row('Иван').querySelector('.participant-info small')).toHaveTextContent(/^Участник$/);
    expect(row('Иван')).not.toHaveTextContent('гость');
  });

  it('строка гостя режется многоточием, а не переносится', () => {
    const row = peopleList(fakeMeeting(null, guests));
    expect(row('Ольга').querySelector('.participant-info small')).toHaveClass('participant-guest');
    const css = via.slice(via.indexOf('.participant-guest {'));
    expect(css).toMatch(/text-overflow:\s*ellipsis/);
    expect(css).toMatch(/white-space:\s*nowrap/);
  });

  it('«Пригласить гостя» — в списке людей встречи беседы, если Mini App её даёт; открывает лист', () => {
    const open = vi.fn();
    peopleList(fakeMeeting(null, guests, { mode: 'telegram', rejoin: vi.fn(), guests: { open } }));
    fireEvent.click(screen.getByRole('button', { name: 'Пригласить гостя' }));
    expect(open).toHaveBeenCalledOnce();
  });

  it('гостю «Пригласить гостя» нет, даже если контекст её несёт; без контекста — тоже нет', () => {
    peopleList(
      fakeMeeting(null, guests, {
        mode: 'telegram',
        guest: true,
        rejoin: vi.fn(),
        guests: { open: vi.fn() },
      }),
    );
    expect(screen.queryByRole('button', { name: 'Пригласить гостя' })).toBeNull();
    cleanup();
    peopleList(fakeMeeting(null, guests));
    expect(screen.queryByRole('button', { name: 'Пригласить гостя' })).toBeNull();
  });
});

describe('встреча беседы', () => {
  it('список: у участника из Telegram значок внутри .voice-avatar, у обычного — нет', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Sidebar
          meeting={fakeMeeting()}
          panel="people"
          setPanel={vi.fn()}
          onClose={vi.fn()}
          onInvite={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const row = (name: string) =>
      [...document.querySelectorAll<HTMLElement>('.participant-row')].find((item) =>
        item.querySelector('.participant-info strong')?.textContent?.startsWith(name),
      )!;
    const face = row('Иван').querySelector('.voice-avatar')!;
    const mark = within(face as HTMLElement).getByRole('img', { name: 'Из Telegram' });
    // Соседом лица, а не внутри: у `.avatar` обрезка по кругу, значок вышел бы из неё срезанным.
    expect(mark.parentElement).toBe(face);
    expect(face.querySelector('.avatar img')).toHaveAttribute('src', media);
    expect(row('Аня').querySelector('.person-via')).toBeNull();
    expect(row('Майя').querySelector('.person-via')).toBeNull();
  });

  it('плитка: подпись по-прежнему начинается с имени, знак Telegram — после него', () => {
    render(<Stage meeting={fakeMeeting()} />);
    const caption = [...document.querySelectorAll<HTMLElement>('.person-caption')].find((item) =>
      item.textContent?.startsWith('Иван'),
    )!;
    expect(caption).toBeDefined();
    const mark = within(caption).getByRole('img', { name: 'Из Telegram' });
    expect(mark).toHaveAttribute('data-at', 'caption');
    expect(caption.querySelector('span:not(.person-via)')!.compareDocumentPosition(mark)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const plain = [...document.querySelectorAll<HTMLElement>('.person-caption')].find((item) =>
      item.textContent?.startsWith('Аня'),
    )!;
    expect(plain.querySelector('.person-via')).toBeNull();
  });
});

/**
 * Селекторы правил `person-via.css`, которые прячут знак (`display: none`): `always` — вне `@media`, `phone` — внутри
 * `@media SHEET`. CSS в тестах не применяется, поэтому правило читается текстом, а попадает ли под него знак —
 * решает настоящая разметка сцены (`matches`).
 */
function hiders(css: string) {
  const head = `@media ${SHEET} {`;
  let always = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let phone = '';
  for (let at = always.indexOf(head); at >= 0; at = always.indexOf(head)) {
    let depth = 1;
    let end = at + head.length;
    while (depth > 0 && end < always.length) {
      if (always[end] === '{') depth += 1;
      if (always[end] === '}') depth -= 1;
      end += 1;
    }
    phone += always.slice(at + head.length, end - 1);
    always = always.slice(0, at) + always.slice(end);
  }
  const pick = (part: string) =>
    [...part.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, , body = '']) => /display:\s*none/.test(body))
      .map(([, selector = '']) => selector.trim())
      .join(', ');
  return { always: pick(always), phone: pick(phone) };
}

/*
  Итоговая проверка шага 4а: в полосе лиц (плитка ≤ 40 % ширины, подпись 10–12 px) знак после имени съедал ~20 px —
  «Иван (Вы)» становился «Иван …». Там знак уходит: имя важнее пометки, а значок на лице в списке рядом остаётся.
*/
describe('знак в подписи не отнимает имя в узкой полосе лиц', () => {
  const { always, phone } = hiders(via);
  const mark = (name: string) => {
    const caption = [...document.querySelectorAll<HTMLElement>('.person-caption')].find((item) =>
      item.textContent?.startsWith(name),
    )!;
    return within(caption).getByRole('img', { name: 'Из Telegram' });
  };

  it('правила есть: полоса — всегда, лист панели — на телефоне', () => {
    expect(always).not.toBe('');
    expect(phone).not.toBe('');
  });

  it('сетка плиток: знак после имени виден', () => {
    render(<Stage meeting={fakeMeeting()} />);
    expect(mark('Иван').matches(always)).toBe(false);
    expect(mark('Иван').matches(phone)).toBe(false);
  });

  it('полоса лиц под закреплённой плиткой: знака в подписи нет', () => {
    render(<Stage meeting={fakeMeeting('ann')} />);
    expect(mark('Иван').closest('.people-strip')).not.toBeNull();
    expect(mark('Иван').matches(always)).toBe(true);
  });

  it('лист панели открыт: на телефоне знака в подписи нет, шире — есть; значок на лице в списке — везде', () => {
    render(
      <div className="meeting-body panel-open">
        <Stage meeting={fakeMeeting()} />
        <QueryClientProvider client={new QueryClient()}>
          <Sidebar
            meeting={fakeMeeting()}
            panel="people"
            setPanel={vi.fn()}
            onClose={vi.fn()}
            onInvite={vi.fn()}
          />
        </QueryClientProvider>
      </div>,
    );
    expect(mark('Иван').matches(phone)).toBe(true);
    // Шире телефона панель — колонка или полоса рядом со сценой, плитки остаются плитками.
    expect(mark('Иван').matches(always)).toBe(false);
    const face = document.querySelector<HTMLElement>(".participant-list .person-via[data-at='face']")!;
    expect(face).not.toBeNull();
    expect(face.matches(always)).toBe(false);
    expect(face.matches(phone)).toBe(false);
  });
});
