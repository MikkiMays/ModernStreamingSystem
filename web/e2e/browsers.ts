import type { LaunchOptions } from '@playwright/test';

/*
  Как запускать браузеры сценариев: общее для `playwright.config.ts` и для сценария, где в одной встрече сидят два разных
  движка — второй он запускает сам.

  Невыкаченный веб против стенда (`scripts/stand-dev.mjs`): браузер открывает имя стенда, но страница приходит с
  dev-сервера этого каталога, а ядро, SFU и службы — настоящие. Chromium ведёт туда правило имён; Firefox такого правила
  не знает, и его ведёт прокси того же скрипта на следующем порту. Без переменной — как всегда.
*/
const deployedUrl = process.env.PLAYWRIGHT_BASE_URL;
const standDev = deployedUrl ? process.env.CORD_STAND_DEV : undefined;
const standArgs = standDev
  ? [
      `--host-resolver-rules=MAP ${new URL(deployedUrl!).hostname}:443 ${standDev}`,
      '--ignore-certificate-errors',
    ]
  : [];

export const chromiumArgs = [
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--auto-select-desktop-capture-source=Entire screen',
  ...standArgs,
];

/** Порт прокси для Firefox — следующий за портом страницы. */
const proxyOf = (address: string) => {
  const [host, port] = address.split(':');
  return `http://${host}:${Number(port) + 1}`;
};

/** Флаги Chromium движку Firefox не годятся: поддельные устройства и разрешения у него — настройками профиля. */
export const firefoxLaunch: LaunchOptions = {
  ...(standDev ? { proxy: { server: proxyOf(standDev) } } : {}),
  firefoxUserPrefs: {
    'media.navigator.streams.fake': true,
    'media.navigator.permission.disabled': true,
    'media.autoplay.default': 0,
    'media.peerconnection.ice.loopback': true,
    'media.peerconnection.ice.obfuscate_host_addresses': false,
  },
};

/** Сертификат dev-сервера — самоподписанный, и страница стенда приходит с ним. */
export const ignoreHTTPSErrors = !!standDev;
