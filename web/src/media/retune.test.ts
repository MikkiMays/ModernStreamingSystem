import { describe, expect, it } from 'vitest';
import { fakeCameraTrack } from './fake-track';
import { retune } from './retune';

describe('ступень лестницы на работающей дорожке', () => {
  it('меняет слои у того же отправителя, а не публикует дорожку заново', async () => {
    const { track, sender, lock, layers } = fakeCameraTrack();
    expect(await retune(track, { resolution: 1080, fps: 30 })).toBe(true);
    expect(sender.setParameters).toHaveBeenCalledOnce();
    expect(lock.lock).toHaveBeenCalledOnce();
    const [q, h, f] = layers();
    expect(f).toMatchObject({ scaleResolutionDownBy: 1440 / 1080, maxBitrate: 4500000, maxFramerate: 30 });
    // Подпорки мельче новой ступени остаются собой по кадру, а битрейт ужимают в той же доле, что верх (16 → 4,5 Мбит/с).
    expect(h).toMatchObject({ scaleResolutionDownBy: 2, maxBitrate: 562500, maxFramerate: 30 });
    expect(q).toMatchObject({ scaleResolutionDownBy: 4, maxBitrate: 140625, maxFramerate: 15 });
  });

  it('возвращается наверх от опубликованных подпорок, а не от ужатых', async () => {
    const { track, layers } = fakeCameraTrack();
    await retune(track, { resolution: 720, fps: 30 });
    // На 720p подпорка того же размера была бы второй копией верхнего слоя — она ужимается вдвое.
    expect(layers().map((layer) => layer.scaleResolutionDownBy)).toEqual([8, 4, 2]);
    await retune(track, { resolution: 1440, fps: 30 });
    expect(layers().map((layer) => layer.scaleResolutionDownBy)).toEqual([4, 2, 1]);
    // 1440p30 вместо опубликованных 1440p60: верх — 8 из 16 Мбит/с, подпорки — та же половина.
    expect(layers().map((layer) => layer.maxBitrate)).toEqual([250000, 1000000, 8000000]);
  });

  /*
    Ревью волны 2, M1: ступень К2 (путь TCP/TLS, которому плохо) и ступень нагрузки опускают верх, а подпорки держали
    опубликованный битрейт — на 720p30 → 480p30 отдача падала только до 2,1 Мбит/с вместо 1,2.
  */
  it('камера 720p30 слоями: ступень 480p30 — 1,64 Мбит/с, 480p15 — 1,06, возврат — 3,4 как опубликовали', async () => {
    const { track, layers } = fakeCameraTrack({ width: 1280, height: 720 });
    Object.assign(track, {
      encodings: [
        { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 200_000, maxFramerate: 30 },
        { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 700_000, maxFramerate: 30 },
        { rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 2_500_000, maxFramerate: 30 },
      ],
    });
    const total = () => layers().reduce((sum, layer) => sum + (layer.maxBitrate ?? 0), 0);
    await retune(track, { resolution: 480, fps: 30 }, 'h264');
    expect(layers().map((layer) => layer.maxBitrate)).toEqual([100_000, 336_000, 1_200_000]);
    expect(total()).toBe(1_636_000);
    await retune(track, { resolution: 480, fps: 15 }, 'h264');
    expect(layers().map((layer) => [layer.maxBitrate, layer.maxFramerate])).toEqual([
      [100_000, 15],
      [210_000, 15],
      [750_000, 15],
    ]);
    await retune(track, { resolution: 720, fps: 30 }, 'h264');
    expect(layers().map((layer) => layer.maxBitrate)).toEqual([200_000, 700_000, 2_500_000]);
  });

  it('пересчитывает подпорки, когда захват вырос', async () => {
    const { track, settings, layers } = fakeCameraTrack({ width: 1920, height: 1080 });
    // Запись о слоях снимается с того кадра, с которым публиковали: 1080p → подпорки 270p и 540p.
    await retune(track, { resolution: 1080, fps: 30 });
    Object.assign(settings, { width: 2560, height: 1440 });
    await retune(track, { resolution: 1440, fps: 30 });
    expect(layers().map((layer) => layer.scaleResolutionDownBy)).toEqual([1440 / 270, 1440 / 540, 1]);
  });

  it('не зажигает слой, который LiveKit погасил битрейтом (Firefox)', async () => {
    const { track, sender, layers } = fakeCameraTrack();
    const params = sender.getParameters();
    params.encodings[0]!.maxBitrate = 10;
    await sender.setParameters(params);
    await retune(track, { resolution: 1080, fps: 30 });
    expect(layers()[0]!.maxBitrate).toBe(10);
  });

  it('отказывается, если слоёв не столько, сколько опубликовали', async () => {
    const { track, sender } = fakeCameraTrack();
    Object.assign(track, { encodings: [{ rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 6000000 }] });
    expect(await retune(track, { resolution: 1080, fps: 30 })).toBe(false);
    expect(sender.setParameters).not.toHaveBeenCalled();
  });
});
