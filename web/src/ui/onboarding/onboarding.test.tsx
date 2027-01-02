import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { onboarding, readOnboarding, replayOnboarding } from '../../core/onboarding';
import { HomeTour } from './Onboarding';

/*
  jsdom не раскладывает страницу: у всех элементов нулевой размер, и знакомство сочло бы, что кнопок
  на экране нет. Кнопкам с `data-tour` даём место, остальным — нет: так проверяется и пропуск шага.
*/
const original = Element.prototype.getBoundingClientRect;
beforeAll(() => {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const sized = this.hasAttribute('data-tour') && !this.hasAttribute('data-hidden');
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 40,
      right: 120,
      width: sized ? 120 : 0,
      height: sized ? 40 : 0,
      toJSON() {},
    };
  };
});
afterAll(() => {
  Element.prototype.getBoundingClientRect = original;
});
beforeEach(() => {
  localStorage.clear();
  onboarding.set(readOnboarding());
});
afterEach(cleanup);

function Home() {
  return (
    <>
      <button data-tour="create">Новая встреча</button>
      <div data-tour="join">
        <input aria-label="Код" />
      </div>
      {/* Закрытое меню на телефоне: кнопка в документе, но места не занимает. */}
      <button data-tour="favorites" data-hidden="">
        Избранное
      </button>
      <button data-tour="settings">Настройки</button>
      <HomeTour />
    </>
  );
}

/** Главная с местом под плиту «Шифрованная встреча» (Р-210); `shown` — плиту видно. */
function WithSealed({ shown }: { shown: boolean }) {
  return (
    <div data-sealed="">
      <button data-tour="create">Новая встреча</button>
      <button data-tour={shown ? 'sealed' : undefined}>Шифрованная встреча</button>
      <div data-tour="join" />
      <button data-tour="settings">Настройки</button>
      <HomeTour />
    </div>
  );
}
const next = () => fireEvent.click(screen.getByRole('button', { name: 'Далее' }));

const step = (title: string) => screen.findByRole('dialog', { name: title }, { timeout: 3000 });

describe('знакомство на главной', () => {
  it('свежий профиль проходит его до конца, и второй раз оно не показывается', async () => {
    const { unmount } = render(<Home />);
    expect(await step('Новая встреча')).toHaveTextContent('1 из 3');
    expect(screen.getByText('Новая встреча', { selector: 'button' })).toHaveAttribute(
      'data-coachmark-target',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Далее' }));
    expect(await step('Вас пригласили?')).toHaveTextContent('2 из 3');
    fireEvent.click(screen.getByRole('button', { name: 'Далее' }));
    // Избранного на экране нет — шаг пропущен, следом настройки.
    expect(await step('Настройки')).toHaveTextContent('3 из 3');
    expect(screen.queryByRole('button', { name: 'Пропустить' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Готово' }));
    expect(onboarding.get().tour).toBe(true);
    expect(readOnboarding().tour).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Новая встреча', { selector: 'button' })).not.toHaveAttribute(
      'data-coachmark-target',
    );

    // Повторный запуск — то же устройство: знакомства нет.
    unmount();
    render(<Home />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 800)));
    expect(screen.queryByRole('dialog')).toBeNull();

    // «Пройти знакомство» — снова с первого шага.
    act(() => replayOnboarding());
    expect(await step('Новая встреча')).toHaveTextContent('1 из 3');
  });

  /*
    Владелец, 19.12: «при входе с телефона страница листается вниз». Фокус на «Далее» без `preventScroll`
    браузер телефона доводит прокруткой — страница едет сама. Фокус остаётся (с клавиатуры шаг идёт дальше
    Enter), но прокрутки не просит.
  */
  it('фокус на «Далее» не прокручивает страницу', async () => {
    const calls: { target: Element; options?: FocusOptions }[] = [];
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
      calls.push({ target: this, options });
      focus.call(this, options);
    };
    try {
      render(<Home />);
      await step('Новая встреча');
      const next = screen.getByRole('button', { name: 'Далее' });
      await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
      expect(document.activeElement).toBe(next);
      expect(calls.filter((call) => call.options?.preventScroll !== true)).toEqual([]);
    } finally {
      HTMLElement.prototype.focus = focus;
    }
  });

  it('плита «Шифрованная встреча» на экране: шаг у неё — сразу за «Новой встречей»', async () => {
    render(<WithSealed shown />);
    expect(await step('Новая встреча')).toHaveTextContent('1 из 4');
    next();
    expect(await step('Шифрованная встреча')).toHaveTextContent(
      '2 из 4Шифрованная встречаЗвук, видео, показ экрана и чат слышат и видят только участники: расшифровать их не может даже наш сервер.',
    );
    expect(screen.getByText('Шифрованная встреча', { selector: 'button' })).toHaveAttribute(
      'data-coachmark-target',
    );
    next();
    expect(await step('Вас пригласили?')).toHaveTextContent('3 из 4');
    next();
    expect(await step('Настройки')).toHaveTextContent('4 из 4');
  });

  it('сервер ответил до начала знакомства, и плита проступила — шаг о ней есть', async () => {
    const { rerender } = render(<WithSealed shown={false} />);
    rerender(<WithSealed shown />);
    expect(await step('Новая встреча')).toHaveTextContent('1 из 4');
  });

  it('плиту ещё не видно — шага нет, и посреди знакомства он не появляется', async () => {
    const { rerender } = render(<WithSealed shown={false} />);
    expect(await step('Новая встреча')).toHaveTextContent('1 из 3');
    rerender(<WithSealed shown />);
    act(() => void window.dispatchEvent(new Event('resize')));
    expect(await step('Новая встреча')).toHaveTextContent('1 из 3');
    next();
    expect(await step('Вас пригласили?')).toHaveTextContent('2 из 3');
    act(() => void window.dispatchEvent(new Event('resize')));
    expect(await step('Вас пригласили?')).toHaveTextContent('2 из 3');
    fireEvent.click(screen.getByRole('button', { name: 'Пропустить' }));

    // Попросили снова — плита уже на экране, и шаг о ней есть.
    act(() => replayOnboarding());
    expect(await step('Новая встреча')).toHaveTextContent('1 из 4');
  });

  it('«Пропустить» закрывает его насовсем', async () => {
    render(<Home />);
    await step('Новая встреча');
    fireEvent.click(screen.getByRole('button', { name: 'Пропустить' }));
    expect(onboarding.get().tour).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('ждёт, пока закрыто окно поверх главной', async () => {
    const { rerender } = render(<HomeTour paused />);
    rerender(
      <>
        <button data-tour="create">Новая встреча</button>
        <HomeTour paused />
      </>,
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 800)));
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(
      <>
        <button data-tour="create">Новая встреча</button>
        <HomeTour />
      </>,
    );
    expect(await step('Новая встреча')).toBeInTheDocument();
  });

  /*
    Гость с кодом начинает набирать раньше, чем знакомство встало: оно забирало фокус, и от «123456789» в поле
    оставалась «1» (02.01.2027; в настоящем браузере — `e2e/first-press.spec.ts`).
  */
  describe('человек уже занят главной', () => {
    const wait = () => act(() => new Promise((resolve) => setTimeout(resolve, 800)));
    const field = () => screen.getByRole('textbox', { name: 'Код' });
    const busy: [string, () => void][] = [
      ['курсор в поле', () => act(() => field().focus())],
      [
        'что-то нажал',
        () => fireEvent.pointerDown(screen.getByText('Новая встреча', { selector: 'button' })),
      ],
      ['нажал клавишу', () => fireEvent.keyDown(document.body, { key: '1' })],
    ];

    it.each(busy)('%s — знакомство ждёт следующего открытия главной', async (_, touch) => {
      const { unmount } = render(<Home />);
      touch();
      // Клавиатура телефона меняет высоту окна, и шаги считаются заново раньше срока.
      fireEvent(window, new Event('resize'));
      await wait();
      expect(screen.queryByRole('dialog')).toBeNull();

      // Ушёл из поля, повернул телефон — поздно: знакомство встало бы под нажатием.
      act(() => field().blur());
      fireEvent(window, new Event('resize'));
      await wait();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(onboarding.get().tour, 'не пройдено').toBe(false);
      expect(readOnboarding().tour).toBe(false);

      unmount();
      render(<Home />);
      expect(await step('Новая встреча')).toHaveTextContent('1 из 3');
      expect(field()).not.toHaveFocus();
    });

    it('открыл и закрыл настройки — не встаёт; попросил «Пройти знакомство» — встаёт', async () => {
      const page = (paused: boolean) => (
        <>
          <button data-tour="create">Новая встреча</button>
          <HomeTour paused={paused} />
        </>
      );
      const { rerender } = render(page(false));
      fireEvent.pointerDown(document.body);
      rerender(page(true));
      rerender(page(false));
      await wait();
      expect(screen.queryByRole('dialog')).toBeNull();

      rerender(page(true));
      fireEvent.pointerDown(document.body);
      act(() => replayOnboarding());
      rerender(page(false));
      expect(await step('Новая встреча')).toBeInTheDocument();
    });

    it('нажимает «Далее» и поворачивает телефон — начатое знакомство остаётся', async () => {
      render(<Home />);
      await step('Новая встреча');
      const next = screen.getByRole('button', { name: 'Далее' });
      fireEvent.pointerDown(next);
      fireEvent.click(next);
      await step('Вас пригласили?');
      fireEvent(window, new Event('resize'));
      await wait();
      expect(screen.getByRole('dialog', { name: 'Вас пригласили?' })).toBeInTheDocument();
    });

    it('пришёл в поле, пока карточка вставала, — фокус остаётся у него', async () => {
      const frame = window.requestAnimationFrame.bind(window);
      const spy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) =>
        frame((time) => {
          if (screen.queryByRole('dialog')) field().focus();
          callback(time);
        }),
      );
      try {
        render(<Home />);
        await step('Новая встреча');
        await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
        expect(field()).toHaveFocus();
      } finally {
        spy.mockRestore();
      }
    });
  });
});
