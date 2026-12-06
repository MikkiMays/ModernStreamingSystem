import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { ControlNotice } from './MeetingView';

afterEach(cleanup);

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
