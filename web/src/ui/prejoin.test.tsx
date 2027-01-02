// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, publicApi } from '../api/client';
import { accountApi } from '../core/telegram-account';
import { noteChat } from '../core/chat-shelf';
import * as encryption from '../core/meeting-encryption';
import {
  type MeetingKind,
  noteLinkSecret,
  noteName,
  rememberMode,
  secretFor,
  typedName,
} from '../core/meeting-mode';
import { setAutoJoin } from '../core/favorites';
import type { Destination } from '../core/invitation';
import { Prejoin } from './Prejoin';
import { MANUAL_NODE_KEY, setManualNode } from '../core/node-choice';
import { nodeProbe } from '../media/node-probe';

vi.mock('../api/client', async (load) => ({
  ...(await load<typeof import('../api/client')>()),
  prepareHuman: vi.fn(),
  publicApi: { capabilities: vi.fn(), create: vi.fn(), join: vi.fn(), joinCode: vi.fn() },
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

const show = (kind: MeetingKind = 'open', onJoin = vi.fn()) => {
  render(<Prejoin destination={null} kind={kind} onBack={vi.fn()} onJoin={onJoin} />);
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
      inviteUrl: `${location.origin}/join/${ROOM}#invite=${'a'.repeat(43)}`,
      snapshot: { code: '123456789', ...snapshot },
    }) as never;
  beforeEach(() => void vi.spyOn(nodeProbe, 'preferred').mockResolvedValue({ node: null, measures: [] }));
  afterEach(() => {
    encryption.encryptionOffered.set('off');
    encryption.encryptionAbility.set('off');
  });
  /** Сервер такие встречи предлагает, страница умеет. */
  const ready = () => {
    encryption.encryptionOffered.set('optin');
    encryption.encryptionAbility.set('ok');
  };
  const start = async (kind: MeetingKind) => {
    const onJoin = show(kind);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' })));
    return onJoin;
  };
  const body = () => vi.mocked(publicApi.create).mock.calls[0]![0];
  /** Запросы экрана. Сводка о странице уходит по своему сроку и на медленной машине попадает в любой тест — не о ней речь. */
  const asked = (fetched: { mock: { calls: unknown[][] } }) =>
    fetched.mock.calls.filter(([url]) => url !== '/api/v1/t');

  it('служебный флаг разработчика встреч не создаёт: обычная остаётся обычной', async () => {
    localStorage.setItem('cord:dev:e2ee', '1');
    ready();
    vi.mocked(publicApi.create).mockResolvedValue(created({}));
    const onJoin = await start('open');
    expect(body()).toMatchObject({ e2ee: false });
    expect(onJoin).toHaveBeenCalledOnce();
  });

  it('просит шифрованную; новый секрет — только на устройстве и в ссылке из буфера', async () => {
    ready();
    const clipboard = { writeText: vi.fn(async () => {}) };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    vi.mocked(publicApi.create).mockResolvedValue(created());
    const onJoin = await start('sealed');
    expect(body()).toMatchObject({ e2ee: true, title: 'Наша встреча' });
    const secret = secretFor(ROOM)!;
    expect(secret.k).toHaveLength(22);
    expect(JSON.stringify(vi.mocked(publicApi.create).mock.calls)).not.toContain(secret.k);
    expect(asked(fetched)).toEqual([]);
    expect(JSON.stringify(fetched.mock.calls)).not.toContain(secret.k);
    expect(onJoin.mock.calls[0]![0].inviteUrl).not.toContain(secret.k);
    expect(clipboard.writeText).toHaveBeenCalledWith(
      `${location.origin}/join/${ROOM}#invite=${'a'.repeat(43)}&k=${secret.k}`,
    );
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    // Вошли (это делает `App`) — и чужая ссылка в эту встречу секрета, сделанного для неё здесь, уже не меняет.
    rememberMode(ROOM, 1);
    noteLinkSecret(ROOM, { k: 'Wi1zdHJhbmdlci1zZWNyZQ', kg: null });
    expect(secretFor(ROOM)).toEqual(secret);
  });

  it('просили шифрованную, а сервер создал открытую — она закрыта этим же пропуском, и внутрь не идём', async () => {
    ready();
    const command = vi.fn(async (_: string, __: RequestInit) => new Response('{}'));
    vi.stubGlobal('fetch', command);
    vi.mocked(publicApi.create).mockResolvedValue({ ...(created({}) as object), roomId: 'open' } as never);
    const onJoin = await start('sealed');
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

  /** Встреча, в которой это устройство уже было: новой она быть не может (Р-196). */
  describe('создавали, а сервер назвал знакомую встречу — не создана; из неё выходят, а не закрывают её', () => {
    const KNOWN = '60616263-6465-6667-6869-6a6b6c6d6e6f';
    const own = { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null };
    const known = (e2ee?: number) =>
      ({ ...(created(e2ee === undefined ? {} : { e2ee }) as object), roomId: KNOWN }) as never;
    it.each<[string, MeetingKind, number | undefined, string]>([
      ['шифрованную', 'sealed', 1, 'Сервер не создал зашифрованную встречу. Встреча не начата'],
      [
        'шифрованную, и та открыта',
        'sealed',
        undefined,
        'Сервер не создал зашифрованную встречу. Встреча не начата',
      ],
      ['обычную', 'open', 1, 'Не удалось войти во встречу — попробуйте ещё раз'],
    ])('%s', async (_, kind, e2ee, words) => {
      noteLinkSecret(KNOWN, own);
      rememberMode(KNOWN, 1, { typed: '700700700' });
      ready();
      const clipboard = { writeText: vi.fn(async () => {}) };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
      const command = vi.fn(async (_: string, __: RequestInit) => new Response('{}'));
      vi.stubGlobal('fetch', command);
      vi.mocked(publicApi.create).mockResolvedValue(known(e2ee));
      const onJoin = await start(kind);
      expect(await screen.findByRole('alert')).toHaveTextContent(words);
      expect(onJoin).not.toHaveBeenCalled();
      const sent = asked(command) as [string, RequestInit][];
      expect(sent.map(([url, { body }]) => [url, JSON.parse(String(body)).type])).toEqual([
        [`/api/v1/rooms/${KNOWN}/commands`, 'leave'],
      ]);
      expect(secretFor(KNOWN)).toEqual(own);
      expect(clipboard.writeText).not.toHaveBeenCalled();
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      // Прежняя команда исполнена той самой встречей: следующее нажатие просит другую.
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' })));
      const [first, second] = vi.mocked(publicApi.create).mock.calls;
      expect(second![0].commandId).not.toBe(first![0].commandId);
    });
  });

  it('ответ о созданной потерялся — та же команда приносит её же, и в неё входят', async () => {
    ready();
    const roomId = '70717273-7475-7677-7879-7a7b7c7d7e7f';
    vi.mocked(publicApi.create)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ ...(created() as object), roomId } as never);
    const onJoin = await start('sealed');
    expect(onJoin).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' })));
    const [first, second] = vi.mocked(publicApi.create).mock.calls;
    expect(second![0].commandId).toBe(first![0].commandId);
    expect(onJoin).toHaveBeenCalledOnce();
    expect(secretFor(roomId)?.k).toHaveLength(22);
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

describe('вид встречи выбран на главной (Р-210)', () => {
  const ROOM = '20212223-2425-2627-2829-2a2b2c2d2e2f';
  const ON =
    'Войти в такую встречу пока можно только с компьютера, из свежей версии Chrome, Яндекс Браузера, Edge или Firefox. Чат, файлы и доска в ней выключены';
  const CANNOT =
    'Сквозное шифрование пока работает только на компьютере, в свежей версии Chrome, Яндекс Браузера, Edge или Firefox';
  const NOT_CREATED = 'Сервер не создал зашифрованную встречу. Встреча не начата';
  const NOT_OFFERED = 'Сервер сейчас не создаёт шифрованные встречи. Встреча не начата';
  const AGAIN = 'Попробовать ещё раз';
  const { encryptionOffered: offer, encryptionAbility: ability } = encryption;
  const created = (e2ee?: number) =>
    ({
      ...{ roomId: ROOM, participantId: 'me', credential: 'me.secret' },
      inviteUrl: `${location.origin}/join/${ROOM}#invite=${'a'.repeat(43)}`,
      snapshot: { code: '123456789', e2ee },
    }) as never;
  /** Что сервер говорит о себе, когда его спросят. */
  const says = (mode: string) => vi.mocked(publicApi.capabilities).mockResolvedValue({ e2ee: mode } as never);
  beforeEach(() => {
    vi.spyOn(nodeProbe, 'preferred').mockResolvedValue({ node: null, measures: [] });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}')),
    );
    // Сервер делает, о чём просят: шифрованную — шифрованной.
    vi.mocked(publicApi.create).mockImplementation(async ({ e2ee }) => created(e2ee ? 1 : undefined));
    says('optin');
    offer.set('optin');
    ability.set('ok');
  });
  afterEach(() => {
    offer.set('off');
    ability.set('off');
    vi.mocked(publicApi.create).mockReset();
    vi.mocked(publicApi.capabilities).mockReset();
  });
  const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));
  const start = () => press('Начать встречу');
  const sent = () => vi.mocked(publicApi.create).mock.calls.map(([body]) => body);
  const again = () => screen.queryByRole('button', { name: AGAIN });
  /** Ответ сервера о себе в пути: придёт, когда скажет тест. До тех пор страница знает столько же, сколько при «нет». */
  const late = () => {
    offer.set('off');
    let tell!: (mode: string) => void;
    let fail!: () => void;
    vi.mocked(publicApi.capabilities).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          tell = (mode) => resolve({ e2ee: mode } as never);
          fail = () => reject(new TypeError('Failed to fetch'));
        }),
    );
    return {
      answer: (mode: string) => act(async () => tell(mode)),
      fail: () => act(async () => fail()),
    };
  };

  describe('экран', () => {
    it.each(['off', 'optin', 'default'] as const)(
      'обычная, сервер «%s»: ни переключателя, ни слова о шифровании — выбирать здесь нечего',
      (mode) => {
        offer.set(mode);
        show('open');
        expect(screen.getAllByRole('switch')).toHaveLength(1);
        expect(screen.queryByText(/шифр/i)).toBeNull();
      },
    );

    it.each(['off', 'optin', 'default'] as const)(
      'шифрованная, сервер «%s»: на месте переключателя — что это за встреча и откуда в неё войдут',
      (mode) => {
        offer.set(mode);
        show('sealed');
        expect(screen.getAllByRole('switch')).toHaveLength(1);
        const note = screen.getByText('Зашифрованная встреча').closest('.prejoin-sealed')!;
        expect(note).toHaveTextContent(ON);
        expect(note.querySelector('.lucide-lock')).toHaveAttribute('aria-hidden', 'true');
        const integrations = screen.getByRole('switch');
        expect(integrations.compareDocumentPosition(note)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(screen.getByRole('button', { name: 'Начать встречу' })).toBeEnabled();
      },
    );

    it('сервер даёт чат — чата среди выключенного нет', () => {
      encryption.chatOffered.set(true);
      show('sealed');
      expect(screen.getByText(ON.replace('Чат, файлы', 'Файлы'))).toBeInTheDocument();
      encryption.chatOffered.set(false);
    });

    it('сервер даёт и файлы — выключена одна доска', () => {
      const rules = { max: 100, executable: 'warn' } as const;
      encryption.chatOffered.set(true);
      encryption.fileRules.set({ ...rules, offered: true });
      show('sealed');
      expect(
        screen.getByText(ON.replace('Чат, файлы и доска в ней выключены', 'Доска в ней выключена')),
      ).toBeVisible();
      act(() => encryption.fileRules.set({ ...rules, offered: false }));
      expect(screen.getByText(ON.replace('Чат, файлы', 'Файлы'))).toBeVisible();
      encryption.chatOffered.set(false);
      encryption.fileRules.set(null);
    });
  });

  /**
   * Молчание ядро читает по своему режиму, каким он стал к запросу: при `default` оно значит «зашифруй». Поэтому вид
   * назван всегда, что бы страница о сервере ни знала.
   */
  describe('запрос называет вид сам', () => {
    const modes = ['off', 'optin', 'default'] as const;
    const states = ['off', 'checking', 'ok', 'unsure', 'cannot'] as const;
    it.each(modes.flatMap((mode) => states.map((able) => [mode, able] as const)))(
      'обычная: сервер «%s», умение «%s» — открытая, и секрета у неё нет',
      async (mode, able) => {
        offer.set(mode);
        ability.set(able);
        // Память страницы о секретах — одна на файл: встреча у каждой строки своя.
        const roomId = `open ${mode} ${able}`;
        vi.mocked(publicApi.create).mockResolvedValue({ ...(created() as object), roomId } as never);
        const onJoin = show('open');
        await start();
        expect(JSON.stringify(sent())).toBe(
          JSON.stringify([
            {
              commandId: sent()[0]!.commandId,
              ...{ title: 'Наша встреча', name: 'Ника', approvalRequired: false, integrationsAllowed: true },
              e2ee: false,
            },
          ]),
        );
        expect(secretFor(roomId)).toBeNull();
        expect(onJoin).toHaveBeenCalledOnce();
        // Обычной встрече ответ о шифровании не нужен, и ждать его незачем.
        expect(publicApi.capabilities).not.toHaveBeenCalled();
      },
    );

    it.each(
      (['optin', 'default'] as const).flatMap((mode) =>
        (['checking', 'ok', 'unsure'] as const).map((able) => [mode, able] as const),
      ),
    )('шифрованная: сервер «%s», умение «%s»', async (mode, able) => {
      offer.set(mode);
      ability.set(able);
      const roomId = `sealed ${mode} ${able}`;
      vi.mocked(publicApi.create).mockResolvedValue({ ...(created(1) as object), roomId } as never);
      const onJoin = show('sealed');
      await start();
      expect(sent()).toEqual([expect.objectContaining({ e2ee: true, title: 'Наша встреча' })]);
      expect(secretFor(roomId)).not.toBeNull();
      expect(onJoin).toHaveBeenCalledOnce();
    });
  });

  it('секрет шифрованной не уходит ни в адрес, ни в тело, ни в заголовки', async () => {
    const real = await vi.importActual<typeof import('../api/client')>('../api/client');
    vi.mocked(publicApi.create).mockImplementation(real.publicApi.create);
    const requests = vi.mocked(fetch);
    requests.mockImplementation(async () => Response.json(created(1)));
    const onJoin = show('sealed');
    await start();
    expect(onJoin).toHaveBeenCalledOnce();
    const { k } = secretFor(ROOM)!;
    expect(k).toHaveLength(22);
    expect(requests).toHaveBeenCalled();
    expect(JSON.stringify(requests.mock.calls)).toContain('"e2ee');
    expect(JSON.stringify(requests.mock.calls)).not.toContain(k);
  });

  describe('шифрованная — или никакой', () => {
    /** Что бы дальше ни нажимали, открытой с этого экрана не просили. */
    const neverOpen = async (onJoin: ReturnType<typeof show>) => {
      for (const name of ['Начать встречу', AGAIN, 'Начать встречу'])
        if (screen.queryByRole('button', { name })) await press(name);
      expect(sent().filter(({ e2ee }) => e2ee !== true)).toEqual([]);
      for (const [admission] of onJoin.mock.calls) expect(admission.snapshot.e2ee).toBe(1);
    };

    describe('ответ сервера ещё в пути: «Начать» ждёт его', () => {
      it.each(['optin', 'default'])('пришёл «%s» — создана шифрованная', async (mode) => {
        const { answer } = late();
        const onJoin = show('sealed');
        await start();
        expect(screen.getByRole('button', { name: 'Подключаемся…' })).toHaveAttribute('aria-busy', 'true');
        expect([sent(), screen.queryByRole('alert')]).toEqual([[], null]);
        await answer(mode);
        expect(sent()).toEqual([expect.objectContaining({ e2ee: true })]);
        expect(onJoin).toHaveBeenCalledOnce();
      });

      it('пришёл «не предлагаю» — не создана никакая', async () => {
        const { answer } = late();
        const onJoin = show('sealed');
        await start();
        await answer('off');
        expect(screen.getByRole('alert')).toHaveTextContent(NOT_OFFERED);
        expect([sent(), onJoin.mock.calls]).toEqual([[], []]);
        says('off');
        await neverOpen(onJoin);
        expect(sent()).toEqual([]);
      });

      it('не пришёл — не создана никакая, и следующее нажатие спрашивает снова', async () => {
        const { fail } = late();
        const onJoin = show('sealed');
        await start();
        await fail();
        expect(screen.getByRole('alert')).not.toBeEmptyDOMElement();
        expect([sent(), onJoin.mock.calls]).toEqual([[], []]);
        says('optin');
        await start();
        expect(sent()).toEqual([expect.objectContaining({ e2ee: true })]);
        expect(onJoin).toHaveBeenCalledOnce();
      });
    });

    it('сервер не предлагает — сказано об этом; «ещё раз» спрашивает его снова, и он передумал', async () => {
      offer.set('off');
      says('off');
      const onJoin = show('sealed');
      await start();
      expect(screen.getByRole('alert')).toHaveTextContent(NOT_OFFERED);
      await press(AGAIN);
      expect(screen.getByRole('alert')).toHaveTextContent(NOT_OFFERED);
      expect(publicApi.capabilities).toHaveBeenCalledTimes(2);
      expect([sent(), onJoin.mock.calls]).toEqual([[], []]);
      says('optin');
      await press(AGAIN);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(sent()).toEqual([expect.objectContaining({ e2ee: true })]);
      expect(onJoin).toHaveBeenCalledOnce();
    });

    it.each<[string, () => void, string]>([
      [
        'сервер передумал',
        () => {
          offer.set('off');
          says('off');
        },
        NOT_OFFERED,
      ],
      ['проверка сказала «не умеет»', () => ability.set('cannot'), CANNOT],
    ])('%s — до нажатия и уже после него: не создана никакая', async (_, change, words) => {
      const early = show('sealed');
      act(change);
      await start();
      expect(within(screen.getByRole('alert')).getByText(words)).toBeInTheDocument();
      await neverOpen(early);
      expect(sent()).toEqual([]);
      cleanup();

      says('optin');
      offer.set('optin');
      ability.set('ok');
      let ready = () => {};
      vi.mocked(nodeProbe.preferred).mockReturnValueOnce(
        new Promise((resolve) => (ready = () => resolve({ node: null, measures: [] }))),
      );
      const onJoin = show('sealed');
      await start();
      await act(async () => {
        change();
        ready();
      });
      expect(within(screen.getByRole('alert')).getByText(words)).toBeInTheDocument();
      await neverOpen(onJoin);
      expect([sent(), onJoin.mock.calls]).toEqual([[], []]);
    });

    it('умения нет, а ответа сервера ещё нет — ждать его незачем', async () => {
      late();
      ability.set('cannot');
      show('sealed');
      await start();
      expect(screen.getByRole('alert')).toHaveTextContent(CANNOT);
      expect(again()).toBeNull();
      expect(publicApi.capabilities).not.toHaveBeenCalled();
    });

    it('сервер создал открытую — в неё не входят; «ещё раз» просит шифрованную новой командой', async () => {
      vi.mocked(publicApi.create).mockResolvedValueOnce(created());
      const onJoin = show('sealed');
      await start();
      expect(screen.getByRole('alert')).toHaveTextContent(NOT_CREATED);
      expect(onJoin).not.toHaveBeenCalled();
      await press(AGAIN);
      const [first, second] = sent();
      expect(second).toEqual({ ...first, commandId: expect.any(String) });
      expect(second!.e2ee).toBe(true);
      expect(second!.commandId).not.toBe(first!.commandId);
      expect(onJoin).toHaveBeenCalledOnce();
    });

    it('сервер создаёт одни открытые — сколько ни нажимай, внутрь не попасть', async () => {
      vi.mocked(publicApi.create).mockResolvedValue(created());
      const onJoin = show('sealed');
      await start();
      await neverOpen(onJoin);
      expect(sent().length).toBeGreaterThan(2);
      expect(onJoin).not.toHaveBeenCalled();
    });

    it('«не создана», а пока её читали, предложение погасло — открытая за неё не сойдёт', async () => {
      vi.mocked(publicApi.create).mockResolvedValueOnce(created());
      const onJoin = show('sealed');
      await start();
      expect(screen.getByRole('alert')).toHaveTextContent(NOT_CREATED);
      act(() => offer.set('off'));
      says('off');
      await start();
      expect(screen.getByRole('alert')).toHaveTextContent(NOT_OFFERED);
      await neverOpen(onJoin);
      expect(sent()).toHaveLength(1);
    });

    it('ждали места на серверах, а сервер тем временем передумал — открытая вместо шифрованной не создаётся', async () => {
      vi.mocked(publicApi.create).mockRejectedValueOnce(
        new ApiError(503, 'SERVERS_FULL', 'Все серверы сейчас заняты', {}, 30),
      );
      const onJoin = show('sealed');
      await start();
      act(() => offer.set('off'));
      says('off');
      await press('Попробовать сейчас');
      expect(screen.getByRole('alert')).toHaveTextContent(NOT_OFFERED);
      await neverOpen(onJoin);
      expect(sent()).toHaveLength(1);
    });
  });

  describe('обычная шифрованной не становится', () => {
    it.each(['optin', 'default'])('сервер ответил «%s» до нажатия и уже после него', async (mode) => {
      for (const when of ['до', 'после']) {
        vi.mocked(publicApi.create).mockClear();
        offer.set('off');
        let ready = () => {};
        vi.mocked(nodeProbe.preferred).mockReturnValueOnce(
          new Promise((resolve) => (ready = () => resolve({ node: null, measures: [] }))),
        );
        const onJoin = show('open');
        if (when === 'до') act(() => encryption.serverEncryption(mode));
        await start();
        if (when === 'после') act(() => encryption.serverEncryption(mode));
        await act(async () => ready());
        expect(sent(), when).toEqual([expect.objectContaining({ e2ee: false })]);
        expect(onJoin, when).toHaveBeenCalledOnce();
        cleanup();
      }
    });

    it('пока ждали места, сервер перешёл на default — вид назван в обоих запросах', async () => {
      vi.mocked(publicApi.create).mockRejectedValueOnce(
        new ApiError(503, 'SERVERS_FULL', 'Все серверы сейчас заняты', {}, 30),
      );
      show('open');
      await start();
      act(() => offer.set('default'));
      await press('Попробовать сейчас');
      expect(sent().map(({ e2ee }) => e2ee)).toEqual([false, false]);
    });

    it('отказ — «ещё раз» не предлагает: эти слова и эта кнопка — о шифрованной', async () => {
      vi.mocked(publicApi.create).mockRejectedValue(new ApiError(429, 'RATE_LIMITED', 'Слишком часто'));
      show('open');
      await start();
      expect(screen.getByRole('alert')).toHaveTextContent('Слишком часто');
      expect(again()).toBeNull();
      await start();
      expect(sent().map(({ e2ee }) => e2ee)).toEqual([false, false]);
    });
  });

  describe('нажали, а встречи нет: сказано почему, и слова на виду', () => {
    const seen = vi.fn(function (this: Element, _how: unknown) {});
    beforeEach(() => {
      seen.mockClear();
      (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = seen;
    });
    afterEach(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    const refuse = (status: number, code: string, words: string) => () =>
      vi.mocked(publicApi.create).mockRejectedValue(new ApiError(status, code, words));
    const LATE = 'Не удалось начать шифрование: оно не успело подготовиться. Попробуйте ещё раз';

    it.each<[string, () => void, string, boolean]>([
      [
        'сервер создал открытую',
        () => vi.mocked(publicApi.create).mockResolvedValue(created()),
        NOT_CREATED,
        true,
      ],
      ['ядро умения не увидело', refuse(409, 'E2EE_CLIENT_REQUIRED', 'Слова каталога'), LATE, true],
      [
        'ядро умения не увидело, и его правда нет',
        () => {
          vi.mocked(publicApi.create).mockImplementation(async () => {
            ability.set('cannot');
            throw new ApiError(409, 'E2EE_CLIENT_REQUIRED', 'Слова каталога');
          });
        },
        CANNOT,
        false,
      ],
      // Страница об этом ещё не знала: слова — те же, что и по ответу сервера о себе.
      ['сервер их выключил', refuse(409, 'E2EE_UNAVAILABLE', 'Слова каталога'), NOT_OFFERED, true],
      ['слишком часто', refuse(429, 'RATE_LIMITED', 'Слишком часто'), 'Слишком часто', false],
    ])('%s', async (_, refusal, words, repeats) => {
      refusal();
      const onJoin = show('sealed');
      await start();
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(words);
      // «Эта встреча зашифрована» — о чужой встрече, а здесь её создавали.
      expect(alert).not.toHaveTextContent('Эта встреча');
      expect(!!again()).toBe(repeats);
      // На телефоне они ниже экрана, под липкой кнопкой: без прокрутки нажатие выглядело бы пустым.
      expect(seen.mock.contexts).toEqual([alert]);
      expect(onJoin).not.toHaveBeenCalled();
    });

    it('обычная встреча и вход — как прежде: страница сама не прокручивается', async () => {
      refuse(429, 'RATE_LIMITED', 'Слишком часто')();
      show('open');
      await start();
      expect(screen.getByRole('alert')).toHaveTextContent('Слишком часто');
      cleanup();
      offer.set('default');
      vi.mocked(publicApi.join).mockRejectedValue(new ApiError(429, 'RATE_LIMITED', 'Слишком часто'));
      render(
        <Prejoin
          destination={{ kind: 'invite', roomId: ROOM, invite: 'i' }}
          onBack={vi.fn()}
          onJoin={vi.fn()}
        />,
      );
      await press('Войти во встречу');
      expect(screen.getByRole('alert')).toHaveTextContent('Слишком часто');
      expect(seen).not.toHaveBeenCalled();
    });
  });
});

describe('пометка «Зашифрованная встреча» — когда её здесь ждут шифрованной (Р-196)', () => {
  const KNOWN = '30313233-3435-3637-3839-3a3b3c3d3e3f';
  const NEW = '40414243-4445-4647-4849-4a4b4c4d4e4f';
  const secret = { k: 'k'.repeat(22), kg: null };
  const recent = (roomId: string): Destination => ({
    kind: 'recent',
    admission: { roomId, snapshot: { title: 'Планёрка' } } as never,
  });
  const favorite = (roomId: string): Destination => ({
    kind: 'favorite',
    favorite: { roomId, title: 'Планёрка' } as never,
  });
  const invite = (roomId: string): Destination => ({ kind: 'invite', roomId, invite: 'i' });
  const at = (destination: Destination) => {
    render(<Prejoin destination={destination} onBack={vi.fn()} onJoin={vi.fn()} />);
    return screen.queryByText('Зашифрованная встреча');
  };
  beforeEach(() => rememberMode(KNOWN, 1));

  it.each<[string, Destination]>([
    ['ссылка с секретом', { ...invite(NEW), secret } as Destination],
    ['ссылка участника: код и секрет', { kind: 'code', code: '123456789', secret }],
    ['ссылка без секрета, но встреча здесь известна', invite(KNOWN)],
    ['история', recent(KNOWN)],
    ['избранное', favorite(KNOWN)],
    ['полка аккаунта', { kind: 'account', target: { room: KNOWN }, title: 'Планёрка', resumed: true }],
  ])('%s — под названием встречи', (_, destination) => {
    const label = at(destination);
    expect(label).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 }).nextElementSibling).toBe(label);
  });

  it.each<[string, Destination]>([
    ['ссылка без секрета', invite(NEW)],
    ['код', { kind: 'code', code: '123456789' }],
    ['открытая из истории', recent(NEW)],
    ['открытая из избранного', favorite(NEW)],
    ['встреча беседы', { kind: 'account', target: { place: 'p-1' }, title: 'ДОТА', resumed: true }],
  ])('%s — ничего', (_, destination) => {
    expect(at(destination)).toBeNull();
  });

  it('ссылка с секретом в знакомую встречу: дальше ведёт запись истории, а ждут всё равно шифрованную', () => {
    const roomId = '50515253-5455-5657-5859-5a5b5c5d5e5f';
    noteLinkSecret(roomId, secret);
    expect(at(recent(roomId))).toBeInTheDocument();
  });
});

describe('ссылка меняет то, кому доверяет устройство (Р-199)', () => {
  const ASKS =
    'Вы уже входили в эту встречу без этой ссылки. С ней ваше устройство начнёт само впускать всех, у кого она есть. Выбирайте её, только если прислал тот, кому вы доверяете.';
  const OTHER =
    'В этой ссылке другой секрет. Устройство войдёт с тем, по которому вы вошли в первый раз. Если ссылку прислал не тот, кто звал вас, — не доверяйте ей.';
  const [secret, foreign] = ['k', 'z'].map((letter) => ({ k: letter.repeat(21) + 'A', kg: null })) as [
    { k: string; kg: null },
    { k: string; kg: null },
  ];
  /** Встреча и код — свои у каждого теста: страница помнит их до перезагрузки. */
  let [room, code, number] = ['', '', 0];
  beforeEach(() => {
    room = `60616263-6465-6667-6869-${String(++number).padStart(12, '0')}`;
    code = String(601000000 + number);
    vi.mocked(publicApi.joinCode).mockResolvedValue({ roomId: room } as never);
    vi.mocked(publicApi.join).mockResolvedValue({ roomId: room } as never);
  });
  const byCode = () => rememberMode(room, 1, { typed: code });
  const link = (): Destination => ({ kind: 'code', code, secret });
  const at = (destination = link()) => {
    const onJoin = vi.fn();
    render(<Prejoin destination={destination} onBack={vi.fn()} onJoin={onJoin} />);
    return onJoin;
  };
  const click = (name: string) =>
    act(async () => void fireEvent.click(screen.getByRole('button', { name, hidden: true })));
  const [JOIN, TAKE] = ['Войти во встречу', 'Войти с этой ссылкой'];
  const take = () => screen.queryByRole('button', { name: TAKE });
  /** Нажать, как человек: вторую кнопку — когда она отстояла своё. Долго ждать приходится только упавшему. */
  const press = async (name: string) => {
    if (name === TAKE)
      await waitFor(() => expect(take()).not.toHaveAttribute('aria-disabled'), { timeout: 20_000 });
    return click(name);
  };

  it('были по коду, секрета нет: главная кнопка входит без ссылки, вторая — с ней; ядру — одно и то же', async () => {
    byCode();
    for (const [name, withLink] of [
      [JOIN, false],
      [TAKE, true],
    ] as const) {
      const onJoin = at();
      expect(screen.getByText(ASKS)).toBeVisible();
      expect(take()).toHaveAccessibleDescription(ASKS);
      await press(name);
      expect(onJoin).toHaveBeenCalledExactlyOnceWith({ roomId: room }, expect.objectContaining({ withLink }));
      cleanup();
    }
    const [[first], [second]] = vi.mocked(publicApi.joinCode).mock.calls as [[object], [object]];
    expect({ ...second, commandId: '' }).toEqual({ ...first, commandId: '' });
    expect(JSON.stringify([first, second])).not.toContain(secret.k);
  });

  it('Enter в поле имени — как главная кнопка: без ссылки', async () => {
    byCode();
    const onJoin = at();
    await act(async () => void fireEvent.submit(screen.getByLabelText('Ваше имя').closest('form')!));
    expect(onJoin).toHaveBeenCalledWith({ roomId: room }, expect.objectContaining({ withLink: false }));
  });

  it('имени нет — не входят обе', () => {
    localStorage.removeItem('cord:name');
    byCode();
    at();
    expect(screen.getByRole('button', { name: JOIN })).toBeDisabled();
    expect(take()).toBeDisabled();
  });

  it.each<[string, () => void, () => Destination]>([
    ['незнакомая встреча', () => {}, link],
    ['та же ссылка', () => rememberMode(room, 1, { typed: code, link: secret }), link],
    ['ссылка без секрета', byCode, () => ({ kind: 'code', code })],
  ])('%s — вопроса нет, и решения о ссылке тоже', async (_, before, to) => {
    before();
    const onJoin = at(to());
    expect(take()).toBeNull();
    expect(screen.queryByText(ASKS)).toBeNull();
    expect(screen.queryByText(OTHER)).toBeNull();
    await press(JOIN);
    expect(onJoin.mock.calls[0]![1]).not.toHaveProperty('withLink');
  });

  it('у устройства другой секрет — сказано вслух, выбирать нечего; приглашение — так же', async () => {
    rememberMode(room, 1, { typed: code, link: foreign });
    for (const to of [link(), { kind: 'invite', roomId: room, invite: 'i', secret } as Destination]) {
      const onJoin = at(to);
      expect(screen.getByText(OTHER)).toBeVisible();
      expect(take()).toBeNull();
      await press(JOIN);
      expect(onJoin.mock.calls[0]![1]).not.toHaveProperty('withLink');
      cleanup();
    }
  });

  it('все серверы заняты: окно повторяет тот же выбор; отказались ждать и нажали другую — уже её', async () => {
    const full = new ApiError(503, 'SERVERS_FULL', 'Все серверы сейчас заняты', {}, 30);
    byCode();
    vi.mocked(publicApi.joinCode).mockRejectedValueOnce(full);
    const taking = at();
    await press(TAKE);
    await press('Попробовать сейчас');
    expect(taking).toHaveBeenCalledExactlyOnceWith(
      { roomId: room },
      expect.objectContaining({ withLink: true }),
    );
    cleanup();

    vi.mocked(publicApi.joinCode).mockRejectedValueOnce(full);
    const changed = at();
    await press(TAKE);
    await press('Не ждать');
    await press(JOIN);
    expect(changed).toHaveBeenCalledExactlyOnceWith(
      { roomId: room },
      expect.objectContaining({ withLink: false }),
    );
  });

  it('уже во встрече: «Выйти оттуда и войти сюда» — с тем же выбором', async () => {
    const other = new ApiError(409, 'ALREADY_IN_MEETING', 'Вы уже во встрече', {
      roomId: 'there',
      title: 'ДОТА',
    });
    byCode();
    vi.mocked(publicApi.joinCode).mockRejectedValueOnce(other);
    const onJoin = at();
    await press(TAKE);
    await press('Выйти оттуда и войти сюда');
    expect(onJoin).toHaveBeenCalledWith({ roomId: room }, expect.objectContaining({ withLink: true }));
  });

  it('соседняя вкладка вошла сюда по коду — вопрос появляется, взяла эту же ссылку — уходит', () => {
    at();
    expect(take()).toBeNull();
    byCode();
    act(() => void window.dispatchEvent(new StorageEvent('storage')));
    expect(take()).toBeInTheDocument();
    rememberMode(room, 1, { link: secret });
    act(() => void window.dispatchEvent(new StorageEvent('storage')));
    expect(take()).toBeNull();
  });

  it('экран входа направили в другую встречу — вопрос о прежней ушёл с ней', async () => {
    byCode();
    const onJoin = vi.fn();
    const to = (destination: Destination) => (
      <Prejoin destination={destination} onBack={vi.fn()} onJoin={onJoin} />
    );
    const { rerender } = render(to(link()));
    expect(take()).toBeInTheDocument();
    rerender(to({ kind: 'code', code: '999999999' }));
    expect(take()).toBeNull();
    await press(JOIN);
    expect(onJoin.mock.calls[0]![1]).not.toHaveProperty('withLink');
  });

  it('ответ изменился, а на экране ещё прежний — нажатие не входит, а показывает новый', async () => {
    const onJoin = at();
    byCode();
    await press(JOIN);
    expect([onJoin, publicApi.joinCode].map((fn) => vi.mocked(fn).mock.calls)).toEqual([[], []]);
    expect(screen.getByText(ASKS).closest('[tabindex="-1"]')).toHaveFocus();
    await press(JOIN);
    expect(onJoin).toHaveBeenCalledWith({ roomId: room }, expect.objectContaining({ withLink: false }));
  });

  it('вопрос появился в ответ на нажатие — второе нажатие двойного щелчка на него не отвечает', async () => {
    vi.useFakeTimers();
    try {
      const onJoin = at();
      byCode();
      await click(JOIN);
      await click(TAKE);
      act(() => void vi.advanceTimersByTime(599));
      await click(TAKE);
      expect([onJoin, publicApi.joinCode].map((fn) => vi.mocked(fn).mock.calls)).toEqual([[], []]);
      act(() => void vi.advanceTimersByTime(1));
      await click(TAKE);
      expect(onJoin).toHaveBeenCalledWith({ roomId: room }, expect.objectContaining({ withLink: true }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('и пока ждали серверов: окно закрыто, о новом спрошено', async () => {
    vi.mocked(publicApi.joinCode).mockRejectedValueOnce(
      new ApiError(503, 'SERVERS_FULL', 'Все серверы сейчас заняты', {}, 30),
    );
    const onJoin = at();
    await press(JOIN);
    byCode();
    await press('Попробовать сейчас');
    expect(onJoin).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(take()).toBeInTheDocument();
  });
});
