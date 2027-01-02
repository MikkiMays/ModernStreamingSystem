import { afterEach, describe, expect, it, vi } from 'vitest';
import { layerClassOf } from '../media/layer-class';
import { detectPlatform } from '../media/platform';
import { classChecked, classStanding } from './meeting-encryption';

/**
 * Где и с какой версии шифрованные встречи проверены вживую (Р-197, Р-211) — по тому, чем браузер себя называет.
 * Классификатор настоящий: слоям камеры хватает его ответа, а здесь «всё незнакомое на компьютере — Chromium» впускало бы
 * и того, на ком не смотрели.
 */
const KHTML = '(KHTML, like Gecko)';
const chrome = (version: string | number) =>
  `AppleWebKit/537.36 ${KHTML} Chrome/${version}.0.0.0 Safari/537.36`;
const fox = (version: number, system = 'Windows NT 10.0; Win64; x64') =>
  `Mozilla/5.0 (${system}; rv:${version}.0) Gecko/20100101 Firefox/${version}.0`;
const CHROME = chrome(143);
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const WINDOWS_7 = 'Mozilla/5.0 (Windows NT 6.1; Win64; x64)';
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64)';
const standing = (userAgent: string, maxTouchPoints = 0) => {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
  const platform = detectPlatform({
    userAgent,
    maxTouchPoints,
    displayStandalone: false,
    nativeBridge: false,
  });
  const name = layerClassOf(platform, userAgent, null);
  const said = classStanding(name);
  // Дверь спрашивает `classChecked`, самопроверка — причину: разойтись они не могут.
  expect(classChecked(name)).toBe(said === 'checked');
  return said;
};
afterEach(() => vi.unstubAllGlobals());

it.each<[string, string, number]>([
  ['Chrome в Windows', `${WINDOWS} ${CHROME}`, 0],
  ['Chrome на ноутбуке Windows с сенсорным экраном', `${WINDOWS} ${CHROME}`, 10],
  ['Chrome на Mac', `${MAC} ${CHROME}`, 0],
  ['Chrome в Linux', `${LINUX} ${CHROME}`, 0],
  ['Chromebook с сенсорным экраном', `Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${CHROME}`, 10],
  ['Edge', `${WINDOWS} ${CHROME} Edg/143.0.0.0`, 0],
  ['Яндекс Браузер', `${WINDOWS} ${CHROME.replace(' Safari', ' YaBrowser/25.12.0 Safari')}`, 0],
  ['Chrome без окна — им идут сценарии', `${WINDOWS} ${CHROME.replace('Chrome/', 'HeadlessChrome/')}`, 0],
  ['Firefox в Windows', fox(155), 0],
  ['Firefox в Linux', fox(155, 'X11; Linux x86_64'), 0],
])('проверен: %s', (_, agent, touch) => {
  expect(standing(agent, touch)).toBe('checked');
});

it.each<[string, string, number]>([
  ['Chrome на Android, «версия для ПК»', `${LINUX} ${CHROME}`, 5],
  ['и старый: обновление ему не поможет', `${LINUX} ${chrome(109)}`, 5],
  ['Firefox на Android, «версия для ПК»', fox(155, 'X11; Linux x86_64'), 5],
  [
    'Chrome на Android',
    `Mozilla/5.0 (Linux; Android 10; K) ${CHROME.replace(' Safari', ' Mobile Safari')}`,
    5,
  ],
  ['Firefox на Android', fox(155, 'Android 15; Mobile'), 5],
  ['WebKit внутри приложения Mac', `${MAC} AppleWebKit/605.1.15 ${KHTML}`, 0],
  ['Safari на Mac', `${MAC} AppleWebKit/605.1.15 ${KHTML} Version/18.5 Safari/605.1.15`, 0],
  [
    'Safari на iPhone',
    `Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 ${KHTML} Version/18.5 Mobile/15E148 Safari/604.1`,
    5,
  ],
  [
    'Safari на iPhone, «версия для ПК»',
    `${MAC} AppleWebKit/605.1.15 ${KHTML} Version/18.5 Safari/605.1.15`,
    5,
  ],
  ['Chrome на iPad', `${MAC} AppleWebKit/605.1.15 ${KHTML} CriOS/143.0.0.0 Safari/604.1`, 5],
  ['браузер GNOME (WebKitGTK)', `${LINUX} AppleWebKit/605.1.15 ${KHTML} Version/18.0 Safari/605.1.15`, 0],
  ['незнакомый', 'Mozilla/5.0', 0],
  ['Chrome без номера версии', `${WINDOWS} ${CHROME.replace('Chrome/143.0.0.0', 'Chrome/')}`, 0],
  ['Firefox без номера версии', fox(155).replace('Firefox/155.0', 'Firefox/'), 0],
])('ещё нет: %s', (_, agent, touch) => {
  expect(standing(agent, touch)).toBe('unchecked');
});

/** Ниже этих версий кадр не называет свой кодек, и картинки в шифрованной встрече нет (Р-211). */
describe('версия браузера', () => {
  const engines: Record<string, (version: number) => string> = {
    Chrome: (version) => `${WINDOWS} ${chrome(version)}`,
    'Chrome в Linux': (version) => `${LINUX} ${chrome(version)}`,
    'Chrome без окна': (version) => `${LINUX} ${chrome(version).replace('Chrome/', 'HeadlessChrome/')}`,
    Edge: (version) => `${WINDOWS} ${chrome(version)} Edg/${version}.0.0.0`,
    // У Opera и Яндекс Браузера свой счёт версий, и он меньше: смотрят на Chromium под ними.
    Opera: (version) => `${WINDOWS} ${chrome(version)} OPR/${version - 14}.0.0.0`,
    'Яндекс Браузер': (version) =>
      `${WINDOWS} ${chrome(version).replace(' Safari', ' YaBrowser/24.6.0.0 Safari')}`,
    Firefox: (version) => fox(version),
    'Firefox на Mac': (version) => fox(version, 'Macintosh; Intel Mac OS X 10.15'),
  };
  const CHROMIUM = ['Chrome', 'Chrome в Linux', 'Chrome без окна', 'Edge', 'Opera', 'Яндекс Браузер'];
  const FIREFOX = ['Firefox', 'Firefox на Mac'];
  const rows = (names: string[], versions: number[]) =>
    names.flatMap((name) => versions.map((version) => [name, version] as const));

  // 99 — чтобы версии сравнивались числами, а не строками; 140 — ESR, его ещё долго будут держать в организациях.
  it.each([...rows(CHROMIUM, [99, 109, 120, 124]), ...rows(FIREFOX, [99, 140, 142, 150])])(
    'старая: %s %i',
    (name, version) => {
      expect(standing(engines[name]!(version))).toBe('old');
    },
  );

  it('старая: Chrome 109 — последний для Windows 7', () => {
    expect(standing(`${WINDOWS_7} ${chrome(109)}`)).toBe('old');
  });

  it.each([...rows(CHROMIUM, [125, 126, 153, 1000]), ...rows(FIREFOX, [151, 155, 1000])])(
    'годится: %s %i',
    (name, version) => {
      expect(standing(engines[name]!(version))).toBe('checked');
    },
  );
});
