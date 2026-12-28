// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Подсказка начальной скорости `x-google-start-bitrate` — только в секции, по которой отправляем (Р-206). Описания здесь
 * той же формы, что у LiveKit 2.26.3 и SFU 1.14.1 в Chromium 153; адресов и отпечатков в них нет.
 */
type Direction = 'sendonly' | 'recvonly' | 'sendrecv' | 'inactive';
const AV1 = 'level-idx=5;profile=0;tier=0';
const H264 = 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f';
const H265 = 'level-id=93;profile-id=1;tier-flag=0;tx-mode=SRST';
const HINT = ';x-google-start-bitrate=864';

const head = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0 1 2 3\r\n';
const audio = (direction: Direction) =>
  `m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=${direction}\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;stereo=1\r\n`;
const video = (direction: Direction, params = `profile-id=0${HINT}`) =>
  `m=video 9 UDP/TLS/RTP/SAVPF 98 99\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\na=${direction}\r\na=rtpmap:98 VP9/90000\r\n` +
  `a=fmtp:98 ${params}\r\na=rtpmap:99 rtx/90000\r\na=fmtp:99 apt=98\r\n`;

/** Соединение-пустышка: помнит, что ему дали. */
function connection(refuses: (description: unknown) => unknown = () => undefined) {
  const given: { method: string; args: unknown[]; self: unknown }[] = [];
  const answer = async (method: string, args: unknown[], self: unknown) => {
    given.push({ method, args, self });
    const error = refuses(args[0]);
    if (error) throw error;
    return method;
  };
  class Connection {
    setLocalDescription(...args: unknown[]) {
      return answer('local', args, this);
    }
    setRemoteDescription(...args: unknown[]) {
      return answer('remote', args, this);
    }
  }
  vi.stubGlobal('RTCPeerConnection', Connection);
  return { Connection, given, last: () => given.at(-1)!.args };
}
const CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
const browser = (userAgent: string) => vi.stubGlobal('navigator', { userAgent });

let hint: typeof import('./start-hint');
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  vi.resetModules();
  hint = await import('./start-hint');
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  browser(CHROME);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('подсказка — только там, где отправляем', () => {
  it('своё описание: из секций приёма её нет, в секции отправки — на месте', () => {
    const offer = (rest: string) =>
      head + audio('recvonly') + video('recvonly', `profile-id=0${rest}`) + video('sendonly');
    expect(hint.hintWhereSent(offer(HINT), 'local')).toBe(offer(''));
  });

  it('ответ SFU: остаётся там, где принимает он, — это наша отправка', () => {
    const answer = (rest: string) =>
      head +
      video('sendonly', `profile-id=0${rest}`) +
      video('recvonly') +
      video('inactive', `profile-id=0${rest}`) +
      audio('sendonly');
    expect(hint.hintWhereSent(answer(HINT), 'remote')).toBe(answer(''));
  });

  it.each(['local', 'remote'] as const)('%s: секция в обе стороны — тоже отправка', (side) => {
    const sdp = head + video('sendrecv');
    expect(hint.hintWhereSent(sdp, side)).toBe(sdp);
  });

  it.each([
    ['VP9', `profile-id=0${HINT}`, 'profile-id=0'],
    ['AV1', AV1 + HINT, AV1],
    ['H.264', H264 + HINT, H264],
    ['H.265', H265 + HINT, H265],
    ['в начале строки', `x-google-start-bitrate=300;${AV1}`, AV1],
    ['в середине', `profile-id=0${HINT};x-google-max-bitrate=900`, 'profile-id=0;x-google-max-bitrate=900'],
  ])('%s: из строки уходит она одна', (_, before, after) => {
    expect(hint.hintWhereSent(head + video('recvonly', before), 'local')).toBe(
      head + video('recvonly', after),
    );
  });

  it('строка, где была только она, уходит целиком', () => {
    const one = (line: string) =>
      `${head}m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\na=rtpmap:96 VP8/90000\r\n${line}a=rtcp-fb:96 nack\r\n`;
    expect(hint.hintWhereSent(one('a=fmtp:96 x-google-start-bitrate=864\r\n'), 'local')).toBe(one(''));
  });

  it('подсказки нет — та же строка, что бы в описании ни было', () => {
    for (const sdp of ['', 'audio video', head + video('recvonly', 'profile-id=0'), 'm=video\r\n\r\n'])
      expect(hint.hintWhereSent(sdp, 'local')).toBe(sdp);
  });

  it.each([
    ['направление не названо', head + video('recvonly').replace('a=recvonly\r\n', '')],
    ['направлений два', head + video('recvonly').replace('a=recvonly\r\n', 'a=recvonly\r\na=sendonly\r\n')],
    ['подсказка не в секции', `${head}a=x-google-start-bitrate=1\r\n${video('recvonly', 'profile-id=0')}`],
    ['подсказка у звука', head + audio('recvonly').replace('stereo=1', `stereo=1${HINT}`)],
    ['не в строке fmtp', head + video('recvonly', 'profile-id=0') + 'a=x-google-start-bitrate:864\r\n'],
    ['записана иначе', head + video('recvonly', 'profile-id=0; x-google-start-bitrate=864')],
    ['не число', head + video('recvonly', 'profile-id=0;x-google-start-bitrate=fast')],
  ])('%s — описание незнакомое', (_, sdp) => {
    expect(() => hint.hintWhereSent(sdp, 'local')).toThrow(hint.Unfamiliar);
    // Незнакомое — всё описание: и секция, которую мы бы поняли, остаётся, какой была.
    expect(() => hint.hintWhereSent(sdp + video('recvonly'), 'local')).toThrow(hint.Unfamiliar);
  });
});

describe('перехват', () => {
  const offer = { type: 'offer', sdp: head + video('recvonly') + video('sendonly') } as const;
  const trimmed = { type: 'offer', sdp: head + video('recvonly', 'profile-id=0') + video('sendonly') };
  const answer = { type: 'answer', sdp: head + video('sendonly') + video('recvonly') } as const;

  it.each([
    [
      'Windows',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Cord/1.2.0 Chrome/150.0.0.0 Electron/42.0.0 Safari/537.36',
    ],
    ['Edge', `${CHROME} Edg/153.0.0.0`],
    // Так зовётся Chromium без окна — им проверяют e2e и лаборатория.
    ['без окна', CHROME.replace('Chrome/', 'HeadlessChrome/')],
  ])('Chromium (%s) — включена', (_, userAgent) => {
    browser(userAgent);
    connection();
    expect(hint.installStartHint(hint.CHECKED_SDK)).toBe(true);
  });

  it('правит оба описания; описание вызывающего, соединение и ответ — прежние', async () => {
    const { given } = connection();
    expect(hint.installStartHint(hint.CHECKED_SDK)).toBe(true);
    const pc = new RTCPeerConnection();
    const before = { ...offer };
    await expect(pc.setLocalDescription(before)).resolves.toBe('local');
    await expect(pc.setRemoteDescription(answer)).resolves.toBe('remote');
    expect(before).toEqual(offer);
    expect(given).toEqual([
      { method: 'local', args: [trimmed], self: pc },
      {
        method: 'remote',
        args: [{ type: 'answer', sdp: head + video('sendonly', 'profile-id=0') + video('recvonly') }],
        self: pc,
      },
    ]);
  });

  it('прежняя форма, с обратными вызовами, — как есть: об отказе она говорит им, и правка его не увидела бы', async () => {
    const { last } = connection();
    hint.installStartHint(hint.CHECKED_SDK);
    const args = [offer, () => {}, () => {}];
    const legacy = new RTCPeerConnection() as unknown as Record<string, (...args: unknown[]) => unknown>;
    await legacy.setLocalDescription!(...args);
    expect(last()).toEqual(args);
    expect(last()[0]).toBe(offer);
  });

  it('править нечего — браузеру уходит тот же объект; без описания вызов остаётся без него', async () => {
    const { last } = connection();
    hint.installStartHint(hint.CHECKED_SDK);
    const pc = new RTCPeerConnection();
    const clean = { type: 'answer', sdp: head + video('recvonly') } as const;
    await pc.setRemoteDescription(clean);
    expect(last()[0]).toBe(clean);
    await pc.setLocalDescription();
    expect(last()).toEqual([]);
    for (const odd of [undefined, null, { type: 'rollback' }, 'v=0', { type: 'offer', sdp: 7 }]) {
      await pc.setLocalDescription(odd as never);
      expect(last()).toEqual([odd]);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('незнакомое описание и ошибка: уходит то же самое, в журнале — одна строка без самого описания', async () => {
    const { last } = connection();
    hint.installStartHint(hint.CHECKED_SDK);
    const pc = new RTCPeerConnection();
    const odd = { type: 'offer', sdp: offer.sdp.replace('a=recvonly\r\n', 'a=candidate:1 192.0.2.7\r\n') };
    const broken = {
      type: 'offer',
      get sdp(): string {
        throw new Error('192.0.2.7');
      },
    };
    for (const description of [broken, odd, broken]) {
      await pc.setLocalDescription(description as never);
      expect(last()[0]).toBe(description);
    }
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/192\.0\.2|m=video|fmtp/);
    // Знакомое после незнакомого правится, как и прежде.
    await pc.setLocalDescription(offer);
    expect(last()[0]).toEqual(trimmed);
  });

  it.each([
    ['Firefox', 'Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0'],
    [
      'Safari',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    ],
    [
      'Chrome на iPhone — WebKit',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/153.0.0.0 Mobile/15E148 Safari/604.1',
    ],
  ])('другой движок (%s): описание — как есть, и это не ошибка', async (_, userAgent) => {
    browser(userAgent);
    const { last } = connection();
    expect(hint.installStartHint(hint.CHECKED_SDK)).toBe(false);
    await new RTCPeerConnection().setLocalDescription(offer);
    expect(last()[0]).toBe(offer);
    expect(warn).not.toHaveBeenCalled();
  });

  it('другая версия SDK: описание — как есть, в журнале одна строка', async () => {
    const { last } = connection();
    expect(hint.installStartHint('2.27.0')).toBe(false);
    expect(hint.installStartHint('2.27.0')).toBe(false);
    await new RTCPeerConnection().setLocalDescription(offer);
    expect(last()[0]).toBe(offer);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('второй раз не ставится, а место без включения описаний не трогает', async () => {
    const { Connection, last } = connection();
    hint.seatStartHint();
    const seated = Connection.prototype.setLocalDescription;
    await new RTCPeerConnection().setLocalDescription(offer);
    expect(last()[0]).toBe(offer);
    hint.installStartHint(hint.CHECKED_SDK);
    hint.installStartHint(hint.CHECKED_SDK);
    expect(Connection.prototype.setLocalDescription).toBe(seated);
    await new RTCPeerConnection().setLocalDescription(offer);
    expect(last()[0]).toEqual(trimmed);
  });

  it('браузер без WebRTC или с закрытым прототипом — встреча идёт, как шла', () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    expect(hint.installStartHint(hint.CHECKED_SDK)).toBe(false);
    const { Connection } = connection();
    Object.freeze(Connection.prototype);
    expect(hint.installStartHint(hint.CHECKED_SDK)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('браузер отказал правленому описанию', () => {
  const offer = { type: 'offer', sdp: head + video('recvonly') + video('sendonly') } as const;
  const trimmed = { type: 'offer', sdp: head + video('recvonly', 'profile-id=0') + video('sendonly') };
  const refusal = (name = 'InvalidAccessError') => new DOMException('192.0.2.7 a=fmtp:98', name);
  const isEdited = (description: unknown) => (description as { sdp: string }).sdp === trimmed.sdp;

  it.each(['setLocalDescription', 'setRemoteDescription'] as const)(
    '%s: тем же вызовом уходит то, что пришло, и дальше страница описаний не правит',
    async (method) => {
      const mirrored = { type: 'answer', sdp: head + video('sendonly') + video('recvonly') } as const;
      const description = method === 'setLocalDescription' ? offer : mirrored;
      const { given } = connection((one) => one !== description && refusal());
      hint.installStartHint(hint.CHECKED_SDK);
      const pc = new RTCPeerConnection();
      await expect(pc[method](description)).resolves.toBe(
        method === 'setLocalDescription' ? 'local' : 'remote',
      );
      expect(given.map(({ args }) => args[0] === description)).toEqual([false, true]);
      expect(given.every(({ self, args }) => self === pc && args.length === 1)).toBe(true);

      await pc[method](description);
      // Следующая встреча той же страницы — новое соединение и новое включение.
      expect(hint.installStartHint(hint.CHECKED_SDK)).toBe(false);
      await new RTCPeerConnection()[method](description);
      expect(given.slice(2).map(({ args }) => args[0] === description)).toEqual([true, true]);
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/192\.0\.2|m=video|fmtp/);
    },
  );

  it('отказано сразу двум — строка в журнале всё равно одна', async () => {
    connection((one) => isEdited(one) && refusal());
    hint.installStartHint(hint.CHECKED_SDK);
    const both = [new RTCPeerConnection(), new RTCPeerConnection()];
    await Promise.all(both.map((pc) => pc.setLocalDescription(offer)));
    expect(warn).toHaveBeenCalledOnce();
  });

  it('отказано и прежнему — вызывающий получает именно эту ошибку, а страница больше не правит', async () => {
    const errors = [refusal(), refusal('OperationError')];
    const { given, last } = connection(() => errors.shift());
    hint.installStartHint(hint.CHECKED_SDK);
    const pc = new RTCPeerConnection();
    const second = errors[1];
    await expect(pc.setLocalDescription(offer)).rejects.toBe(second);
    expect(given).toHaveLength(2);
    await pc.setLocalDescription(offer);
    expect(last()[0]).toBe(offer);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('дело в самом соединении — оно закрыто или занято: ошибка — вызывающему, правка остаётся', async () => {
    let closed = true;
    const { last } = connection(() => closed && refusal('InvalidStateError'));
    hint.installStartHint(hint.CHECKED_SDK);
    await expect(new RTCPeerConnection().setLocalDescription(offer)).rejects.toThrow('192.0.2.7');
    closed = false;
    await new RTCPeerConnection().setLocalDescription(offer);
    expect(isEdited(last()[0])).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('описание, которого правка не касалась, второй раз не пробуют, и правке отказ не в счёт', async () => {
    const clean = { type: 'offer', sdp: head + video('sendonly') } as const;
    const error = refusal();
    const { given, last } = connection((one) => one === clean && error);
    hint.installStartHint(hint.CHECKED_SDK);
    const pc = new RTCPeerConnection();
    await expect(pc.setLocalDescription(clean)).rejects.toBe(error);
    expect(given).toHaveLength(1);
    await pc.setLocalDescription(offer);
    expect(isEdited(last()[0])).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});
