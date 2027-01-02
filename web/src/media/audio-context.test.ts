import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridgesRates, createAudioContext, forgetRatesForTests } from './audio-context';

/*
  Частота контекста встречи (Р-213). Firefox до 148 не принимает поток одной частоты в контекст другой: в контексте на
  48 кГц при звуковой карте на 44,1 не подключить ни чужой голос, ни свой микрофон. Спрашивают сам движок, и только
  Firefox; остальным — ни одного лишнего контекста.
*/
const UA = {
  Firefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0',
  'Firefox на Android': 'Mozilla/5.0 (Android 15; Mobile; rv:142.0) Gecko/142.0 Firefox/142.0',
  Chrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  'Safari на Mac':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15',
  iPhone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1',
  'Firefox на iPhone':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/142.0 Mobile/15E148 Safari/605.1.15',
  'Chrome на Android':
    'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
};

interface Made {
  options?: AudioContextOptions;
  sampleRate: number;
  state: string;
  /** Сколько раз к нему пробовали подключить поток. */
  tried: number;
}

/** Движок: какая частота у карты, сводит ли он чужую, берётся ли за 48 кГц. */
function engine({ rate = 44100, bridges = false, takes48 = true, native = true } = {}) {
  const made: Made[] = [];
  vi.stubGlobal(
    'AudioContext',
    class implements Made {
      state = 'suspended';
      tried = 0;
      sampleRate: number;
      constructor(readonly options?: AudioContextOptions) {
        if (options?.sampleRate && !takes48) throw new DOMException('частота', 'NotSupportedError');
        if (!options && !native) throw new DOMException('устройство', 'InvalidStateError');
        this.sampleRate = options?.sampleRate ?? rate;
        made.push(this);
      }
      createMediaStreamDestination() {
        return { stream: { rate: this.sampleRate } };
      }
      createMediaStreamSource(stream: { rate: number }) {
        this.tried += 1;
        if (!bridges && stream.rate !== this.sampleRate)
          throw new DOMException(
            'Connecting AudioNodes from AudioContexts with different sample-rate is currently not supported.',
            'NotSupportedError',
          );
        return {};
      }
      async close() {
        this.state = 'closed';
      }
    },
  );
  return made;
}
const browser = (name: keyof typeof UA) => vi.stubGlobal('navigator', { userAgent: UA[name] });
const alive = (made: Made[]) => made.filter((context) => context.state !== 'closed');

afterEach(() => {
  forgetRatesForTests();
  vi.unstubAllGlobals();
});

describe('контекст встречи', () => {
  it('Firefox частоты не сводит, карта на 44,1 — контекст на частоте карты', () => {
    browser('Firefox');
    const made = engine();
    const context = createAudioContext() as unknown as Made;
    expect(context.sampleRate).toBe(44100);
    // Без частоты, но с тем же `latencyHint`: так функция отвечает и движку, который отказал в 48 кГц.
    expect(context.options).toEqual({ latencyHint: 'interactive' });
    expect(alive(made)).toEqual([context]);
    expect(bridgesRates()).toBe(false);
  });

  it('тот же Firefox, карта на 48 — контекст на 48 кГц, пробный закрыт', () => {
    browser('Firefox');
    const made = engine({ rate: 48000 });
    const context = createAudioContext() as unknown as Made;
    expect(context.options).toEqual({ latencyHint: 'interactive', sampleRate: 48000 });
    expect(alive(made)).toEqual([context]);
    expect(made).toHaveLength(2);
    // Частоты совпали — пробовать нечего, и в контексте встречи не остаётся чужого узла.
    expect(context.tried).toBe(0);
    expect(bridgesRates()).toBe(true);
  });

  it('Firefox, который частоты сводит, остаётся на 48 кГц', () => {
    browser('Firefox');
    const made = engine({ bridges: true });
    const context = createAudioContext() as unknown as Made;
    expect(context.options).toEqual({ latencyHint: 'interactive', sampleRate: 48000 });
    expect(alive(made)).toEqual([context]);
    expect(made).toHaveLength(2);
    expect(bridgesRates()).toBe(true);
  });

  it('спросить Firefox не вышло — как раньше, 48 кГц', () => {
    browser('Firefox');
    const made = engine({ native: false });
    const context = createAudioContext() as unknown as Made;
    expect(context.sampleRate).toBe(48000);
    expect(alive(made)).toEqual([context]);
    expect(bridgesRates()).toBe(true);
  });

  it('Firefox на телефоне — тот же движок и та же проба', () => {
    browser('Firefox на Android');
    engine();
    expect(createAudioContext()?.sampleRate).toBe(44100);
  });

  it.each(['Chrome', 'Safari на Mac', 'iPhone', 'Firefox на iPhone', 'Chrome на Android'] as const)(
    '%s не пробуют: один контекст, на 48 кГц',
    (name) => {
      browser(name);
      // Движок нарочно тот, что частот не сводит: окажись проба и здесь, контекст вышел бы другим.
      const made = engine();
      expect(bridgesRates()).toBe(true);
      expect(made).toHaveLength(0);
      const context = createAudioContext() as unknown as Made;
      expect(made).toEqual([context]);
      expect(context.options).toEqual({ latencyHint: 'interactive', sampleRate: 48000 });
      expect(context.state).not.toBe('closed');
    },
  );

  it.each(['Chrome', 'Firefox'] as const)('%s отказал в 48 кГц — контекст без частоты', (name) => {
    browser(name);
    const made = engine({ takes48: false });
    const context = createAudioContext() as unknown as Made;
    expect(context.options).toEqual({ latencyHint: 'interactive' });
    expect(made).toEqual([context]);
  });

  it('звука в браузере нет вовсе — null', () => {
    browser('Firefox');
    vi.stubGlobal('AudioContext', undefined);
    expect(createAudioContext()).toBeNull();
    expect(bridgesRates()).toBe(true);
  });
});

describe('ответ движка', () => {
  it('до встречи спрашивают настройки — один раз; каждая встреча спрашивает заново', () => {
    browser('Firefox');
    const made = engine();
    expect(bridgesRates()).toBe(false);
    expect(bridgesRates()).toBe(false);
    expect(made).toHaveLength(2);
    expect(alive(made)).toHaveLength(0);
    // Наушники сменились на карту с 48 кГц — следующая встреча это узнаёт, и настройки вместе с ней.
    const next = engine({ rate: 48000 });
    expect(createAudioContext()?.sampleRate).toBe(48000);
    expect(next).toHaveLength(2);
    expect(bridgesRates()).toBe(true);
  });
});
