import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EndMeeting } from './EndMeeting';

describe('«Завершить для всех»', () => {
  it('спрашивает: отмена ничего не закрывает, подтверждение закрывает один раз', () => {
    const end = vi.fn();
    const change = vi.fn();
    render(<EndMeeting open onOpenChange={change} onEnd={end} />);
    expect(screen.getByRole('dialog', { name: 'Завершить встречу для всех?' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(end).not.toHaveBeenCalled();
    expect(change).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Завершить для всех' }));
    expect(end).toHaveBeenCalledTimes(1);
  });
});
