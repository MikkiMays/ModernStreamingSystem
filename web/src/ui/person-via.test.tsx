import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Participant, Snapshot } from '../api/types';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';

vi.mock('../core/session', () => ({ serverInfo: async () => ({ maxParticipants: 10, fileMaxBytes: 1024 }) }));

import { PersonVia } from './person-via';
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

  it.each([['guest'], [undefined], [''], ['whatsapp']])('via %s — ничего', (via) => {
    const { container } = render(<PersonVia via={via} at="face" />);
    expect(container).toBeEmptyDOMElement();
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

function fakeMeeting() {
  return {
    admission: { roomId: 'room', participantId: 'me', credential: 'token' },
    telegram: true,
    snapshot: new Store({
      id: 'room',
      participants: people,
      messages: [],
      integrationsAllowed: true,
      watch: null,
      poker: null,
      durak: null,
      you: { can: [] },
    } as unknown as Snapshot),
    fileRevision: new Store(0),
    ended: new Store(null),
    draft: new Store(''),
    viewing: new Store(null),
    stageAway: new Store(null),
    pinnedCamera: new Store(null),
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
