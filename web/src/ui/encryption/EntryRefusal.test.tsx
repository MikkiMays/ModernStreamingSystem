import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EntryRefusal } from './EntryRefusal';

afterEach(cleanup);

const TITLE = 'Не входите в эту встречу';

it.each([
  [
    'link',
    'Ссылка ведёт в зашифрованную встречу, а сервер сообщил, что она не шифруется. Так быть не должно. ' +
      'Сообщите тому, кто вас пригласил, и попросите новую ссылку',
  ],
  [
    'remembered',
    'Раньше эта встреча была зашифрованной, а теперь сервер сообщил, что она не шифруется. Так быть не должно. ' +
      'Сообщите тому, кто вас пригласил',
  ],
] as const)('%s — что случилось и что делать; выход один', (kind, words) => {
  const onHome = vi.fn();
  render(<EntryRefusal kind={kind} onHome={onHome} />);
  expect(screen.getByRole('alert')).toHaveTextContent(`${TITLE}${words}`);
  // «Всё равно войти» здесь не бывает.
  const button = screen.getByRole('button');
  expect(button).toHaveTextContent(/^На главную$/);
  fireEvent.click(button);
  expect(onHome).toHaveBeenCalledOnce();
});

it('заголовок — в фокусе и на странице один: им не подписано ничего, и вторым голосом его не повторяют', () => {
  render(<EntryRefusal kind="link" onHome={vi.fn()} />);
  const heading = screen.getByRole('heading', { level: 1, name: TITLE });
  expect(heading).toHaveFocus();
  expect(screen.getAllByText(TITLE, { exact: false })).toEqual([heading]);
  expect(screen.getByRole('alert')).toContainElement(heading);
  expect(screen.getByRole('alert')).not.toContainElement(screen.getByRole('button'));
  expect(
    document.querySelectorAll('[aria-live], [role=status], [aria-describedby], [aria-labelledby]'),
  ).toHaveLength(0);
});
