import { afterEach, expect, it, vi } from 'vitest';
import { layerClassOf } from '../media/layer-class';
import { detectPlatform } from '../media/platform';
import { classChecked } from './meeting-encryption';

/**
 * Где шифрованные встречи проверены вживую (Р-197) — по тому, чем браузер себя называет. Классификатор настоящий: слоям
 * камеры хватает его ответа, а здесь «всё незнакомое на компьютере — Chromium» впускало бы и того, на ком не смотрели.
 */
const KHTML = '(KHTML, like Gecko)';
const CHROME = `AppleWebKit/537.36 ${KHTML} Chrome/143.0.0.0 Safari/537.36`;
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const checked = (userAgent: string, maxTouchPoints: number) => {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
  const platform = detectPlatform({
    userAgent,
    maxTouchPoints,
    displayStandalone: false,
    nativeBridge: false,
  });
  return classChecked(layerClassOf(platform, userAgent, null));
};
afterEach(() => vi.unstubAllGlobals());

it.each<[string, string, number]>([
  ['Chrome в Windows', `${WINDOWS} ${CHROME}`, 0],
  ['Chrome на ноутбуке Windows с сенсорным экраном', `${WINDOWS} ${CHROME}`, 10],
  ['Chrome на Mac', `${MAC} ${CHROME}`, 0],
  ['Chrome в Linux', `Mozilla/5.0 (X11; Linux x86_64) ${CHROME}`, 0],
  ['Chromebook с сенсорным экраном', `Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${CHROME}`, 10],
  ['Edge', `${WINDOWS} ${CHROME} Edg/143.0.0.0`, 0],
  [
    'Яндекс Браузер',
    `${WINDOWS} AppleWebKit/537.36 ${KHTML} Chrome/142.0.0.0 YaBrowser/25.12.0 Safari/537.36`,
    0,
  ],
  ['Chrome без окна — им идут сценарии', `${WINDOWS} ${CHROME.replace('Chrome/', 'HeadlessChrome/')}`, 0],
  [
    'Firefox в Windows',
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0`,
    0,
  ],
  ['Firefox в Linux', 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0', 0],
])('проверено: %s', (_, agent, touch) => {
  expect(checked(agent, touch)).toBe(true);
});

it.each<[string, string, number]>([
  ['Chrome на Android, «версия для ПК»', `Mozilla/5.0 (X11; Linux x86_64) ${CHROME}`, 5],
  [
    'Firefox на Android, «версия для ПК»',
    'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
    5,
  ],
  ['WebKit внутри приложения Mac', `${MAC} AppleWebKit/605.1.15 ${KHTML}`, 0],
  ['Safari на Mac', `${MAC} AppleWebKit/605.1.15 ${KHTML} Version/18.5 Safari/605.1.15`, 0],
  [
    'Safari на iPhone, «версия для ПК»',
    `${MAC} AppleWebKit/605.1.15 ${KHTML} Version/18.5 Safari/605.1.15`,
    5,
  ],
  ['Chrome на iPad', `${MAC} AppleWebKit/605.1.15 ${KHTML} CriOS/143.0.0.0 Safari/604.1`, 5],
  [
    'браузер GNOME (WebKitGTK)',
    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 ${KHTML} Version/18.0 Safari/605.1.15`,
    0,
  ],
  ['незнакомый', 'Mozilla/5.0', 0],
])('ещё нет: %s', (_, agent, touch) => {
  expect(checked(agent, touch)).toBe(false);
});
