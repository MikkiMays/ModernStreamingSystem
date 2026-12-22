import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { applyLanguage, type Language } from '../../i18n';
import { ToastProvider } from '../../ui/kit';
import type { TelegramApi, TelegramMe, TelegramMePatch } from '../api';
import type { Look } from '../look';
import type { TelegramShell } from '../sdk';
import { Profile } from './Profile';
import { Shop } from './Shop';

/*
  «Профиль» хаба (шаг 5, задача 9): имя из Telegram — только чтение, номер Cord копируется, «Невидимка» переключается
  сразу и возвращается при отказе, своё фото — кадр 320 px в службу, «Вернуть фото из Telegram», «Поддержка» — форма с
  контактом, «Удалить мои данные» — диалог с тем, что сотрётся. Служба подменена (`app/me` задачи 6): ответы той же
  формы. Кадрирование и кодек — подмена (`openPicture`, `encodeAvatar`): в jsdom нет ни `createImageBitmap`, ни холста.
*/
const avatarMock = vi.hoisted(() => ({
  bitmap: { width: 900, height: 700, close: () => {} },
  encoded: 'data:image/webp;base64,UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=',
}));
vi.mock('../../core/avatar', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../core/avatar')>();
  return {
    ...real,
    openPicture: vi.fn(async () => avatarMock.bitmap),
    encodeAvatar: vi.fn(() => avatarMock.encoded),
  };
});
const { encodeAvatar, hubAvatarLimits } = await import('../../core/avatar');

const TELEGRAM_PHOTO = '/api/v1/telegram/media/Ivan0aaaaaaaaaaaaaaaaa';
const OWN_PHOTO = '/api/v1/telegram/media/Own00aaaaaaaaaaaaaaaaa';
const ME: TelegramMe = {
  name: 'Иван Петров',
  username: 'ivan',
  avatar: TELEGRAM_PHOTO,
  avatarOwn: false,
  cordNo: '#CORD-51971',
  invisible: false,
};

/** Ответ, которого тест ждёт сам: `open()` — служба ответила. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/**
 * Служба `app/me`: держит профиль, правка меняет его, как служба. `refuse` — следующий запрос (по методу) откажет этим;
 * `hold` — следующая правка ждёт, пока тест не откроет ворота.
 */
function service(start: Partial<TelegramMe> = {}) {
  let me: TelegramMe = { ...ME, ...start };
  const calls: { method: 'GET' | 'PATCH' | 'DELETE'; body?: TelegramMePatch }[] = [];
  const refuse: Partial<Record<'GET' | 'PATCH' | 'DELETE', ApiError>> = {};
  let hold: Promise<void> | null = null;
  const fail = (method: 'GET' | 'PATCH' | 'DELETE') => {
    const error = refuse[method];
    delete refuse[method];
    if (error) throw error;
  };
  const api = {
    me: vi.fn(async () => {
      calls.push({ method: 'GET' });
      fail('GET');
      return { ...me };
    }),
    updateMe: vi.fn(async (patch: TelegramMePatch) => {
      calls.push({ method: 'PATCH', body: patch });
      const waiting = hold;
      hold = null;
      if (waiting) await waiting;
      fail('PATCH');
      if (patch.invisible !== undefined) me = { ...me, invisible: patch.invisible };
      if (patch.avatar === null) me = { ...me, avatar: TELEGRAM_PHOTO, avatarOwn: false };
      else if (patch.avatar !== undefined) me = { ...me, avatar: OWN_PHOTO, avatarOwn: true };
      return { ...me };
    }),
    eraseMe: vi.fn(async () => {
      calls.push({ method: 'DELETE' });
      fail('DELETE');
    }),
  };
  return {
    api: api as unknown as TelegramApi,
    calls,
    refuse,
    /** Что сейчас в учёте службы. */
    state: () => me,
    holdNext: () => {
      const door = gate();
      hold = door.opened;
      return door.open;
    },
  };
}

function shell(): TelegramShell & { calls: string[] } {
  const calls: string[] = [];
  // Облик — как у настоящей оболочки: выбор меняет его и будит подписчиков.
  let look: Look = 'cord';
  const lookListeners = new Set<(look: Look) => void>();
  return {
    calls,
    initData: 'auth_date=1&hash=x',
    platform: 'ios',
    language: 'ru',
    theme: () => 'dark',
    onTheme: () => () => {},
    look: () => look,
    onLook: (handler) => {
      lookListeners.add(handler);
      return () => void lookListeners.delete(handler);
    },
    setLook: (next) => {
      look = next;
      calls.push('look:' + next);
      for (const listener of lookListeners) listener(next);
    },
    back: (handler) => calls.push(handler ? 'back:show' : 'back:hide'),
    haptic: (kind) => calls.push('haptic:' + kind),
    confirmClosing: (on) => calls.push('closing:' + on),
    openExternal: (url) => calls.push('open:' + url),
    openTelegram: (url) => calls.push('tg:' + url),
    scanQr: async () => null,
    requestChat: async () => false,
    close: () => calls.push('close'),
  };
}

function mount(fake = service(), tg = shell()) {
  const onErased = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider place="hub">
        <Profile api={fake.api} shell={tg} onErased={onErased} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...fake, tg, onErased, client };
}

const loaded = () => screen.findByRole('heading', { name: 'Иван Петров' });
const headPhoto = () => document.querySelector<HTMLImageElement>('.tg-profile__face img');
const invisible = () => screen.getByRole('switch', { name: /Невидимка/ });
const refusal = (code: string, status: number) => new ApiError(status, code, 'Отказ службы', { code });

const clipboard = { writeText: vi.fn(async (_text: string) => {}) };
beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
});
afterEach(() => {
  cleanup();
  clipboard.writeText.mockClear();
  vi.mocked(encodeAvatar).mockClear();
});

describe('профиль: что на экране', () => {
  it('имя, номер Cord и подсказка «Берётся из Telegram» на месте, поля ввода имени нет', async () => {
    const { calls } = mount();
    await loaded();
    const number = screen.getByRole('button', { name: /#CORD-51971/ });
    expect(number).toBeVisible();
    // Моноширинные — только цифры: у `#CORD-` и дефиса ширина своя (иначе «#CORD - 51971»).
    expect(number.querySelector('.tg-profile__digits')).toHaveTextContent(/^51971$/);
    expect(number.textContent).toBe('#CORD-51971');
    const row = screen.getByText('Имя во встречах').closest('li')!;
    expect(within(row).getByText('Иван Петров')).toBeVisible();
    expect(within(row).getByText('Берётся из Telegram')).toBeVisible();
    // Имя — только чтение: ни поля, ни кнопки правки имени.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(invisible()).not.toBeChecked();
    // В шапке — фото из Telegram; за шапкой — его же размытое пятно.
    expect(headPhoto()).toHaveAttribute('src', TELEGRAM_PHOTO);
    expect(document.querySelector('.tg-profile__glow img')).toHaveAttribute('src', TELEGRAM_PHOTO);
    expect(calls).toEqual([{ method: 'GET' }]);
  });

  it('фото нет — буква, за шапкой — пятно цвета её пары', async () => {
    mount(service({ avatar: null }));
    await loaded();
    expect(headPhoto()).toBeNull();
    expect(document.querySelector('.tg-profile__face')).toHaveTextContent('И');
    const glow = document.querySelector<HTMLElement>('.tg-profile__glow')!;
    expect(glow.querySelector('img')).toBeNull();
    expect(glow.style.getPropertyValue('--glow')).toMatch(/^var\(--avatar-[0-4]-bg\)$/);
  });

  it('профиль не ответил — текст отказа и «Повторить»; повтор показывает профиль', async () => {
    const fake = service();
    fake.refuse.GET = refusal('TG_OFF', 503);
    mount(fake);
    expect(await screen.findByRole('alert')).toHaveTextContent('Отказ службы');
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await loaded();
    expect(fake.calls).toEqual([{ method: 'GET' }, { method: 'GET' }]);
  });
});

describe('«Невидимка»', () => {
  it('PATCH {invisible: true}, переключатель включён до ответа', async () => {
    const fake = service();
    mount(fake);
    await loaded();
    const answer = fake.holdNext();
    fireEvent.click(invisible());
    expect(invisible()).toBeChecked();
    expect(fake.calls.at(-1)).toEqual({ method: 'PATCH', body: { invisible: true } });
    await act(async () => answer());
    expect(invisible()).toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
    // Под переключателем — что это значит.
    expect(
      screen.getByText(
        'Друзья и участники ваших бесед не видят здесь, в какой вы встрече. В самой встрече вас видно.',
      ),
    ).toBeVisible();
  });

  it('отказ — переключатель вернулся, текст отказа с role="alert"', async () => {
    const fake = service();
    mount(fake);
    await loaded();
    fake.refuse.PATCH = refusal('TG_RATE_LIMIT', 429);
    const answer = fake.holdNext();
    fireEvent.click(invisible());
    expect(invisible()).toBeChecked();
    await act(async () => answer());
    await waitFor(() => expect(invisible()).not.toBeChecked());
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Отказ службы');
    // Текст отказа — под строкой «Невидимки», а не где-то на экране.
    expect(alert.closest('li')).toBe(invisible().closest('li'));
  });
});

/*
  Итоговая проверка шага 5 (Minor 1): служба одновременные правки не упорядочивает — последний ответ не обязательно
  последняя запись. Быстрое двойное нажатие не должно оставить переключатель в том, чего в учёте нет: правки идут по
  очереди, а промежуточный выбор не отправляется вовсе.
*/
describe('«Невидимка»: быстрые нажатия', () => {
  const patches = (calls: { method: string; body?: TelegramMePatch }[]) =>
    calls.filter((call) => call.method === 'PATCH').map((call) => call.body);

  it('двойное нажатие до ответа — вторая правка уходит после ответа первой; на экране то, что в учёте', async () => {
    const fake = service();
    mount(fake);
    await loaded();
    const first = fake.holdNext();
    fireEvent.click(invisible());
    fireEvent.click(invisible());
    expect(invisible()).not.toBeChecked();
    // Пока служба не ответила на первую правку, вторая не уходит.
    expect(patches(fake.calls)).toEqual([{ invisible: true }]);
    await act(async () => first());
    await waitFor(() => expect(patches(fake.calls)).toEqual([{ invisible: true }, { invisible: false }]));
    await waitFor(() => expect(fake.state().invisible).toBe(false));
    expect(invisible()).not.toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('три нажатия до ответа — промежуточный выбор не отправляется, итог — последний', async () => {
    const fake = service();
    mount(fake);
    await loaded();
    const first = fake.holdNext();
    for (let tap = 0; tap < 3; tap++) fireEvent.click(invisible());
    expect(invisible()).toBeChecked();
    await act(async () => first());
    await waitFor(() => expect(patches(fake.calls)).toEqual([{ invisible: true }, { invisible: true }]));
    await waitFor(() => expect(fake.state().invisible).toBe(true));
    expect(invisible()).toBeChecked();
  });

  it('последняя правка не удалась — переключатель показывает то, что записала прежняя', async () => {
    const fake = service();
    mount(fake);
    await loaded();
    const first = fake.holdNext();
    fireEvent.click(invisible());
    fireEvent.click(invisible());
    const second = fake.holdNext();
    await act(async () => first());
    await waitFor(() => expect(patches(fake.calls)).toHaveLength(2));
    fake.refuse.PATCH = refusal('TG_OFF', 503);
    await act(async () => second());
    // В учёте — «Невидимка» включена (первая правка), вторая отказала: на экране — включена, и причина под строкой.
    expect(fake.state().invisible).toBe(true);
    await waitFor(() => expect(invisible()).toBeChecked());
    expect(screen.getByRole('alert')).toHaveTextContent('Отказ службы');
  });
});

describe('фото', () => {
  const pick = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Сменить фото' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Выбрать фото' }));
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['x'], 'me.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [file] } });
  };

  it('выбор фото → кадрирование → PATCH с data URI, шапка показывает новое фото', async () => {
    const fake = service();
    mount(fake);
    await loaded();
    await pick();
    const cropper = await screen.findByRole('dialog', { name: 'Что будет в кружке' });
    // Пояснение — о профиле, а не «как показать себя комнате» окна кадра встречи.
    expect(cropper).toHaveAccessibleDescription(
      'Потяните картинку и приблизьте так, как вас увидят друзья и участники ваших бесед.',
    );
    expect(cropper).not.toHaveTextContent('комнате');
    fireEvent.click(within(cropper).getByRole('button', { name: 'Поставить' }));
    // Кадр 320 px с бюджетом хаба, а не 192 px с бюджетом комнаты.
    expect(encodeAvatar).toHaveBeenCalledWith(avatarMock.bitmap, expect.any(Object), hubAvatarLimits);
    expect(fake.calls.at(-1)).toEqual({ method: 'PATCH', body: { avatar: avatarMock.encoded } });
    await waitFor(() => expect(headPhoto()).toHaveAttribute('src', OWN_PHOTO));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('пока служба принимает фото — в шапке уже выбранный кадр', async () => {
    const fake = service();
    mount(fake);
    await loaded();
    const answer = fake.holdNext();
    await pick();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Поставить' }));
    await waitFor(() => expect(headPhoto()).toHaveAttribute('src', avatarMock.encoded));
    await act(async () => answer());
    await waitFor(() => expect(headPhoto()).toHaveAttribute('src', OWN_PHOTO));
  });

  it('служба отказала фото — прежнее фото и текст отказа', async () => {
    const fake = service();
    mount(fake);
    await loaded();
    fake.refuse.PATCH = refusal('INVALID_REQUEST', 400);
    await pick();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Поставить' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Отказ службы');
    expect(headPhoto()).toHaveAttribute('src', TELEGRAM_PHOTO);
  });

  it('«Вернуть фото из Telegram» есть только при avatarOwn, шлёт avatar: null', async () => {
    mount();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Сменить фото' }));
    expect(await screen.findByRole('menuitem', { name: 'Выбрать фото' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Вернуть фото из Telegram' })).toBeNull();
    cleanup();

    const fake = service({ avatar: OWN_PHOTO, avatarOwn: true });
    mount(fake);
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Сменить фото' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Вернуть фото из Telegram' }));
    expect(fake.calls.at(-1)).toEqual({ method: 'PATCH', body: { avatar: null } });
    await waitFor(() => expect(headPhoto()).toHaveAttribute('src', TELEGRAM_PHOTO));
  });
});

describe('номер Cord и поддержка', () => {
  it('копирование номера — буфер получил #CORD-51971, тост «Номер скопирован», отклик успеха', async () => {
    const { tg } = mount();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: /Скопировать номер Cord/ }));
    expect(clipboard.writeText).toHaveBeenCalledWith('#CORD-51971');
    expect(await screen.findByText('Номер скопирован')).toBeVisible();
    expect(tg.calls).toContain('haptic:success');
  });

  it('буфер не дался — тост с причиной, отклика успеха нет', async () => {
    clipboard.writeText.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    const { tg } = mount();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: /Скопировать номер Cord/ }));
    await waitFor(() => expect(document.querySelector('.ui-toast[data-type="danger"]')).not.toBeNull());
    expect(screen.queryByText('Номер скопирован')).toBeNull();
    expect(tg.calls).not.toContain('haptic:success');
  });

  it('буфера нет вовсе (старый WebView) — тост «Не удалось скопировать номер»', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    mount();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: /Скопировать номер Cord/ }));
    expect(await screen.findByText('Не удалось скопировать номер')).toBeVisible();
  });

  it('«Поддержка» — форма с контактом #CORD-51971 · @ivan', async () => {
    mount();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Поддержка' }));
    const sheet = await screen.findByRole('dialog', { name: 'Поддержка' });
    const contact = await within(sheet).findByRole('textbox', { name: /Как с вами связаться/ });
    expect(contact).toHaveValue('#CORD-51971 · @ivan');
  });

  it('без @username — в контакте только номер Cord', async () => {
    mount(service({ username: null }));
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Поддержка' }));
    const sheet = await screen.findByRole('dialog', { name: 'Поддержка' });
    expect(await within(sheet).findByRole('textbox', { name: /Как с вами связаться/ })).toHaveValue(
      '#CORD-51971',
    );
  });
});

describe('«Удалить мои данные»', () => {
  const ask = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Удалить мои данные' }));
    return screen.findByRole('dialog', { name: 'Удалить мои данные?' });
  };

  it('диалог говорит, что сотрётся; «Не удалять» — запроса нет', async () => {
    const { calls, onErased } = mount();
    await loaded();
    const dialog = await ask();
    expect(dialog).toHaveTextContent(
      'Cord в Telegram забудет ваше имя, фото, друзей и беседы, где вы открывали Cord. Из встречи, в которой вы сейчас, вы выйдете. Ваши сообщения во встречах останутся. Вернуть данные будет нельзя.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Не удалять' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls).toEqual([{ method: 'GET' }]);
    expect(onErased).not.toHaveBeenCalled();
  });

  it('подтверждение — DELETE, затем onErased', async () => {
    const { calls, onErased } = mount();
    await loaded();
    const dialog = await ask();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Удалить мои данные' }));
    await waitFor(() => expect(onErased).toHaveBeenCalledTimes(1));
    expect(calls).toEqual([{ method: 'GET' }, { method: 'DELETE' }]);
  });

  it('отказ удаления (503 TG_OFF) — диалог открыт, текст отказа под кнопками, данные на месте', async () => {
    const fake = service();
    const { onErased } = mount(fake);
    await loaded();
    fake.refuse.DELETE = refusal('TG_OFF', 503);
    const dialog = await ask();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Удалить мои данные' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Отказ службы');
    // Под кнопками: текст отказа идёт после обеих.
    const keep = within(dialog).getByRole('button', { name: 'Не удалять' });
    expect(keep.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Удалить мои данные?' })).toBeVisible();
    expect(onErased).not.toHaveBeenCalled();
    // Профиль под диалогом — тот же (диалог прячет его от читалки, поэтому — по тексту).
    expect(screen.getByText('Иван Петров', { selector: 'h2' })).toBeInTheDocument();
    expect(document.querySelector('.tg-profile__number')).toHaveTextContent('#CORD-51971');
  });
});

describe('«Магазин»', () => {
  it('плакат «скоро»: маскот показывает на витрину, «Магазин скоро откроется» и одна строка — без кнопок', () => {
    render(<Shop />);
    const poster = screen.getByRole('article', { name: 'Магазин скоро откроется' });
    expect(within(poster).getByRole('heading', { level: 2, name: 'Магазин скоро откроется' })).toBeVisible();
    expect(within(poster).getByText('Пока расставляем товары по полкам.')).toBeVisible();
    expect(poster).toHaveAttribute('data-pose', 'present');
    expect(poster.querySelector('.tg-poster__mascot')).toHaveAttribute('alt', '');
    expect(screen.queryByRole('button')).toBeNull();
  });
});

/*
  Волна оформления (22.12.2026): два облика Mini App — «Cord» (фирменный, по умолчанию) и «Как в Telegram». Выбор — в
  «Профиле»; красит страницу и помнит выбор оболочка (`sdk.ts`, `look.ts` — `sdk.test.ts`, `look.test.ts`), здесь —
  сам переключатель.
*/
describe('«Профиль»: оформление', () => {
  const looks = () => within(screen.getByRole('group', { name: 'Оформление' }));

  it('два облика, выбранный отмечен; нажатие другого — выбор оболочке, щелчок выбора и отметка переходит', async () => {
    const { tg } = mount();
    await screen.findByRole('heading', { name: 'Иван Петров' });
    const cord = looks().getByRole('button', { name: 'Cord' });
    const telegram = looks().getByRole('button', { name: 'Как в Telegram' });
    expect(looks().getAllByRole('button')).toHaveLength(2);
    expect(cord).toHaveAttribute('aria-pressed', 'true');
    expect(telegram).toHaveAttribute('aria-pressed', 'false');
    // Образец — рисунок облика его же цветами: читалке хватает названия.
    expect(cord.querySelector('.tg-look__sample')).toHaveAttribute('aria-hidden', 'true');
    expect(cord).toHaveAttribute('data-sample', 'cord');
    expect(telegram).toHaveAttribute('data-sample', 'telegram');
    tg.calls.length = 0;
    fireEvent.click(telegram);
    expect(tg.calls).toEqual(['haptic:select', 'look:telegram']);
    expect(telegram).toHaveAttribute('aria-pressed', 'true');
    expect(cord).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(cord);
    expect(tg.calls).toEqual(['haptic:select', 'look:telegram', 'haptic:select', 'look:cord']);
    expect(cord).toHaveAttribute('aria-pressed', 'true');
  });

  it('нажатие уже выбранного облика — ничего: ни щелчка, ни записи', async () => {
    const { tg } = mount();
    await screen.findByRole('heading', { name: 'Иван Петров' });
    tg.calls.length = 0;
    fireEvent.click(looks().getByRole('button', { name: 'Cord' }));
    expect(tg.calls).toEqual([]);
  });

  it('выбор облика службу не спрашивает: он живёт на устройстве', async () => {
    const fake = service();
    mount(fake);
    await screen.findByRole('heading', { name: 'Иван Петров' });
    fireEvent.click(looks().getByRole('button', { name: 'Как в Telegram' }));
    expect(fake.calls).toEqual([{ method: 'GET' }]);
  });
});

/*
  WCAG 2.5.3: видимая подпись кнопки и переключателя входит в его доступное имя — на каждом из восьми языков (голосовое
  управление называет то, что видит).
*/
describe.each(['ru', 'en', 'es', 'fr', 'it', 'zh-Hans', 'de', 'pt-BR'] as Language[])(
  'подписи на языке %s',
  (language) => {
    beforeEach(async () => {
      await act(() => applyLanguage(language));
    }, 60_000);
    afterAll(async () => {
      await act(() => applyLanguage('ru'));
    });

    it('видимая подпись каждой кнопки и переключателя — в его доступном имени', async () => {
      mount(service({ avatar: OWN_PHOTO, avatarOwn: true }));
      await screen.findByRole('heading', { name: 'Иван Петров' });
      const check = () => {
        // Доступное имя считает сама Testing Library — тем же расчётом, что `getByRole(…, { name })`.
        const names = new Map<HTMLElement, string>();
        for (const role of ['button', 'switch', 'menuitem'] as const)
          screen.queryAllByRole(role, {
            name: (name, element) => {
              names.set(element as HTMLElement, name);
              return true;
            },
          });
        expect(names.size).toBeGreaterThan(0);
        for (const [control, name] of names) {
          const visible = (control.textContent ?? '').replace(/\s+/g, ' ').trim();
          expect(name.length, control.outerHTML).toBeGreaterThan(0);
          if (visible)
            expect(name.toLocaleLowerCase(), control.outerHTML).toContain(visible.toLocaleLowerCase());
        }
      };
      check();
      fireEvent.click(document.querySelector('.tg-profile__edit')!);
      await screen.findAllByRole('menuitem');
      check();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      fireEvent.click(document.querySelector('.tg-profile__erase')!);
      await screen.findByRole('dialog');
      check();
    });
  },
);
