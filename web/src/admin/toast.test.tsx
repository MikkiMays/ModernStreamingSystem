import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ToastProvider, useToast } from '../ui/kit';
import { TOAST_LABELS } from './AdminApp';

/**
 * Тосты пульта (найдено при переносе, 06.12.2026): слой переводов приложения в пульте не поднимается (он только
 * по-русски, `main.tsx`), а набор брал подписи тостов из него — у крестика и у области тостов читались сырые ключи
 * `common.close` и `kit.toasts`. Пульт передаёт свои подписи.
 */
function Trigger() {
  const toast = useToast();
  return (
    <button type="button" onClick={() => toast.add({ title: 'Скопировано' })}>
      тост
    </button>
  );
}

describe('тосты пульта', () => {
  afterEach(cleanup);

  it('крестик и область тостов подписаны по-русски, без ключей переводов', async () => {
    render(
      <ToastProvider labels={TOAST_LABELS}>
        <Trigger />
      </ToastProvider>,
    );
    await act(async () => {
      screen.getByRole('button', { name: 'тост' }).click();
    });
    expect(await screen.findByText('Скопировано')).toBeInTheDocument();
    // Крестик base-ui скрывает от дерева доступности, пока тост не в фокусе, — но подпись у него своя.
    const close = document.querySelector('.ui-toast__close');
    expect(close).toHaveAttribute('aria-label', 'Закрыть');
    expect(close).toHaveAttribute('title', 'Закрыть');
    expect(screen.getByRole('region', { name: TOAST_LABELS.toasts })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/common\.close|kit\.toasts/);
  });
});
