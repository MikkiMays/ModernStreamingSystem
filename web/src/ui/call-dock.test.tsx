import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';
import { screenLimit } from '../media/capabilities';
import { CallDock, type CallDockProps } from './CallDock';

/*
  Пульт: показ экрана останавливают красной кнопкой с крестиком (R77), у чата — красный кружок с
  числом непрочитанных (R87). На телефоне чат живёт в «ещё» — кружок на «ещё» и число у пункта.
*/

function fakeMeeting({
  screen = false,
  unread = 0,
  presenter = '',
  e2ee = undefined as number | undefined,
} = {}) {
  const person = (id: string, name: string, sharing: boolean) => ({ id, name, screen: sharing });
  return {
    admission: { roomId: 'room', participantId: 'me', credential: 'token', snapshot: { e2ee } },
    encryption: new Store(null),
    snapshot: new Store({
      participants: [person('me', 'Я', screen), person('ann', 'Аня', presenter === 'ann')],
    }),
    unread: new Store(unread),
    media: {
      state: new Store({ status: 'connected', microphone: false, camera: false, screen }),
      deafened: new Store(false),
      micHeading: new Store<boolean | undefined>(undefined),
      cameraHeading: new Store<boolean | undefined>(undefined),
      outbound: new Store(null),
      preferences: new Store({ screen: {}, layout: 'grid', devices: {} }),
      pip: { state: new Store({ available: false, active: false }), toggle: vi.fn() },
      share: vi.fn(),
      toggle: vi.fn(),
      setDeafened: vi.fn(),
      saveSettings: vi.fn(),
    },
  } as unknown as Meeting & { unread: Store<number>; media: { share: ReturnType<typeof vi.fn> } };
}

function dock(meeting: Meeting, extra: Partial<CallDockProps> = {}) {
  return render(
    <CallDock
      meeting={meeting}
      compact={false}
      ended={false}
      panel={null}
      togglePanel={vi.fn()}
      people={2}
      fullscreen={false}
      toggleFullscreen={vi.fn()}
      onLeave={vi.fn()}
      onSettings={vi.fn()}
      onDiagnostics={vi.fn()}
      {...extra}
    />,
  );
}

afterEach(cleanup);

describe('показ экрана (R77)', () => {
  it('не идёт — обычная кнопка «Показать экран»', () => {
    dock(fakeMeeting());
    const share = screen.getByRole('button', { name: 'Показать экран' });
    expect(share).not.toHaveClass('ui-icon-button--danger');
  });

  it('идёт — красная кнопка с крестиком «Остановить показ», без «нажатого» вида', () => {
    const meeting = fakeMeeting({ screen: true });
    dock(meeting);
    const stop = screen.getByRole('button', { name: 'Остановить показ' });
    expect(stop).toHaveClass('ui-icon-button--danger');
    expect(stop).not.toHaveAttribute('aria-pressed');
    expect(stop.querySelector('svg.lucide-monitor-x')).not.toBeNull();
    fireEvent.click(stop);
    expect(meeting.media.share).toHaveBeenCalledTimes(1);
  });
});

describe('показ один на встречу (R202)', () => {
  afterEach(() => screenLimit.set(1));

  it('показывает другой — кнопка недоступна, нажатие ничего не делает, описание говорит, кто показывает', () => {
    const meeting = fakeMeeting({ presenter: 'ann' });
    dock(meeting);
    const share = screen.getByRole('button', { name: 'Показать экран' });
    expect(share).toHaveAttribute('aria-disabled', 'true');
    expect(share).toHaveAccessibleDescription(/Сейчас экран показывает Аня/);
    fireEvent.click(share);
    expect(meeting.media.share).not.toHaveBeenCalled();
  });

  it('предел сервера два — второй показ можно начать', () => {
    screenLimit.set(2);
    const meeting = fakeMeeting({ presenter: 'ann' });
    dock(meeting);
    const share = screen.getByRole('button', { name: 'Показать экран' });
    expect(share).not.toHaveAttribute('aria-disabled');
    fireEvent.click(share);
    expect(meeting.media.share).toHaveBeenCalledTimes(1);
  });

  it('свой показ остановить можно всегда', () => {
    const meeting = fakeMeeting({ screen: true, presenter: 'ann' });
    dock(meeting);
    fireEvent.click(screen.getByRole('button', { name: 'Остановить показ' }));
    expect(meeting.media.share).toHaveBeenCalledTimes(1);
  });
});

describe('непрочитанные в чате (R87)', () => {
  it('нет непрочитанных — кружка нет', () => {
    dock(fakeMeeting());
    expect(screen.getByRole('button', { name: 'Чат' }).querySelector('.dock-badge')).toBeNull();
  });

  it('красный кружок с числом, для диктора — «Чат, 3 непрочитанных»; больше девяти — «9+»', () => {
    const meeting = fakeMeeting({ unread: 3 });
    dock(meeting);
    const chat = screen.getByRole('button', { name: 'Чат, 3 непрочитанных' });
    expect(chat.querySelector('.dock-badge')).toHaveTextContent('3');
    act(() => meeting.unread.set(12));
    expect(
      screen.getByRole('button', { name: 'Чат, 12 непрочитанных' }).querySelector('.dock-badge'),
    ).toHaveTextContent('9+');
    act(() => meeting.unread.set(1));
    expect(screen.getByRole('button', { name: 'Чат, 1 непрочитанное' })).toBeInTheDocument();
  });

  it('зашифрованная встреча: чата в ней нет — и счёта непрочитанных тоже', () => {
    dock(fakeMeeting({ unread: 3, e2ee: 1 }));
    expect(screen.getByRole('button', { name: 'Чат' }).querySelector('.dock-badge')).toBeNull();
  });

  it('зашифрованная встреча с чатом: непрочитанное считается, как в открытой', () => {
    dock(fakeMeeting({ unread: 3, e2ee: 2 }));
    expect(screen.getByRole('button', { name: 'Чат, 3 непрочитанных' })).toBeInTheDocument();
  });

  it('телефон: кружок на «ещё», число — у пункта «Чат и файлы»', async () => {
    dock(fakeMeeting({ unread: 2 }), { compact: true });
    const more = screen.getByRole('button', { name: 'Настройки и действия' });
    expect(more.querySelector('.dock-badge')).toHaveTextContent('2');
    fireEvent.click(more);
    const item = await screen.findByRole('menuitem', { name: /Чат и файлы/ });
    expect(within(item).getByText('2')).toBeInTheDocument();
  });

  it('телефон, зашифрованная встреча: пункт назван так же, как раздел, который он открывает, — «Чат»', async () => {
    dock(fakeMeeting({ unread: 2, e2ee: 2 }), { compact: true });
    fireEvent.click(screen.getByRole('button', { name: 'Настройки и действия' }));
    const item = await screen.findByRole('menuitem', { name: /^Чат/ });
    expect(item).not.toHaveTextContent('файлы');
    expect(within(item).getByText('2')).toBeInTheDocument();
  });
});

describe('«звук встречи» — отдельная кнопка слева от микрофона (R156)', () => {
  const width = (px: number) =>
    vi.stubGlobal('matchMedia', (query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      return {
        matches: max ? px <= Number(max[1]) : false,
        addEventListener: () => {},
        removeEventListener: () => {},
      };
    });
  afterEach(() => vi.unstubAllGlobals());

  it('своя плашка первой, слева от группы микрофона; из «ещё» пункт убран', () => {
    width(1440);
    const meeting = fakeMeeting();
    dock(meeting);
    const groups = screen.getAllByRole('group');
    expect(groups[0]).toHaveAccessibleName('Звук встречи');
    const button = within(groups[0]!).getByRole('button', { name: 'Выключить звук встречи' });
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(within(groups[1]!).getByRole('button', { name: 'Включить микрофон' })).toBeInTheDocument();
    fireEvent.click(button);
    expect(meeting.media.setDeafened).toHaveBeenCalledWith(true);
  });

  it('выключен — красные наушники «Включить звук встречи»', () => {
    width(1440);
    const meeting = fakeMeeting();
    act(() => meeting.media.deafened.set(true));
    dock(meeting);
    const button = screen.getByRole('button', { name: 'Включить звук встречи' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    expect(button.querySelector('svg.lucide-headphone-off')).not.toBeNull();
  });

  it('уже 375 px — первой кнопкой в группе микрофона, отдельной плашки нет', () => {
    width(360);
    dock(fakeMeeting());
    expect(screen.queryByRole('group', { name: 'Звук встречи' })).toBeNull();
    const media = screen.getByRole('group', { name: 'Микрофон и камера' });
    expect(within(media).getAllByRole('button')[0]).toHaveAccessibleName('Выключить звук встречи');
  });
});

describe('кнопка микрофона (R160)', () => {
  it('переключается сразу по нажатию, не дожидаясь захвата и публикации; не вышло — возвращается', () => {
    const meeting = fakeMeeting() as unknown as Meeting & {
      media: { micHeading: Store<boolean | undefined> };
    };
    dock(meeting);
    expect(screen.getByRole('button', { name: 'Включить микрофон' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    // Включение в пути: `state.microphone` ещё «выключен».
    act(() => meeting.media.micHeading.set(true));
    const on = screen.getByRole('button', { name: 'Выключить микрофон' });
    expect(on).toHaveAttribute('aria-pressed', 'true');
    // Не вышло (нет доступа): намерение снято, состояние прежнее — кнопка снова «Включить».
    act(() => meeting.media.micHeading.set(undefined));
    expect(screen.getByRole('button', { name: 'Включить микрофон' })).toBeInTheDocument();
  });
});

describe('кнопка камеры (R163)', () => {
  it('как и микрофон, переключается по нажатию, а не по концу захвата', () => {
    const meeting = fakeMeeting() as unknown as Meeting & {
      media: { cameraHeading: Store<boolean | undefined> };
    };
    dock(meeting);
    act(() => meeting.media.cameraHeading.set(true));
    expect(screen.getByRole('button', { name: 'Выключить камеру' })).toHaveAttribute('aria-pressed', 'true');
    act(() => meeting.media.cameraHeading.set(undefined));
    expect(screen.getByRole('button', { name: 'Включить камеру' })).toHaveAttribute('aria-pressed', 'false');
  });
});
