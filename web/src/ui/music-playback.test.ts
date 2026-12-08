import { describe, expect, it } from 'vitest';
import type { MusicState, MusicTrack } from '../core/services';
import {
  afterMove,
  afterPrevious,
  afterPromote,
  afterRemove,
  afterSkip,
  classifyQuery,
  dropIndex,
  foresee,
  followClock,
  foresightSpent,
  formatDuration,
  legacyNeedle,
  needlePosition,
  offeredSources,
  playbackPosition,
} from './music-playback';

const song = (id: string): MusicTrack => ({
  id,
  title: id,
  artist: '',
  duration: 100,
  addedBy: 'Кто-то',
  source: 'upload',
  cover: null,
});

const state = (patch: Partial<MusicState> = {}): MusicState => ({
  roomId: 'room',
  enabled: true,
  paused: false,
  position: 0,
  revision: 5,
  status: 'playing',
  error: null,
  participantId: 'bot',
  repeat: false,
  queue: [song('один'), song('два'), song('три')],
  ...patch,
});

describe('часы и очередь музыкальной панели', () => {
  it('показывает минуты и секунды и не пугается мусора', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(65.7)).toBe('1:05');
    expect(formatDuration(-3)).toBe('0:00');
  });

  it('предлагает только те источники, которые есть у сервера, и в своём порядке', () => {
    expect(offeredSources(['soundcloud', 'yandex', 'upload', 'какой-то новый'])).toEqual([
      'upload',
      'yandex',
      'soundcloud',
    ]);
    expect(offeredSources(undefined)).toEqual(['upload', 'yandex', 'youtube', 'soundcloud']);
    // Музыки из беседы Telegram больше нет (прежний бот снят): служба постарше ещё называет её — не предлагаем.
    expect(offeredSources(['upload', 'telegram'])).toEqual(['upload']);
  });

  /** Главное свойство предсказания: оно живёт ровно до первого состояния новее своего. */
  it('показывает нажатие до ответа и уступает первому же свежему состоянию', () => {
    const served = state({ revision: 5, paused: false });
    const foresight = { base: 5, patch: { paused: true } };
    expect(foresee(served, foresight)?.paused).toBe(true);
    expect(foresightSpent(served, foresight)).toBe(false);

    const answered = state({ revision: 6, paused: true });
    expect(foresee(answered, foresight)?.paused).toBe(true);
    expect(foresightSpent(answered, foresight)).toBe(true);
  });

  it('без предсказания и без состояния ничего не выдумывает', () => {
    expect(foresee(undefined, { base: 1, patch: { paused: true } })).toBeUndefined();
    expect(foresee(state(), null)?.paused).toBe(false);
  });

  it('двигает иглу только пока играет и не дальше конца трека', () => {
    const anchor = { position: 10, at: 1000 };
    expect(playbackPosition(anchor, 3000, true, 100)).toBe(12);
    expect(playbackPosition(anchor, 3000, false, 100)).toBe(10);
    expect(playbackPosition(anchor, 999_000, true, 100)).toBe(100);
  });

  it('игла отстаёт от позиции издателя на запас буфера — как и звук (R03, R44)', () => {
    const anchor = { position: 10, at: 1000 };
    // Издатель сообщает время отправки, а слышим мы его на 600 мс позже.
    expect(playbackPosition(anchor, 3000, true, 100, 600)).toBeCloseTo(11.4);
    // Только что начатый трек — с нуля, а не с минус полсекунды.
    expect(playbackPosition({ position: 0, at: 1000 }, 1200, true, 100, 600)).toBe(0);
    // На паузе звука нет и вычитать нечего.
    expect(playbackPosition(anchor, 3000, false, 100, 600)).toBe(10);
  });

  /*
    Игла по общим часам службы (`clock`): у всех слушателей одно место — и у живой дорожки (там это приближение
    в пределах полсекунды), и с долгим опросом, где позиция без часов поправлялась бы раз в 20 с, а не 2 с.
  */
  describe('игла по общим часам', () => {
    const CLOCK = { trackId: 'один', position: 10, anchor: 1_000_000, paused: false, url: null, next: null };

    it('часы и время службы есть — место по часам; на паузе — место паузы', () => {
      expect(needlePosition(state({ clock: CLOCK }), 1_005_000, 99)).toBe(15);
      expect(needlePosition(state({ clock: { ...CLOCK, paused: true } }), 1_005_000, 99)).toBe(10);
    });

    it('нет часов (служба постарше) или они не сверены — прежний расчёт', () => {
      expect(needlePosition(state(), 1_005_000, 99)).toBe(99);
      expect(needlePosition(state({ clock: null }), 1_005_000, 99)).toBe(99);
      expect(needlePosition(state({ clock: CLOCK }), null, 99)).toBe(99);
    });

    it('не дальше конца трека и не раньше начала', () => {
      expect(needlePosition(state({ clock: CLOCK }), 1_000_000 + 200_000, 0)).toBe(100);
      // До `anchor` трек с начала ещё не начался: игла на нуле, а не на минус секунде.
      expect(needlePosition(state({ clock: { ...CLOCK, position: 0 } }), 999_000, 7)).toBe(0);
    });

    it('часы другого трека (очередь уже ушла дальше) — прежний расчёт, а не чужое место', () => {
      expect(needlePosition(state({ clock: { ...CLOCK, trackId: 'два' } }), 1_005_000, 3)).toBe(3);
    });

    /*
      Старт после перемотки, продолжения и нового трека служба назначает на `LEAD_MS` (1,5 с) вперёд, и до `anchor`
      все стоят на `position` (`playback.settle`). Место раньше него было бы скачком иглы назад после своего же
      нажатия.
    */
    it('до `anchor` игла стоит на месте старта, а не уходит назад на фору службы', () => {
      const seek = { ...CLOCK, position: 42 };
      expect(needlePosition(state({ clock: seek }), 998_500, 7)).toBe(42);
      expect(needlePosition(state({ clock: seek }), 1_000_500, 7)).toBe(42.5);
    });
  });

  /*
    Отсчёт без часов (`legacyNeedle`): позиция из ответа службы плюс прошедшее. Звук встал или пошёл — отсчёт от
    того места, что игла показывала: с долгим опросом позиции из ответа бывает и 20 с, и пауза до ответа службы
    иначе отбрасывала бы иглу назад, а продолжение после долгой паузы — вперёд на всю паузу.
  */
  describe('игла без часов', () => {
    const at = (
      previous: Parameters<typeof legacyNeedle>[0],
      playing: boolean,
      now: number,
      served = 10,
      trackId = 'один',
    ) => legacyNeedle(previous, { served, trackId, playing, now, limit: 100, behindMs: 600 });

    it('позиция службы плюс прошедшее, минус запас буфера — как раньше', () => {
      const first = at(null, true, 1000);
      expect(first.position).toBeCloseTo(9.4);
      expect(at(first.anchor, true, 3000).position).toBeCloseTo(11.4);
    });

    it('звук встал (пауза до ответа службы) — игла стоит там, где была, а не на позиции из ответа', () => {
      const playing = at(at(null, true, 1000).anchor, true, 3000);
      const stopped = at(playing.anchor, false, 3000);
      expect(stopped.position).toBeCloseTo(11.4);
      expect(at(stopped.anchor, false, 60_000).position).toBeCloseTo(11.4);
    });

    it('звук пошёл после долгой паузы — от места паузы, а не вперёд на всю паузу', () => {
      const paused = at(null, false, 1000);
      expect(paused.position).toBe(10);
      const resumed = at(paused.anchor, true, 300_000);
      expect(resumed.position).toBeCloseTo(9.4);
      expect(at(resumed.anchor, true, 302_000).position).toBeCloseTo(11.4);
    });

    it('новая позиция службы или другой трек — отсчёт от них заново', () => {
      const playing = at(at(null, false, 1000).anchor, true, 5000);
      expect(at(playing.anchor, true, 5000, 42).position).toBeCloseTo(41.4);
      expect(at(playing.anchor, false, 5000, 10, 'два').position).toBe(10);
    });

    it('место по часам: снимет нажатие часы — игла продолжит от него, без запаса буфера', () => {
      const shown = followClock(at(null, true, 1000).anchor, 35, 1000, true);
      expect(at(shown, true, 2000).position).toBeCloseTo(36);
      // Пауза до ответа: стоит там, куда дошла.
      expect(at(shown, false, 1500).position).toBeCloseTo(35.5);
    });
  });

  /*
    Нажатие, которое двигает иглу (пауза, перемотка, другой трек), часы службы ещё не знают: до ответа игла идёт
    от места нажатия, а не по часам — иначе полоса показывала бы не то, что нажали. Очередь и повтор иглу не
    двигают: часы остаются, и игла при перестановке не дёргается.
  */
  /*
    До ответа службы часы — те, что покажут нажатие. Перемотка, «следующий», «назад» — стоящие часы на месте
    нажатия: служба поставит туда же `position` и до своего `anchor` будет стоять на нём, поэтому игла не прыгает
    ни на нажатии, ни на ответе. «Пауза» — часов нет: где игла встанет, знает только она сама (`legacyNeedle`).
    «Продолжить» — прежние часы паузы: стоять на её месте до старта. Очередь и повтор иглу не двигают.
  */
  it('предсказание нажатия: стоящие часы на месте нажатия, у «паузы» — никаких, у «продолжить» — часы паузы', () => {
    const clock = { trackId: 'один', position: 10, anchor: 1_000_000, paused: false, url: 'f', next: null };
    const served = state({ revision: 5, position: 10, clock });
    const standing = (trackId: string, position: number) => ({
      trackId,
      position,
      anchor: 0,
      paused: true,
      url: null,
      next: null,
    });
    expect(foresee(served, { base: served.revision, patch: { paused: true } })?.clock).toBeNull();
    expect(foresee(served, { base: 5, patch: { position: 42 } })?.clock).toEqual(standing('один', 42));
    expect(foresee(served, { base: 5, patch: afterSkip(served) })?.clock).toEqual(standing('два', 0));
    expect(foresee(served, { base: 5, patch: afterPrevious(42)! })?.clock).toEqual(standing('один', 0));
    expect(foresee(served, { base: 5, patch: { repeat: true } })?.clock).toBe(clock);
    expect(foresee(served, { base: 5, patch: afterRemove(served, 'два') })?.clock).toBe(clock);
    // Убрали последний трек — стоять негде.
    const alone = state({ revision: 5, queue: [song('один')], clock });
    expect(foresee(alone, { base: 5, patch: afterRemove(alone, 'один') })?.clock).toBeNull();
    // «Продолжить» с паузы: часы паузы стоят на её месте, пока служба не назначит старт.
    const paused = state({ revision: 7, paused: true, clock: { ...clock, paused: true, position: 12 } });
    expect(foresee(paused, { base: 7, patch: { paused: false, status: 'playing' } })?.clock).toBe(
      paused.clock,
    );
    // Служба ответила — её часы.
    const answered = state({ revision: 6, paused: true, clock: { ...clock, paused: true, position: 12 } });
    expect(foresee(answered, { base: 5, patch: { paused: true } })?.clock).toBe(answered.clock);
  });

  it('«назад»: дольше трёх секунд — с начала, иначе ждём службу', () => {
    expect(afterPrevious(42)).toEqual({ position: 0 });
    expect(afterPrevious(2.5)).toBeUndefined();
  });

  it('при повторе «следующий» отправляет трек в конец, без повтора — убирает', () => {
    expect(afterSkip(state()).queue?.map((t) => t.id)).toEqual(['два', 'три']);
    expect(afterSkip(state({ repeat: true })).queue?.map((t) => t.id)).toEqual(['два', 'три', 'один']);
  });

  it('«следующим» ставит трек сразу за играющим, не трогая играющий', () => {
    expect(afterPromote(state(), song('три')).queue?.map((t) => t.id)).toEqual(['один', 'три', 'два']);
  });

  it('обнуляет позицию, только если убрали именно тот трек, что играет', () => {
    expect(afterRemove(state({ position: 42 }), 'два').position).toBe(42);
    expect(afterRemove(state({ position: 42 }), 'один').position).toBe(0);
  });

  it('переставляет трек на любое место после играющего, как служба', () => {
    const four = state({ queue: [song('один'), song('два'), song('три'), song('четыре')] });
    expect(afterMove(four, 'четыре', 1).queue?.map((t) => t.id)).toEqual(['один', 'четыре', 'два', 'три']);
    expect(afterMove(four, 'два', 99).queue?.map((t) => t.id)).toEqual(['один', 'три', 'четыре', 'два']);
    expect(afterMove(four, 'три', 0).queue?.map((t) => t.id)).toEqual(['один', 'три', 'два', 'четыре']);
    // Играющий не переставляется, пропавший — тоже: предсказывать нечего.
    expect(afterMove(four, 'один', 2)).toEqual({});
    expect(afterMove(four, 'пятый', 1)).toEqual({});
  });

  it('место при перетаскивании — сколько строк выше указателя, но не раньше первого после играющего', () => {
    const middles = [20, 60, 100];
    expect(dropIndex(middles, 0)).toBe(1);
    expect(dropIndex(middles, 59)).toBe(1);
    expect(dropIndex(middles, 61)).toBe(2);
    expect(dropIndex(middles, 400)).toBe(3);
  });
});

describe('одно поле: поиск или ссылка', () => {
  it('пустое и текст', () => {
    expect(classifyQuery('   ')).toEqual({ kind: 'empty' });
    expect(classifyQuery('  daft   punk ')).toEqual({ kind: 'text', text: 'daft punk' });
  });

  it('узнаёт ссылки площадок, которые музыка открывает', () => {
    expect(classifyQuery('https://youtu.be/dQw4w9WgXcQ')).toEqual({
      kind: 'link',
      source: 'youtube',
      url: 'https://youtu.be/dQw4w9WgXcQ',
    });
    expect(classifyQuery(' https://music.youtube.com/watch?v=dQw4w9WgXcQ ')).toMatchObject({
      kind: 'link',
      source: 'youtube',
    });
    expect(classifyQuery('https://m.soundcloud.com/artist/track')).toMatchObject({ source: 'soundcloud' });
    expect(classifyQuery('https://music.yandex.ru/album/1/track/2')).toMatchObject({ source: 'yandex' });
  });

  it('чужая ссылка — не запрос в поиск', () => {
    expect(classifyQuery('https://example.com/song.mp3')).toEqual({ kind: 'foreign' });
    expect(classifyQuery('http://youtube.com.evil.test/watch?v=x')).toEqual({ kind: 'foreign' });
  });
});
