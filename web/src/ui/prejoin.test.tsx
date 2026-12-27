// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, publicApi } from '../api/client';
import { accountApi } from '../core/telegram-account';
import { noteChat } from '../core/chat-shelf';
import { noteName, secretFor, typedName } from '../core/meeting-mode';
import { setAutoJoin } from '../core/favorites';
import { Prejoin } from './Prejoin';
import { MANUAL_NODE_KEY, setManualNode } from '../core/node-choice';
import { nodeProbe } from '../media/node-probe';

vi.mock('../api/client', async (load) => ({
  ...(await load<typeof import('../api/client')>()),
  prepareHuman: vi.fn(),
  publicApi: { create: vi.fn(), join: vi.fn(), joinCode: vi.fn() },
}));
// Модуль встречи предвход только подгружает заранее — здесь он не нужен.
vi.mock('../media/session', () => ({}));

/*
  Предвход (R72–R74): без пояснений и «айбрау», «Кто может войти» — сегментом, интеграции —
  переключателем, отказ устройства — строкой под превью и только после отказа; окно «Перед
  разговором» — окно набора с качеством сегментами 720 / 1080 / 1440 и 30 / 60 (R78).
*/

/** Поток предпросмотра: в jsdom `MediaStream` нет — хватает пустого набора дорожек. */
class FakeStream {
  private tracks: MediaStreamTrack[] = [];
  getTracks = () => this.tracks;
  getVideoTracks = () => this.tracks.filter((track) => track.kind === 'video');
  getAudioTracks = () => this.tracks.filter((track) => track.kind === 'audio');
  addTrack = (track: MediaStreamTrack) => void this.tracks.push(track);
  removeTrack = (track: MediaStreamTrack) => void (this.tracks = this.tracks.filter((t) => t !== track));
}

beforeEach(() => {
  vi.stubGlobal('MediaStream', FakeStream);
  localStorage.clear();
  setManualNode(null);
  localStorage.setItem('cord:name', 'Ника');
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      enumerateDevices: vi.fn(async () => []),
      getUserMedia: vi.fn(async () => {
        throw new DOMException('denied', 'NotAllowedError');
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const show = (onJoin = vi.fn()) => {
  render(<Prejoin destination={null} onBack={vi.fn()} onJoin={onJoin} />);
  return onJoin;
};

describe('предвход', () => {
  it('имя уже известно — курсор никуда не ставится', () => {
    show();
    expect(screen.getByLabelText('Ваше имя')).toHaveValue('Ника');
    expect(document.body).toHaveFocus();
  });

  it('первый вход: имени нет — курсор в поле имени; введённое запомнено, и в следующий раз курсора нет', () => {
    localStorage.removeItem('cord:name');
    show();
    const field = screen.getByLabelText('Ваше имя');
    expect(field).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Начать встречу' })).toBeDisabled();
    fireEvent.change(field, { target: { value: 'Ника' } });
    cleanup();
    show();
    expect(screen.getByLabelText('Ваше имя')).toHaveValue('Ника');
    expect(document.body).toHaveFocus();
  });

  it('новая встреча: «Кто может войти» — сегмент, интеграции — переключатель, без пояснений', () => {
    show();
    expect(screen.getByRole('heading', { level: 1, name: 'Готовы к разговору?' })).toBeInTheDocument();
    expect(screen.getByLabelText('Название встречи')).toHaveValue('Наша встреча');
    const access = screen.getByRole('radiogroup', { name: 'Кто может войти' });
    expect(within(access).getByRole('radio', { name: 'Сразу по ссылке' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(within(access).getByRole('radio', { name: 'С подтверждения' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(screen.getByRole('switch', { name: 'Разрешить интеграции всем участникам' })).toBeChecked();
    expect(screen.queryByRole('checkbox')).toBeNull();
    // R74: ни «айбрау», ни советов, ни «поменять можно потом».
    for (const text of [
      'НОВАЯ ВСТРЕЧА',
      /Проверьте, как вас видят/,
      /Название можно будет поменять/,
      /Это можно поменять и потом/,
      /рекомендуем наушники/,
      /Иначе кинозал и музыку/,
      /Ссылка и QR/,
      /Разрешение потребуется/,
    ])
      expect(screen.queryByText(text)).toBeNull();
    expect(screen.getByRole('button', { name: 'Начать встречу' })).toBeEnabled();
  });

  it('выбор «С подтверждения» и выключенные интеграции уходят в команду создания', async () => {
    vi.mocked(publicApi.create).mockResolvedValue({ roomId: 'r' } as never);
    const onJoin = show();
    fireEvent.click(screen.getByRole('radio', { name: 'С подтверждения' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Разрешить интеграции всем участникам' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' }));
    });
    expect(publicApi.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Ника', approvalRequired: true, integrationsAllowed: false }),
      undefined,
    );
    expect(onJoin).toHaveBeenCalledWith({ roomId: 'r' }, expect.objectContaining({ micOn: false }));
  });

  it('узел, выбранный руками в настройках, виден до создания, уходит с manual: true и сбрасывается в «Авто» (R200)', async () => {
    vi.spyOn(nodeProbe, 'refresh').mockResolvedValue({ at: 1, node: 'fra', measures: [] });
    nodeProbe.schedule([
      {
        id: 'fra',
        title: { ru: 'Франкфурт' },
        rtcUrl: 'wss://fra',
        probeUrl: 'https://fra',
        control: true,
        country: 'DE',
      },
      {
        id: 'hel',
        title: { ru: 'Хельсинки' },
        rtcUrl: 'wss://hel',
        probeUrl: 'https://hel',
        control: false,
        country: 'FI',
      },
    ]);
    vi.spyOn(nodeProbe, 'preferred').mockResolvedValue({ node: 'fra', measures: [] });
    vi.mocked(publicApi.create).mockResolvedValue({ roomId: 'r' } as never);
    setManualNode('hel');
    show();
    const note = screen.getByTestId('prejoin-server');
    expect(note).toHaveTextContent('Сервер: Хельсинки · выбран вручную');
    expect(note.querySelector('.ui-flag[data-country="FI"]')).not.toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' }));
    });
    expect(publicApi.create).toHaveBeenCalledWith(
      expect.objectContaining({ preferredNode: 'hel', manual: true }),
      undefined,
    );
    fireEvent.click(within(note).getByRole('button', { name: 'Авто' }));
    expect(screen.queryByTestId('prejoin-server')).not.toBeInTheDocument();
    expect(localStorage.getItem(MANUAL_NODE_KEY)).toBeNull();
    nodeProbe.schedule([]);
  });

  it('вход по коду — только имя: ни названия, ни доступа, ни интеграций', () => {
    render(<Prejoin destination={{ kind: 'code', code: '123456789' }} onBack={vi.fn()} onJoin={vi.fn()} />);
    expect(screen.queryByLabelText('Название встречи')).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Кто может войти' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getByRole('button', { name: 'Войти во встречу' })).toBeInTheDocument();
  });

  it('отказ камеры — строкой под превью с «Поддержкой», а не в форме', async () => {
    show();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Включить камеру' }));
    });
    const alert = screen.getByRole('alert');
    // Отказ браузера — словами о самом устройстве, а не «NotAllowedError» (R180).
    expect(alert).toHaveTextContent(/Нет доступа к камере/);
    expect(alert.closest('.prejoin-preview')).not.toBeNull();
    expect(within(alert).getByRole('button', { name: 'Поддержка' })).toBeInTheDocument();
  });

  it('телефон: превью — фронтальная, хотя запомнена задняя; её и показывает список, и берёт встреча (Р-35)', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    localStorage.setItem('cord:preferences:v1', JSON.stringify({ devices: { camera: 'back-camera' } }));
    const front = {
      kind: 'video',
      stop: vi.fn(),
      getSettings: () => ({ deviceId: 'front-camera', facingMode: 'user' }),
    };
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    getUserMedia.mockResolvedValue({ getTracks: () => [front], getVideoTracks: () => [front] } as never);
    vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([
      { kind: 'videoinput', deviceId: 'front-camera', label: 'Передняя камера', groupId: '' },
      { kind: 'videoinput', deviceId: 'back-camera', label: 'Задняя камера', groupId: '' },
    ] as never);
    vi.mocked(publicApi.create).mockResolvedValue({ roomId: 'r' } as never);
    const onJoin = show();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Включить камеру' }));
    });
    const asked = getUserMedia.mock.calls[0]![0]!.video as MediaTrackConstraints;
    expect(asked).toMatchObject({ facingMode: 'user' });
    expect(asked.deviceId).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Настройки предпросмотра' }));
    const dialog = await screen.findByRole('dialog', { name: 'Перед разговором' }, { timeout: 5000 });
    expect(within(dialog).getByRole('combobox', { name: 'Камера' })).toHaveValue('front-camera');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' }));
    });
    expect(onJoin).toHaveBeenCalledWith(
      { roomId: 'r' },
      expect.objectContaining({ cameraOn: true, camera: 'front-camera' }),
    );
  });

  it('включённый здесь микрофон уходит во встречу той же дорожкой, без второго захвата (R160)', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const microphone = { kind: 'audio', readyState: 'live', stop: vi.fn(), getSettings: () => ({}) };
    const camera = { kind: 'video', readyState: 'live', stop: vi.fn(), getSettings: () => ({}) };
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    getUserMedia
      .mockResolvedValueOnce({ getTracks: () => [microphone] } as never)
      .mockResolvedValueOnce({ getTracks: () => [camera], getVideoTracks: () => [camera] } as never);
    vi.mocked(publicApi.create).mockResolvedValue({ roomId: 'r' } as never);
    const onJoin = show();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Включить микрофон' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Включить камеру' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' }));
    });
    expect(onJoin).toHaveBeenCalledWith(
      { roomId: 'r' },
      expect.objectContaining({ micOn: true, cameraOn: true, microphoneTrack: microphone }),
    );
    // Микрофон не останавливается — его публикует встреча; превью камеры — останавливается.
    expect(microphone.stop).not.toHaveBeenCalled();
    expect(camera.stop).toHaveBeenCalled();
    cleanup();
    expect(microphone.stop).not.toHaveBeenCalled();
  });

  it('телефон: камеру выбрали в списке до включения — включается она, а не фронтальная', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const back = {
      kind: 'video',
      stop: vi.fn(),
      getSettings: () => ({ deviceId: 'back-camera', facingMode: 'environment' }),
    };
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    getUserMedia.mockResolvedValue({ getTracks: () => [back], getVideoTracks: () => [back] } as never);
    vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([
      { kind: 'videoinput', deviceId: 'front-camera', label: 'Передняя камера', groupId: '' },
      { kind: 'videoinput', deviceId: 'back-camera', label: 'Задняя камера', groupId: '' },
    ] as never);
    vi.mocked(publicApi.create).mockResolvedValue({ roomId: 'r' } as never);
    const onJoin = show();
    fireEvent.click(screen.getByRole('button', { name: 'Настройки предпросмотра' }));
    const dialog = await screen.findByRole('dialog', { name: 'Перед разговором' }, { timeout: 5000 });
    const select = within(dialog).getByRole('combobox', { name: 'Камера' });
    await vi.waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(3));
    fireEvent.change(select, { target: { value: 'back-camera' } });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Включить камеру' }));
    });
    const asked = getUserMedia.mock.calls[0]![0]!.video as MediaTrackConstraints;
    expect(asked).toMatchObject({ deviceId: 'back-camera' });
    expect(asked.facingMode).toBeUndefined();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' }));
    });
    expect(onJoin).toHaveBeenCalledWith(
      { roomId: 'r' },
      expect.objectContaining({ cameraOn: true, camera: 'back-camera' }),
    );
  });

  it('«Перед разговором» — окно набора; качество камеры по умолчанию 480p · 30 сегментами (R72, R78)', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Настройки предпросмотра' }));
    const dialog = await screen.findByRole('dialog', { name: 'Перед разговором' }, { timeout: 5000 });
    expect(dialog).toHaveClass('ui-dialog');
    expect(within(dialog).getByRole('combobox', { name: 'Микрофон' })).toBeInTheDocument();
    const camera = within(dialog).getByRole('radiogroup', { name: 'Камера: качество' });
    expect(within(camera).getByRole('radio', { name: '480p' })).toHaveAttribute('aria-checked', 'true');
    const fps = within(dialog).getByRole('radiogroup', { name: 'Камера: частота кадров' });
    expect(within(fps).getByRole('radio', { name: '30 fps' })).toHaveAttribute('aria-checked', 'true');
    // Без «Чужого видео» и без подзаголовка про сохранение настроек.
    expect(within(dialog).queryByText(/сохраняются на этом устройстве/)).toBeNull();
    expect(within(dialog).queryByRole('combobox', { name: /Качество приёма/ })).toBeNull();
  });
});

/*
  Шаг 6 (задача 7): вход во встречу из аккаунта Telegram — через службу (`web/enter`), с целью: `room` — встреча
  полки (имя — с экрана входа, как всегда), `place` — встреча беседы (имя из Telegram, поле закрыто). Отказ «вы уже
  во встрече» — прежнее окно выбора; «Выйти оттуда и войти сюда» — тот же вход с `leave`.
*/
describe('предвход: вход из аккаунта Telegram', () => {
  const ROOM = '00000000-0000-4000-8000-000000000001';
  const admitted = { roomId: ROOM } as never;

  it('цель room — accountApi.enter с целью, именем и commandId; название — встречи', async () => {
    const enter = vi.spyOn(accountApi, 'enter').mockResolvedValue(admitted);
    const onJoin = vi.fn();
    render(
      <Prejoin
        destination={{ kind: 'account', target: { room: ROOM }, title: 'Планёрка' }}
        onBack={vi.fn()}
        onJoin={onJoin}
      />,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Планёрка' })).toBeInTheDocument();
    expect(screen.getByLabelText('Ваше имя')).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Войти во встречу' }));
    });
    expect(enter).toHaveBeenCalledWith({ room: ROOM }, 'Ника', expect.any(String), undefined);
    expect(publicApi.joinCode).not.toHaveBeenCalled();
    expect(publicApi.create).not.toHaveBeenCalled();
    expect(onJoin).toHaveBeenCalledWith(admitted, expect.objectContaining({ micOn: false }));
    // Имя, которое набрал человек, встреча узнает раньше, чем откроется: его она и подпишет (Р-194).
    expect(typedName(ROOM)).toBe('Ника');
  });

  it('встреча беседы — сразу, без экрана входа: автоподключение у бесед включено само; своё имя не меняется', async () => {
    localStorage.setItem('cord:name', 'Своё имя');
    noteName(ROOM, 'Прежнее');
    const enter = vi.spyOn(accountApi, 'enter').mockResolvedValue(admitted);
    const onJoin = vi.fn();
    await act(async () => {
      render(
        <Prejoin
          destination={{ kind: 'account', target: { place: 'pAAAA' }, title: 'Семья' }}
          onBack={vi.fn()}
          onJoin={onJoin}
        />,
      );
    });
    expect(enter).toHaveBeenCalledExactlyOnceWith({ place: 'pAAAA' }, '', expect.any(String), undefined);
    expect(onJoin).toHaveBeenCalledWith(admitted, expect.objectContaining({ micOn: true, cameraOn: false }));
    expect(localStorage.getItem('cord:name')).toBe('Своё имя');
    // Здесь имя законно даёт служба: набранного человеком нет.
    expect(typedName(ROOM)).toBeNull();
  });

  it('обычная встреча, открытая из аккаунта, входит сама, если автоподключение включено у неё', async () => {
    localStorage.setItem('cord:name', 'Анна');
    setAutoJoin(ROOM, true);
    const enter = vi.spyOn(accountApi, 'enter').mockResolvedValue(admitted);
    const onJoin = vi.fn();
    await act(async () => {
      render(
        <Prejoin
          destination={{ kind: 'account', target: { room: ROOM }, title: 'Планёрка' }}
          onBack={vi.fn()}
          onJoin={onJoin}
        />,
      );
    });
    expect(enter).toHaveBeenCalledExactlyOnceWith({ room: ROOM }, 'Анна', expect.any(String), undefined);
    expect(onJoin).toHaveBeenCalledOnce();
  });

  it('цель place — поле имени закрыто и подписано «Имя — из Telegram»; имя службе не уходит', async () => {
    noteChat('pAAAA', { ask: true });
    const enter = vi.spyOn(accountApi, 'enter').mockResolvedValue(admitted);
    render(
      <Prejoin
        destination={{ kind: 'account', target: { place: 'pAAAA' }, title: 'Семья' }}
        onBack={vi.fn()}
        onJoin={vi.fn()}
      />,
    );
    const name = screen.getByLabelText('Ваше имя');
    expect(name).toBeDisabled();
    expect(name).toHaveAccessibleDescription('Имя — из Telegram');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Войти во встречу' }));
    });
    expect(enter).toHaveBeenCalledWith({ place: 'pAAAA' }, '', expect.any(String), undefined);
  });

  it('цель place на устройстве без сохранённого имени — «Войти во встречу» нажимается', async () => {
    localStorage.removeItem('cord:name');
    noteChat('pAAAA', { ask: true });
    const enter = vi.spyOn(accountApi, 'enter').mockResolvedValue(admitted);
    const onJoin = vi.fn();
    render(
      <Prejoin
        destination={{ kind: 'account', target: { place: 'pAAAA' }, title: 'Семья' }}
        onBack={vi.fn()}
        onJoin={onJoin}
      />,
    );
    const join = screen.getByRole('button', { name: 'Войти во встречу' });
    expect(join).toBeEnabled();
    await act(async () => {
      fireEvent.click(join);
    });
    expect(enter).toHaveBeenCalledWith({ place: 'pAAAA' }, '', expect.any(String), undefined);
    expect(onJoin).toHaveBeenCalledOnce();
    // Цель room без имени — по-прежнему ждёт имя.
    cleanup();
    render(
      <Prejoin
        destination={{ kind: 'account', target: { room: ROOM }, title: 'Планёрка' }}
        onBack={vi.fn()}
        onJoin={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Войти во встречу' })).toBeDisabled();
  });

  it('отказ ALREADY_IN_MEETING — прежнее окно; «Выйти оттуда и войти сюда» — тот же вход с leave', async () => {
    const enter = vi
      .spyOn(accountApi, 'enter')
      .mockRejectedValueOnce(
        new ApiError(409, 'ALREADY_IN_MEETING', 'Вы уже во встрече', {
          code: 'ALREADY_IN_MEETING',
          roomId: 'other-room',
          title: 'Вечер с друзьями',
        }),
      )
      .mockResolvedValue(admitted);
    const onJoin = vi.fn();
    render(
      <Prejoin
        destination={{ kind: 'account', target: { room: ROOM }, title: 'Планёрка' }}
        onBack={vi.fn()}
        onJoin={onJoin}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Войти во встречу' }));
    });
    expect(await screen.findByRole('dialog', { name: 'Вы уже во встрече «Вечер с друзьями»' })).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Выйти оттуда и войти сюда' }));
    });
    expect(enter).toHaveBeenLastCalledWith({ room: ROOM }, 'Ника', expect.any(String), 'other-room');
    expect(onJoin).toHaveBeenCalledOnce();
  });

  describe('все серверы заняты (Р-167)', () => {
    const full = () => new ApiError(503, 'SERVERS_FULL', 'Все серверы сейчас заняты', {}, 30);
    const created = { roomId: ROOM, inviteUrl: null, snapshot: { code: 'x' } } as never;
    beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
    afterEach(() => vi.useRealTimers());

    const start = async () => {
      fireEvent.change(screen.getByLabelText('Название встречи'), { target: { value: 'Планёрка' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' }));
      });
      return screen.findByRole('dialog', { name: 'Все серверы сейчас заняты' });
    };

    it('окно вместо строки ошибки; пробует само тем же именем, названием и commandId', async () => {
      vi.mocked(publicApi.create).mockRejectedValueOnce(full()).mockResolvedValue(created);
      const onJoin = show();
      const dialog = await start();
      expect(within(dialog).getByRole('button', { name: 'Попробовать сейчас' })).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(46_000));
      expect(publicApi.create).toHaveBeenCalledTimes(2);
      const [first, second] = vi.mocked(publicApi.create).mock.calls;
      expect(second![0]).toEqual(first![0]);
      expect(first![0]).toMatchObject({ name: 'Ника', title: 'Планёрка' });
      expect(onJoin).toHaveBeenCalledOnce();
    });

    it('«Не ждать» — форма как была, попыток больше нет', async () => {
      vi.mocked(publicApi.create).mockRejectedValue(full());
      show();
      const dialog = await start();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Не ждать' }));
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(publicApi.create).toHaveBeenCalledOnce();
      expect(screen.getByLabelText('Название встречи')).toHaveValue('Планёрка');
      expect(screen.getByLabelText('Ваше имя')).toHaveValue('Ника');
    });

    it('другой отказ повтора закрывает окно и говорит сам', async () => {
      vi.mocked(publicApi.create)
        .mockRejectedValueOnce(full())
        .mockRejectedValue(new ApiError(429, 'RATE_LIMITED', 'Слишком часто'));
      show();
      const dialog = await start();
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Попробовать сейчас' }));
      });
      expect(await screen.findByRole('alert')).toHaveTextContent('Слишком часто');
      expect(screen.queryByRole('dialog', { name: 'Все серверы сейчас заняты' })).toBeNull();
    });

    it('автовход тоже ждёт в окне, а не остаётся на «Входим»', async () => {
      const enter = vi.spyOn(accountApi, 'enter').mockRejectedValueOnce(full()).mockResolvedValue(created);
      const onJoin = vi.fn();
      render(
        <Prejoin
          destination={{ kind: 'account', target: { place: 'p-1' }, title: 'ДОТА' }}
          onBack={vi.fn()}
          onJoin={onJoin}
        />,
      );
      expect(await screen.findByRole('dialog', { name: 'Все серверы сейчас заняты' })).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(46_000));
      expect(enter).toHaveBeenCalledTimes(2);
      expect(onJoin).toHaveBeenCalledOnce();
    });
  });
});

describe('шифрованная встреча (Р-194)', () => {
  const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
  /** Сервер создал встречу; `e2ee` — назвал её шифрованной. */
  const created = (snapshot: object = { e2ee: 1 }) =>
    ({
      ...{ roomId: ROOM, participantId: 'me', credential: 'me.secret' },
      inviteUrl: `https://cord.test/join/${ROOM}#invite=${'a'.repeat(43)}`,
      snapshot: { code: '123456789', ...snapshot },
    }) as never;
  beforeEach(() => void vi.spyOn(nodeProbe, 'preferred').mockResolvedValue({ node: null, measures: [] }));
  const start = async () => {
    const onJoin = show();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' })));
    return onJoin;
  };
  const body = () => vi.mocked(publicApi.create).mock.calls[0]![0];
  /** Запросы экрана. Сводка о странице уходит по своему сроку и на медленной машине попадает в любой тест — не о ней речь. */
  const asked = (fetched: { mock: { calls: unknown[][] } }) =>
    fetched.mock.calls.filter(([url]) => url !== '/api/v1/t');

  it('без служебного флага запрос создания — прежний, знак в знак', async () => {
    vi.mocked(publicApi.create).mockResolvedValue(created({}));
    const onJoin = await start();
    expect(JSON.stringify(body())).toBe(
      JSON.stringify({
        commandId: body().commandId,
        ...{ title: 'Наша встреча', name: 'Ника', approvalRequired: false, integrationsAllowed: true },
      }),
    );
    expect(onJoin).toHaveBeenCalledOnce();
  });

  it('под флагом просит шифрованную; новый секрет — только на устройстве и в ссылке из буфера', async () => {
    localStorage.setItem('cord:dev:e2ee', '1');
    const clipboard = { writeText: vi.fn(async () => {}) };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    vi.mocked(publicApi.create).mockResolvedValue(created());
    const onJoin = await start();
    expect(body()).toMatchObject({ e2ee: true, title: 'Наша встреча' });
    const secret = secretFor(ROOM)!;
    expect(secret.k).toHaveLength(22);
    expect(JSON.stringify(vi.mocked(publicApi.create).mock.calls)).not.toContain(secret.k);
    expect(asked(fetched)).toEqual([]);
    expect(JSON.stringify(fetched.mock.calls)).not.toContain(secret.k);
    expect(onJoin.mock.calls[0]![0].inviteUrl).not.toContain(secret.k);
    expect(clipboard.writeText).toHaveBeenCalledWith(
      `https://cord.test/join/${ROOM}#invite=${'a'.repeat(43)}&k=${secret.k}`,
    );
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  });

  it('просили шифрованную, а сервер создал открытую — она закрыта этим же пропуском, и внутрь не идём', async () => {
    localStorage.setItem('cord:dev:e2ee', '1');
    const command = vi.fn(async (_: string, __: RequestInit) => new Response('{}'));
    vi.stubGlobal('fetch', command);
    vi.mocked(publicApi.create).mockResolvedValue({ ...(created({}) as object), roomId: 'open' } as never);
    const onJoin = await start();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Сервер не создал зашифрованную встречу. Встреча не начата',
    );
    expect(onJoin).not.toHaveBeenCalled();
    expect(asked(command)).toHaveLength(1);
    const [url, init] = asked(command)[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/rooms/open/commands');
    expect(JSON.parse(String(init.body))).toMatchObject({ type: 'close' });
    expect(init.headers).toMatchObject({ Authorization: 'Bearer me.secret' });
    expect(secretFor('open')).toBeNull();
  });

  it('отказ «нужно умение шифровать» — словами входа, а не каталога ошибок', async () => {
    const refusal = new ApiError(409, 'E2EE_CLIENT_REQUIRED', 'Слова каталога ошибок');
    vi.mocked(publicApi.join).mockRejectedValue(refusal);
    render(
      <Prejoin
        destination={{ kind: 'invite', roomId: ROOM, invite: 'i' }}
        onBack={vi.fn()}
        onJoin={vi.fn()}
      />,
    );
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Войти во встречу' })));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Не удалось начать шифрование: оно не успело подготовиться. Попробуйте ещё раз',
    );
  });
});
