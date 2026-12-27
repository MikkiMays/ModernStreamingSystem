// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localNetworks } from '../../media/local-networks';
import { measureNode, measureUdp } from '../../media/node-probe';
import { udpOpen } from '../../media/udp-probe';
import { MediaCipher } from '../media/host';
import { living, page } from '../media/testing-host';
import { fakeRtc, FakeWorker } from '../media/testing-rtc';
import { createEncryptedMedia } from './media';

/**
 * Страница открывает и свои соединения — без медиа, ради замеров сети. Слой шифрования держит все соединения страницы, и
 * замер обязан либо идти как обычно, либо кончиться ничем: неверный диагноз сети хуже отсутствующего.
 */

page();

const STUN = 'stun:stun.example:3478';
const measured = async () => ({
  networks: await localNetworks(),
  open: await udpOpen([{ urls: STUN }]),
  udp: typeof (await measureUdp(STUN)),
});
const WORKS = { networks: '192.0.2.7', open: true, udp: 'number' };
/** «Не вышло» — и ни одного слова о сети: смены сети нет, UDP не назван закрытым, замера узла нет. */
const NEUTRAL = { networks: null, open: true, udp: 'undefined' };

function bench() {
  const { Connection } = fakeRtc();
  // Соединение с одним каналом данных: предложение, кандидаты, конец сбора.
  const probing = Connection.prototype as unknown as Record<string, unknown>;
  probing.createDataChannel = () => ({});
  probing.createOffer = () => Promise.resolve({ type: 'offer', sdp: '' });
  const native = Connection.prototype.setLocalDescription;
  Connection.prototype.setLocalDescription = function (description) {
    const pc = this as unknown as { onicecandidate?: (event: { candidate: unknown }) => void };
    for (const candidate of [
      { type: 'host', address: '192.0.2.7' },
      { type: 'srflx', address: '198.51.100.7' },
      null,
    ])
      queueMicrotask(() => pc.onicecandidate?.({ candidate }));
    return native.call(this, description);
  };
  const workers: FakeWorker[] = [];
  const media = createEncryptedMedia({
    cipher: (events) =>
      living(
        new MediaCipher({
          createWorker: () => {
            workers.push(new FakeWorker());
            return workers.at(-1) as unknown as Worker;
          },
          events,
        }),
      ),
  });
  return { media, workers };
}

describe('замеры сети рядом с шифрованной встречей', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', async () => ({ ok: true }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('до неё, во время и после — обычные; пока она кончается — ничего не говорят о сети', async () => {
    const { media, workers } = bench();
    expect(await measured()).toEqual(WORKS);
    media.prepare();
    workers[0]!.say({ t: 'ready' });
    expect(await measured()).toEqual(WORKS);

    // Комната не закрылась вовремя: слой уже кончен, а соединения страницы он ещё держит.
    const stuck = media.close(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(5000);
    await stuck;
    expect(await measured()).toEqual(NEUTRAL);
    // Замер узла пропадает целиком: без UDP остаток читался бы как «UDP до узла закрыт».
    const node = {
      id: 'a',
      title: {},
      rtcUrl: '',
      probeUrl: 'https://a.example',
      stun: STUN,
      control: false,
    };
    expect(await measureNode(node)).toBeNull();
  });

  it('встреча кончилась как положено — замеры прежние', async () => {
    const { media, workers } = bench();
    media.prepare();
    workers[0]!.say({ t: 'ready' });
    await media.close(Promise.resolve());
    expect(await measured()).toEqual(WORKS);
  });
});
