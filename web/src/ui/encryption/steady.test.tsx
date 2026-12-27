import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pressable, STEADY_MS, useSteady } from './steady';

let top = 0;
beforeEach(() => {
  top = 0;
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(() => top);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const press = vi.fn();
let drawn = 0;
function Card() {
  const [box, steady] = useSteady<HTMLButtonElement>(0);
  drawn += 1;
  return (
    <button ref={box} {...pressable(steady, press)}>
      Впустить
    </button>
  );
}
const button = () => screen.getByRole('button');
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it('карточку сдвинуло без перерисовки — нажатие не принято, срок на новом месте отсчитан заново', () => {
  press.mockClear();
  render(<Card />);
  wait(STEADY_MS);
  expect(button()).not.toHaveAttribute('aria-disabled');
  // Шапка перенеслась на вторую строку: сама карточка об этом не знает.
  const before = drawn;
  top = 40;
  wait(5000);
  expect(drawn).toBe(before);
  fireEvent.click(button());
  expect(press).not.toHaveBeenCalled();
  expect(button()).toHaveAttribute('aria-disabled', 'true');
  wait(STEADY_MS - 1);
  fireEvent.click(button());
  expect(press).not.toHaveBeenCalled();
  wait(1);
  expect(button()).not.toHaveAttribute('aria-disabled');
  fireEvent.click(button());
  expect(press).toHaveBeenCalledOnce();
});

it('стоит, где стояла, — нажатие принято сразу, сколько бы их ни было', () => {
  press.mockClear();
  render(<Card />);
  wait(STEADY_MS);
  fireEvent.click(button());
  fireEvent.click(button());
  expect(press).toHaveBeenCalledTimes(2);
});
