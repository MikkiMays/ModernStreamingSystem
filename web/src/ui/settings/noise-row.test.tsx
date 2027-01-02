import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultAudio, type AudioPreferences } from '../../core/preferences';
import { forgetRatesForTests } from '../../media/audio-context';
import { NoiseRow } from './media-fields';

/*
  «Усиленное» там, где наш шумодав не работает (Р-213): Firefox до 148 не подаёт микрофон в контекст на 48 кГц. Строка
  говорит, что подавляет сам браузер, и «Усиленное» не даёт выбрать — как и браузеру без AudioWorklet.
*/
const enhanced: AudioPreferences = { ...defaultAudio, suppression: 'rnnoise', suppressionChosen: true };
function firefox(bridges: boolean) {
  vi.stubGlobal('AudioWorkletNode', class {});
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
    'Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0',
  );
  vi.stubGlobal(
    'AudioContext',
    class {
      sampleRate: number;
      constructor(options?: AudioContextOptions) {
        this.sampleRate = options?.sampleRate ?? 44100;
      }
      createMediaStreamDestination = () => ({ stream: {} });
      createMediaStreamSource = () => {
        if (!bridges) throw new DOMException('частоты', 'NotSupportedError');
      };
      close = async () => {};
    },
  );
}
const option = (name: string) => screen.getByRole('radio', { name });

afterEach(() => {
  cleanup();
  forgetRatesForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('движок частот не сводит — выбрано «Стандартное», «Усиленное» недоступно', () => {
  firefox(false);
  const change = vi.fn();
  render(<NoiseRow audio={enhanced} change={change} />);
  expect(option('Стандартное')).toBeChecked();
  expect(option('Усиленное')).not.toBeChecked();
  expect(option('Усиленное')).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(option('Выкл.'));
  expect(change).toHaveBeenCalledExactlyOnceWith({ ...enhanced, suppression: 'off' });
});

it('движок сводит — «Усиленное» выбрано и доступно, как прежде', () => {
  firefox(true);
  render(<NoiseRow audio={enhanced} change={vi.fn()} />);
  expect(option('Усиленное')).toBeChecked();
  expect(option('Усиленное')).not.toHaveAttribute('aria-disabled', 'true');
});
