import { afterEach, describe, expect, it, vi } from 'vitest';
import { legacySvcEncodings, parseShellGpu, policyPlatform, probeEncoders, vendorOf } from './codec-probe';
import { layerClassOf } from './layer-class';
import { detectPlatform } from './platform';
import { probeKey } from './codec-policy';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const level = { width: 1280, height: 720, fps: 30, bitrate: 3_000_000 };

/** Chromium с RTCRtpSender и `encodingInfo`, который отвечает «в железе» только на `hw`. */
function chromium(hw: string[], options: { webrtc?: boolean } = {}) {
  vi.stubGlobal('RTCRtpSender', {
    getCapabilities: () => ({
      codecs: ['video/VP8', 'video/H264', 'video/VP9', 'video/AV1', 'video/H265'].map((mimeType) => ({
        mimeType,
        clockRate: 90000,
      })),
    }),
  });
  const encodingInfo = vi.fn(async (config: MediaEncodingConfiguration) => {
    if (options.webrtc === false)
      throw new TypeError("The provided value 'webrtc' is not a valid enum value");
    const video = config.video as VideoConfiguration & { scalabilityMode?: string };
    const key = `${video.contentType}${video.scalabilityMode ? `/${video.scalabilityMode}` : ''}`;
    return {
      supported: true,
      smooth: true,
      powerEfficient: hw.includes(key),
    } as MediaCapabilitiesEncodingInfo;
  });
  vi.stubGlobal('navigator', { userAgent: 'Chrome/150 test', mediaCapabilities: { encodingInfo } });
  return encodingInfo;
}

describe('вопросы кодировщику (R152)', () => {
  it('у VP9/AV1 — с тем режимом слоёв, что пойдёт в сеть; у H.264/H.265 — без режима', async () => {
    const ask = chromium(['video/AV1/L1T3', 'video/H265']);
    const answers = await probeEncoders(
      [
        { codec: 'av1', mode: 'L1T3' },
        { codec: 'av1', mode: 'L1T1' },
        { codec: 'h265', mode: 'L1T1' },
        { codec: 'vp9', mode: 'L3T3_KEY' },
      ],
      level,
      'nvidia:2786:RTX 4070/32.0',
    );
    expect(answers[probeKey('av1', 'L1T3')]?.powerEfficient).toBe(true);
    expect(answers[probeKey('av1', 'L1T1')]?.powerEfficient).toBe(false);
    expect(answers[probeKey('h265', 'L1T1')]?.powerEfficient).toBe(true);
    expect(answers[probeKey('vp9', 'L3T3_KEY')]?.powerEfficient).toBe(false);
    const asked = ask.mock.calls.map(
      ([config]) => config.video as VideoConfiguration & { scalabilityMode?: string },
    );
    // Первый вопрос — проверка, знает ли браузер `type: 'webrtc'`.
    expect(asked.slice(1)).toEqual([
      {
        contentType: 'video/AV1',
        width: 1280,
        height: 720,
        bitrate: 3_000_000,
        framerate: 30,
        scalabilityMode: 'L1T3',
      },
      {
        contentType: 'video/AV1',
        width: 1280,
        height: 720,
        bitrate: 3_000_000,
        framerate: 30,
        scalabilityMode: 'L1T1',
      },
      { contentType: 'video/H265', width: 1280, height: 720, bitrate: 3_000_000, framerate: 30 },
      {
        contentType: 'video/VP9',
        width: 1280,
        height: 720,
        bitrate: 3_000_000,
        framerate: 30,
        scalabilityMode: 'L3T3_KEY',
      },
    ]);
    // Ответы — в кэш: тот же браузер и та же видеокарта больше не спрашивают.
    ask.mockClear();
    await probeEncoders([{ codec: 'av1', mode: 'L1T3' }], level, 'nvidia:2786:RTX 4070/32.0');
    expect(ask).not.toHaveBeenCalled();
    // Другой уровень — другой вопрос.
    await probeEncoders([{ codec: 'av1', mode: 'L1T3' }], { ...level, fps: 60 }, 'nvidia:2786:RTX 4070/32.0');
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('браузер не знает `type: webrtc` — ответов нет вовсе, политика решит вслепую', async () => {
    chromium([], { webrtc: false });
    expect(await probeEncoders([{ codec: 'h264', mode: 'L1T1' }], level, 'x')).toEqual({});
  });
});

describe('видеокарта и платформа', () => {
  it('поставщик по PCI-коду и по строке рендерера', () => {
    expect(vendorOf(0x10de)).toBe('nvidia');
    expect(vendorOf(0x1002)).toBe('amd');
    expect(vendorOf(0x8086)).toBe('intel');
    expect(vendorOf(0x1234)).toBe('other');
    expect(
      vendorOf('ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11 vs_5_0 ps_5_0, D3D11)'),
    ).toBe('nvidia');
    expect(vendorOf('ANGLE (AMD, AMD Radeon RX 7800 XT Direct3D11 vs_5_0 ps_5_0, D3D11)')).toBe('amd');
    expect(vendorOf('ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)')).toBe(
      'intel',
    );
    expect(vendorOf('Apple GPU')).toBe('apple');
    expect(vendorOf('Adreno (TM) 740')).toBe('qualcomm');
  });

  it('ответ оболочки без устройств — не подсказка', () => {
    expect(parseShellGpu({ devices: [], av1hw: { enabled: false } })).toEqual({
      vendors: [],
      av1hw: false,
      source: 'shell',
      identity: '',
    });
  });

  it('Telegram и телефон — свои лестницы; ПК в браузере — «desktop»', () => {
    const base = {
      os: 'other',
      mobile: false,
      standalone: false,
      app: false,
      telegram: false,
      desktopSafari: false,
    } as const;
    expect(policyPlatform({ ...base, telegram: true })).toBe('telegram');
    expect(policyPlatform({ ...base, os: 'android', mobile: true })).toBe('mobile');
    expect(policyPlatform({ ...base, app: true })).toBe('mobile');
    expect(policyPlatform(base)).toBe('desktop');
  });
});

describe('класс клиента для флага слоёв камеры (медиа-волна 2)', () => {
  const ua = {
    chrome:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
    edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0',
    yandex:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 YaBrowser/26.1.0.0 Safari/537.36',
    safari:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Safari/605.1.15',
    firefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0',
    iphone:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1',
    android:
      'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36',
  };
  const platformOf = (userAgent: string, extra: { telegram?: boolean; maxTouchPoints?: number } = {}) =>
    detectPlatform({
      userAgent,
      maxTouchPoints: extra.maxTouchPoints ?? 0,
      displayStandalone: false,
      nativeBridge: false,
      telegram: extra.telegram,
    });

  it('Chromium ПК (Chrome, Edge, Яндекс) — chromium; Safari macOS — safari; Firefox — firefox', () => {
    for (const name of ['chrome', 'edge', 'yandex'] as const)
      expect(layerClassOf(platformOf(ua[name]), ua[name], null), name).toBe('chromium');
    expect(layerClassOf(platformOf(ua.safari), ua.safari, null)).toBe('safari');
    expect(layerClassOf(platformOf(ua.firefox), ua.firefox, null)).toBe('firefox');
  });

  it('телефон — mobile, Mini App — telegram, клиент Windows — windows', () => {
    expect(layerClassOf(platformOf(ua.iphone), ua.iphone, null)).toBe('mobile');
    expect(layerClassOf(platformOf(ua.android), ua.android, null)).toBe('mobile');
    expect(layerClassOf(platformOf(ua.iphone, { telegram: true }), ua.iphone, null)).toBe('telegram');
    // iPad, назвавшийся Mac, — телефон по касанию, а не настольный Safari.
    expect(layerClassOf(platformOf(ua.safari, { maxTouchPoints: 5 }), ua.safari, null)).toBe('mobile');
    expect(layerClassOf(platformOf(ua.chrome), ua.chrome, 'electron')).toBe('windows');
  });

  it('VP9/AV1 по rid не раскладывает WebKit: Safari macOS и любой браузер iOS (`usesLegacySVCEncodings`)', () => {
    expect(legacySvcEncodings(platformOf(ua.safari))).toBe(true);
    expect(legacySvcEncodings(platformOf(ua.iphone))).toBe(true);
    expect(legacySvcEncodings(platformOf(ua.iphone, { telegram: true }))).toBe(true);
    expect(legacySvcEncodings(platformOf(ua.chrome))).toBe(false);
    expect(legacySvcEncodings(platformOf(ua.android))).toBe(false);
    expect(legacySvcEncodings(platformOf(ua.firefox))).toBe(false);
  });
});
