import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';
import { OwnCameraChip } from './OwnCameraChip';

afterEach(cleanup);

function meeting() {
  const cameraNote = new Store<{ healing: boolean; backgroundOff: boolean; starving?: boolean }>({
    healing: false,
    backgroundOff: false,
  });
  return { meeting: { media: { cameraNote } } as unknown as Pick<Meeting, 'media'>, cameraNote };
}

describe('метка своей камеры (R189, И6)', () => {
  it('молчит, пока камера здорова; говорит о лечении, потом о снятом фоне; лечение главнее', () => {
    const { meeting: m, cameraNote } = meeting();
    render(<OwnCameraChip meeting={m} />);
    expect(screen.queryByRole('status')).toBeNull();
    act(() => cameraNote.set({ healing: true, backgroundOff: false }));
    expect(screen.getByRole('status')).toHaveTextContent('Камера переподключается…');
    act(() => cameraNote.set({ healing: true, backgroundOff: true }));
    expect(screen.getByRole('status')).toHaveTextContent('Камера переподключается…');
    act(() => cameraNote.set({ healing: false, backgroundOff: true }));
    expect(screen.getByRole('status')).toHaveTextContent('Фон отключён');
    act(() => cameraNote.set({ healing: false, backgroundOff: false }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  /*
    К4 (20.12.2026): кадры своей камеры стоят, потому что кодировщику не дали полосы. Своё превью при этом живое —
    без метки человек не узнает, что у остальных его картинка стоит. Лечение камеры главнее, фон — младше.
  */
  it('кодировщику не дали полосы — «Камера на паузе: не хватает связи»; лечение главнее, фон младше', () => {
    const { meeting: m, cameraNote } = meeting();
    render(<OwnCameraChip meeting={m} />);
    act(() => cameraNote.set({ healing: false, backgroundOff: true, starving: true }));
    expect(screen.getByRole('status')).toHaveTextContent('Камера на паузе: не хватает связи');
    expect(screen.getByRole('status')).toHaveAttribute('data-kind', 'starving');
    act(() => cameraNote.set({ healing: true, backgroundOff: false, starving: true }));
    expect(screen.getByRole('status')).toHaveTextContent('Камера переподключается…');
    act(() => cameraNote.set({ healing: false, backgroundOff: false, starving: false }));
    expect(screen.queryByRole('status')).toBeNull();
  });
});
