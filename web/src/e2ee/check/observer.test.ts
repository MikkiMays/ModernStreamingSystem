// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { hex, unhex } from '../cfe1/bytes';
import { layouts } from '../cfe1/codecs/index';
import { sample } from '../cfe1/testing';
import { bytesOf, filling, frame, h264Key, vp9Delta, vp9Key, type TestFrame } from '../media/testing';
import type { PipeOptions } from '../media/messages';
import { FOREIGN_SETS } from './nals';
import { FrameObserver, onRead } from './observer';

const send: PipeOptions = { id: 1, role: 'send', media: 'video' };
const receive: PipeOptions = { id: 2, role: 'receive', media: 'video' };
const key = sample('h264-main-320x180').frames[0]!.data;
const delta = sample('h264-main-320x180').frames.find((one) => !one.key)!.data;
const h264 = (data: Uint8Array) => frame('video/H264', data);

describe('наблюдатель проверки', () => {
  it('первый ключевой кадр отправителя: начало, NAL, наборы; дельта его не заменяет', () => {
    const watch = new FrameObserver();
    watch.tap(send, h264(delta));
    watch.tap(send, h264(key));
    watch.tap(send, h264(h264Key(true)));
    const [note] = watch.notes();
    expect(note).toMatchObject({ id: 1, codec: 'h264', keys: 2, bareKeys: 0 });
    expect(note!.first).toMatchObject({ head: hex(key.subarray(0, 64)), types: [7, 8, 6, 5], sliceType: 7 });
    expect(note!.first!.sets).toEqual(layouts.h264.own(key).map(hex));
  });
  it('у остальных кодеков — только начало', () => {
    const watch = new FrameObserver();
    watch.tap(send, frame('video/VP9', vp9Delta()));
    watch.tap(send, frame('video/VP9', vp9Key()));
    expect(watch.notes()[0]).toMatchObject({
      codec: 'vp9',
      keys: 1,
      first: { head: hex(vp9Key()), types: null, sets: null },
    });
  });
  it('приёмник: типы наборов ключевого кадра и первой дельты; байт кадра в отчёте нет', () => {
    const watch = new FrameObserver();
    watch.tap(receive, h264(key));
    watch.tap(receive, h264(delta));
    expect(watch.notes()[0]).toMatchObject({ psets: { key: [7, 8], delta: [] }, first: null, bareKeys: 0 });
    watch.tap(receive, h264(h264Key(false)));
    expect(watch.notes()[0]).toMatchObject({ keys: 2, bareKeys: 1 });
  });

  it('снимает наборы с каждого второго ключевого кадра — и только когда велено', () => {
    const watch = new FrameObserver();
    expect(watch.strip(send, key)).toBe(key);
    watch.setMode({ codec: 'h264', strip: true, replace: false });
    const sets = [key, delta, key, key, key].map((data) => layouts.h264.own(watch.strip(send, data)).length);
    expect(sets).toEqual([2, 0, 0, 2, 0]);
    expect(watch.strip(send, delta)).toBe(delta);
  });

  it('на проводе: у ключевого кадра без своих наборов стоят наборы памяти', () => {
    const watch = new FrameObserver();
    watch.setMode({ codec: 'h264', strip: true, replace: false });
    const bare = watch.strip(send, watch.strip(send, key));
    watch.tap(send, h264(key));
    expect(watch.tamper(send, key)).toBe(key);
    watch.tap(send, h264(bare));
    watch.tamper(send, key);
    expect(watch.notes()[0]).toMatchObject({
      keys: 2,
      bareKeys: 1,
      wire: { keys: 2, matched: 2, replaced: 0 },
    });
    watch.tamper(send, bare);
    expect(watch.notes()[0]!.wire).toMatchObject({ keys: 3, matched: 2 });
  });

  it('подмена на проводе — у ключевых кадров выбранного кодека', () => {
    const watch = new FrameObserver();
    watch.setMode({ codec: 'h264', strip: false, replace: true });
    const wire = watch.tamper(send, key);
    expect(layouts.h264.own(wire).map(hex)).toEqual(FOREIGN_SETS.h264.map(hex));
    expect(watch.tamper(send, delta)).toBe(delta);
    expect(watch.notes()[0]!.wire).toMatchObject({ keys: 1, replaced: 1 });
    watch.setMode({ codec: null, strip: false, replace: false });
    expect(watch.tamper(send, key)).toBe(key);
  });
  it('чужие наборы в том, что уходит декодеру, — замечены, и только они', () => {
    const watch = new FrameObserver();
    watch.setMode({ codec: 'h264', strip: false, replace: true });
    const swapped = watch.tamper(send, key);
    watch.tap(receive, h264(key));
    expect(watch.notes().find(({ id }) => id === receive.id)).toMatchObject({ keys: 1, foreign: 0 });
    watch.tap(receive, h264(swapped));
    watch.tap(receive, h264(delta));
    expect(watch.notes().find(({ id }) => id === receive.id)).toMatchObject({ keys: 2, foreign: 1 });
    watch.tap(receive, h264(swapped));
    expect(watch.notes().find(({ id }) => id === receive.id)).toMatchObject({ foreign: 2 });
  });
  it('звук не трогается', () => {
    const watch = new FrameObserver();
    watch.setMode({ codec: 'h264', strip: true, replace: true });
    const audio: PipeOptions = { ...send, media: 'audio' };
    const data = unhex('f8fffe');
    expect(watch.strip(audio, data)).toBe(data);
    expect(watch.tamper(audio, data)).toBe(data);
    const one = frame('audio/opus', data);
    watch.tap(audio, one);
    expect(bytesOf(one)).toEqual(data);
    expect(watch.notes()[0]).toMatchObject({ codec: 'opus', keys: 0, first: null });
  });

  describe('называет ли кадр свой кодек', () => {
    const audio: PipeOptions = { ...send, id: 3, media: 'audio' };
    const namesOf = (options: PipeOptions, ...frames: TestFrame[]) => {
      const watch = new FrameObserver();
      for (const one of frames) watch.arrive(options, one);
      return watch.notes()[0]?.names;
    };
    const [named, unnamed] = [frame('video/VP9', vp9Key()), frame(undefined, vp9Key(), { payloadType: 96 })];
    it('видео — только именем: номера типа шифру мало', () => {
      expect(namesOf(send, named, named)).toEqual({ frames: 2, unnamed: 0 });
      expect(namesOf(receive, named, unnamed, named)).toEqual({ frames: 3, unnamed: 1 });
    });
    it('звук — именем или номером типа', () => {
      const data = filling(1);
      expect(namesOf(audio, frame('audio/opus', data))).toEqual({ frames: 1, unnamed: 0 });
      expect(namesOf(audio, frame(undefined, data, { payloadType: 0 }))).toEqual({ frames: 1, unnamed: 0 });
      expect(namesOf(audio, frame(undefined, data))).toEqual({ frames: 1, unnamed: 1 });
    });
    it('пустое заполнение — не кадр: имени у него никто не спрашивает', () => {
      expect(namesOf(send, frame(undefined, new Uint8Array(0)))).toEqual({ frames: 0, unnamed: 0 });
    });
  });
});

describe('чтение потока', () => {
  it('каждый кадр замечен раньше, чем его получит читатель, — и получит он тот же самый', async () => {
    const frames = [frame('video/VP9', vp9Key()), frame(undefined, vp9Delta())];
    const readable = new ReadableStream<TestFrame>({
      start(controller) {
        for (const one of frames) controller.enqueue(one);
        controller.close();
      },
    });
    const log: string[] = [];
    onRead(readable, (one) => log.push(`seen ${frames.indexOf(one as TestFrame)}`));
    const reader = readable.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read())
      log.push(`read ${frames.indexOf(next.value)}`);
    expect(log).toEqual(['seen 0', 'read 0', 'seen 1', 'read 1']);
    await reader.cancel();
  });
});
