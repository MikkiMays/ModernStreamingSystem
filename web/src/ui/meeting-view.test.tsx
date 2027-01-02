import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Attachment, Snapshot } from '../api/types';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';
import type { ChatBody, ChatRow, ChatView } from '../core/chat-view';
import { t } from '../i18n';
import type { MusicPlayerState } from '../media/music-player';
import { ControlNotice, EndedStage, leaveThen, MediaUnlock, MeetingEnded } from './MeetingView';

afterEach(cleanup);

/*
  «Включить звук встречи» (итоговый обзор музыки, 07.12.2026): звук ждёт касания, если отказ получил хоть кто-то — элементы
  SDK, свой контекст встречи или элемент музыки с устройства. Safari с «Stop Media with Sound» отвергает `play()`
  только последнему (`needsGesture` плеера), и без кнопки музыка с устройства не включилась бы никогда.
*/
describe('кнопка «Включить звук встречи»', () => {
  const label = () => t(($) => $.meeting.view.unlockAudio);
  const room = ({
    player = {},
    asleep = false,
  }: { player?: Partial<MusicPlayerState>; asleep?: boolean } = {}) => {
    const music = new Store<MusicPlayerState>({
      mode: 'idle',
      buffering: false,
      fallback: null,
      needsGesture: false,
      driftMs: null,
      driftAvgMs: null,
      stalls: 0,
      aheadS: 0,
      ...player,
    });
    const media = {
      state: new Store({ status: 'connected', error: null }),
      micGap: new Store(null),
      platform: { mobile: false },
      audio: { blocked: new Store(asleep) },
      videoBlocked: new Store(false),
      music: { state: music },
      // Как `MediaSession.unlockAudio`: `music.retry()` в самом жесте снимает отказ плеера.
      unlockAudio: vi.fn(async () => {
        music.set({ ...music.get(), needsGesture: false, fallback: null });
        return true;
      }),
      unlockVideo: vi.fn(async () => {}),
    };
    const meeting = {
      ended: new Store<string | null>(null),
      invite: new Store(null),
      // Совет о фоне (`BackgroundNote`) смотрит, не привязана ли встреча к беседе (шаг 4б): у ссылки тогда нет смысла.
      snapshot: new Store({ titleLocked: false }),
      media,
    } as unknown as Meeting;
    return { meeting, media };
  };

  it('отказ автозапуска только у музыки с устройства — та же кнопка; нажатие будит звук, кнопка уходит', async () => {
    const { meeting, media } = room({ player: { mode: 'live', fallback: 'blocked', needsGesture: true } });
    const unlocked = vi.fn();
    render(<MediaUnlock meeting={meeting} sdkBlocked={false} onUnlocked={unlocked} />);
    fireEvent.click(screen.getByRole('button', { name: label() }));
    expect(media.unlockAudio).toHaveBeenCalledOnce();
    await waitFor(() => expect(unlocked).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button', { name: label() })).toBeNull();
  });

  it('отказа нет ни у кого — кнопки нет; у SDK или у своего контекста — есть', () => {
    render(<MediaUnlock meeting={room().meeting} sdkBlocked={false} onUnlocked={vi.fn()} />);
    expect(screen.queryByRole('button', { name: label() })).toBeNull();
    cleanup();
    render(<MediaUnlock meeting={room().meeting} sdkBlocked onUnlocked={vi.fn()} />);
    expect(screen.getByRole('button', { name: label() })).toBeInTheDocument();
    cleanup();
    render(<MediaUnlock meeting={room({ asleep: true }).meeting} sdkBlocked={false} onUnlocked={vi.fn()} />);
    expect(screen.getByRole('button', { name: label() })).toBeInTheDocument();
  });
});

/*
  Тихая строка над сценой (задача 7, 06.12.2026): удержание сигнала при живом пути (`holdNotice`) и
  восстановление сокета событий (`control === 'recovering'`) — одной строкой за раз, тем же элементом, что
  `control-banner`: без значка, без предупреждающего цвета и без отсчёта.
*/
describe('строка удержания над сценой', () => {
  const media = (extra: { signalHeld?: boolean; holdNotice?: boolean } = {}) => ({
    status: 'connected' as const,
    signalHeld: false,
    holdNotice: false,
    ...extra,
  });

  it('удержание с подсказкой — тихая строка про микрофон, камеру и показ', () => {
    render(<ControlNotice media={media({ signalHeld: true, holdNotice: true })} control="connected" />);
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(t(($) => $.meeting.view.signalHeld));
    expect(notice).toHaveClass('control-banner');
    expect(notice).toHaveAttribute('data-hold-notice');
    expect(notice.querySelector('svg')).toBeNull();
  });

  it('удержание без подсказки (первые секунды) — строки нет', () => {
    render(<ControlNotice media={media({ signalHeld: true })} control="connected" />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('удержание с подсказкой и восстановление сокета событий — одна строка с общим текстом', () => {
    render(<ControlNotice media={media({ signalHeld: true, holdNotice: true })} control="recovering" />);
    const notices = screen.getAllByRole('status');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toHaveTextContent(t(($) => $.meeting.view.signalHeldAll));
    expect(notices[0]).toHaveAttribute('data-hold-notice');
  });

  it('только сокет событий восстанавливается — прежняя строка, без признака удержания', () => {
    render(<ControlNotice media={media()} control="recovering" />);
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(t(($) => $.meeting.view.controlRecovering));
    expect(notice).not.toHaveAttribute('data-hold-notice');
  });

  it.each([
    ['только сокет событий', {}],
    ['и сокет, и сигнал медиа', { signalHeld: true, holdNotice: true }],
  ])(
    'нет связи (%s), а кого-то не слышно из-за ключей — одна плашка об этом, без обещаний и кнопок',
    (_, held) => {
      render(<ControlNotice media={media(held)} control="recovering" unkeyed />);
      const notices = screen.getAllByRole('status');
      expect(notices).toHaveLength(1);
      expect(notices[0]).toHaveTextContent(
        /^Нет связи с сервером\. Ключи шифрования обновятся, когда она вернётся, — до этого кого-то может быть не слышно\.$/,
      );
      expect(screen.queryByRole('button')).toBeNull();
    },
  );

  it('связь есть — о ключах говорит не эта строка', () => {
    render(<ControlNotice media={media()} control="connected" unkeyed />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('встреча восстанавливается (жёлтая плашка) — тихой строки нет', () => {
    render(
      <ControlNotice
        media={{ status: 'recovering', signalHeld: false, holdNotice: true }}
        control="recovering"
      />,
    );
    expect(screen.queryByRole('status')).toBeNull();
  });
});

/*
  Подсказка о пути (К2, 20.12.2026): связь идёт через VPN или по TCP, и видео от этого подвисает. Та же тихая
  строка, что удержание, — не тревога и не баннер: что происходит и что можно сделать. Её можно закрыть.
*/
describe('подсказка о пути над сценой', () => {
  const media = { status: 'connected' as const, signalHeld: false, holdNotice: false };

  it('путь бедствует — тихая строка с советом и кнопкой «Скрыть»', () => {
    const dismiss = vi.fn();
    render(<ControlNotice media={media} control="connected" pathHint onDismissPathHint={dismiss} />);
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(t(($) => $.meeting.view.pathHint));
    expect(notice).toHaveClass('control-banner');
    expect(notice).toHaveAttribute('data-path-hint');
    expect(notice.querySelector('svg')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t(($) => $.meeting.view.pathHintDismiss) }));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('в Telegram совет другой: VPN там нужен самому Telegram — открыть встречу в браузере', () => {
    render(<ControlNotice media={media} control="connected" pathHint telegram />);
    expect(screen.getByRole('status')).toHaveTextContent(t(($) => $.meeting.view.pathHintTelegram));
    expect(t(($) => $.meeting.view.pathHintTelegram)).not.toBe(t(($) => $.meeting.view.pathHint));
  });

  /*
    Ревью волны (20.12.2026): ядро с 20.12 в Москве, и большинству людей VPN для Cord уже не нужен, но у кого-то без
    него не открываются другие сервисы. Совет — попробовать, а не приказ «выключите».
  */
  it('совет мягкий: «попробуйте», а не «выключите»', () => {
    for (const text of [t(($) => $.meeting.view.pathHint), t(($) => $.meeting.view.pathHintTelegram)]) {
      expect(text).toMatch(/попробуйте/i);
      expect(text).not.toMatch(/выключите|отключите/i);
    }
  });

  it('пути хорошо — строки нет', () => {
    render(<ControlNotice media={media} control="connected" />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('удержание и восстановление сокета старше: строка одна, и она не про путь', () => {
    render(
      <ControlNotice media={{ ...media, signalHeld: true, holdNotice: true }} control="connected" pathHint />,
    );
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).not.toHaveAttribute('data-path-hint');
    cleanup();
    render(<ControlNotice media={media} control="recovering" pathHint />);
    expect(screen.getByRole('status')).toHaveTextContent(t(($) => $.meeting.view.controlRecovering));
    cleanup();
    render(<ControlNotice media={{ ...media, status: 'recovering' }} control="connected" pathHint />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

/*
  Конец встречи. В вебе — «На главную»: оттуда «Недавние» возвращают через `RoomApi.rejoin` с профилем. У встречи
  беседы Telegram (шаг 3) главной нет, а вернуться можно только через службу — «Вернуться во встречу» (её вход
  и есть возврат) и «Закрыть» вместо «На главную».
*/
describe('конец встречи', () => {
  it('в вебе — «На главную» и история', () => {
    const home = vi.fn();
    const history = vi.fn();
    render(
      <MeetingEnded reason="Встреча завершена" history="served" over onHome={home} onHistory={history} />,
    );
    expect(screen.getByRole('heading', { name: 'Встреча завершена' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: t(($) => $.meeting.view.home) }));
    expect(home).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: t(($) => $.meeting.view.return) })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t(($) => $.meeting.view.history) }));
    expect(history).toHaveBeenCalledOnce();
  });

  it('встреча беседы Telegram — «Вернуться во встречу» через Mini App и «Закрыть»', () => {
    const home = vi.fn();
    const back = vi.fn();
    render(
      <MeetingEnded
        reason="Доступ к встрече завершён"
        history="none"
        over={false}
        onHome={home}
        onHistory={vi.fn()}
        onReturn={back}
      />,
    );
    expect(screen.queryByRole('button', { name: t(($) => $.meeting.view.home) })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t(($) => $.meeting.view.return) }));
    expect(back).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: t(($) => $.common.close) }));
    expect(home).toHaveBeenCalledOnce();
  });
});

/*
  Что экран конца обещает (Р-171). Ядро отдаёт переписку и файлы тому, кто во встрече, а завершённую — сидевшим при
  завершении. Вышедшему остаётся прочитанное на этой странице — или ничего, и тогда кнопки «Открыть историю» нет:
  раньше она открывала пустой чат.
*/
describe('история на экране конца', () => {
  const HOUR = 3_600_000;
  const served = 'Сообщения и файлы доступны до окончания срока хранения.';
  const kept =
    'Переписка до вашего выхода осталась на этой странице. Новые сообщения и файлы — после возвращения во встречу.';
  const keptOver = 'Переписка до вашего выхода осталась на этой странице.';
  const comeBack = 'Чтобы читать переписку и файлы, вернитесь во встречу.';
  const message = (expiresAt = Date.now() + HOUR) =>
    ({ id: 'm1', participantId: 'a', name: 'Аня', text: 'привет', createdAt: 0, expiresAt }) as const;
  const file = { id: 'f1', name: 'план.pdf', completedAt: 1, expiresAt: Date.now() + HOUR } as Attachment;

  const ending = async ({
    messages = [],
    closedAt = null,
    messagesKept = false,
    over = closedAt != null,
    files = async () => [],
    chat = null,
  }: {
    messages?: Snapshot['messages'];
    closedAt?: number | null;
    messagesKept?: boolean;
    over?: boolean;
    files?: () => Promise<Attachment[]>;
    /** Переписка зашифрованной встречи; без неё встреча открытая. */
    chat?: ChatView | null;
  }) => {
    const api = { files: vi.fn(files) };
    const meeting = {
      admission: {
        ...{ roomId: 'room', participantId: 'self', credential: 'token' },
        snapshot: chat ? { e2ee: 2 } : {},
      },
      encryption: new Store(null),
      snapshot: new Store({ id: 'room', closedAt, participants: [], messages }),
      chat: new Store(chat),
      unstarted: new Store(null),
      ended: new Store('Конец'),
      messagesKept: new Store(messagesKept),
      over: new Store(over),
      api,
    } as unknown as Meeting;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EndedStage meeting={meeting} reason="Конец" onHome={vi.fn()} onHistory={vi.fn()} />
      </QueryClientProvider>,
    );
    await act(() => new Promise((done) => setTimeout(done, 20)));
    return api;
  };
  const button = () => screen.queryByRole('button', { name: 'Открыть историю' });
  /** На экране ровно одна фраза об истории — названная; `null` — ни одной. */
  const says = (phrase: string | null) => {
    const text = document.querySelector('.ended-stage p')!.textContent!;
    expect(text).toBe(`Спасибо за разговор.${phrase ?? ''}`);
  };

  it('сидел при завершении: переписку прислало ядро — прежняя фраза и кнопка', async () => {
    await ending({ closedAt: Date.now(), messages: [message()] });
    says(served);
    expect(button()).toBeVisible();
  });

  it('сидел при завершении, в чате одни файлы — то же: их список ядро отдаёт', async () => {
    await ending({ closedAt: Date.now(), files: async () => [file] });
    says(served);
    expect(button()).toBeVisible();
  });

  it('вышел, а прочитанное осталось: сказано, чего на странице нет, — и списка файлов у ядра не просят', async () => {
    const api = await ending({ messages: [message()], messagesKept: true });
    says(kept);
    expect(button()).toBeVisible();
    expect(api.files).not.toHaveBeenCalled();
  });

  it('исключён: снимка из-за двери нет, переписка — из последнего своего', async () => {
    const api = await ending({ messages: [message()] });
    says(kept);
    expect(button()).toBeVisible();
    expect(api.files).not.toHaveBeenCalled();
  });

  it('вышел раньше, а встречу потом завершили: возвращаться некуда — о возвращении ни слова', async () => {
    await ending({ closedAt: Date.now(), messages: [message()], messagesKept: true });
    says(keptOver);
    expect(button()).toBeVisible();
  });

  it('показать нечего — кнопки нет, а читать зовут обратно во встречу', async () => {
    await ending({});
    says(comeBack);
    expect(button()).toBeNull();
  });

  it('прочитанное вышло по сроку — показать тоже нечего', async () => {
    await ending({ messages: [message(Date.now() - 1)] });
    says(comeBack);
    expect(button()).toBeNull();
  });

  it('встреча завершена, и показать нечего — ни истории, ни возвращения экран не обещает', async () => {
    await ending({ closedAt: Date.now() });
    says(null);
    expect(button()).toBeNull();
  });

  it('комнаты уже нет — то же', async () => {
    await ending({ over: true });
    says(null);
    expect(button()).toBeNull();
  });

  const row = (body: ChatBody): ChatRow => ({
    ...{ kind: 'message', id: 'm1', author: 'a', own: false, name: 'Аня', linked: true, at: 0 },
    body,
  });
  it.each([
    ['вышел из идущей', null],
    ['встречу завершили', Date.now()],
  ])(
    'зашифрованная, %s: прочитанное осталось на странице — без обещаний о сроке, файлах и возвращении',
    async (_, closedAt) => {
      const rows = [row({ state: 'unreadable' }), row({ state: 'text', text: 'привет' })];
      const api = await ending({ closedAt, chat: { rows, earlier: 'none', before: null } });
      says(keptOver);
      expect(button()).toBeVisible();
      expect(api.files).not.toHaveBeenCalled();
    },
  );

  it('зашифрованная, и прочитать не удалось ничего — показать нечего, обещать тоже', async () => {
    const rows = [row({ state: 'unreadable' }), row({ state: 'newer' })];
    await ending({ chat: { rows, earlier: 'none', before: { count: 3, why: 'code' } } });
    says(null);
    expect(button()).toBeNull();
  });
});

/*
  «Выйти» из встречи. Веб уходит на главную сразу: страница живёт, и запрос ухода доходит сам. Mini App Telegram
  закрывает WebView вместе с запросами страницы — ему отдаётся сам уход, чтобы закрыть окно только после него.
*/
describe('«Выйти»', () => {
  it('в вебе — уход и сразу на главную', () => {
    const leave = vi.fn(() => new Promise<void>(() => {}));
    const home = vi.fn();
    leaveThen({ leave }, home);
    expect(leave).toHaveBeenCalledOnce();
    expect(home).toHaveBeenCalledOnce();
  });

  it('в Mini App — уход отдаётся оболочке, на главную не уходит', () => {
    const left = Promise.resolve();
    const home = vi.fn();
    const closeAfter = vi.fn();
    leaveThen({ leave: () => left }, home, closeAfter);
    expect(closeAfter).toHaveBeenCalledWith(left);
    expect(home).not.toHaveBeenCalled();
  });
});
