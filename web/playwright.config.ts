import { isIPv4 } from 'node:net';
import { defineConfig, devices } from '@playwright/test';
const deployedUrl = process.env.PLAYWRIGHT_BASE_URL;
/*
  Невыкаченный веб против стенда (`scripts/stand-dev.mjs`): браузер открывает имя стенда, но страница
  приходит с dev-сервера этого каталога, а ядро, SFU и службы — настоящие. Без переменной — как всегда.
*/
const standDev = process.env.CORD_STAND_DEV;
const standArgs =
  standDev && deployedUrl
    ? [
        `--host-resolver-rules=MAP ${new URL(deployedUrl).hostname}:443 ${standDev}`,
        '--ignore-certificate-errors',
      ]
    : [];
/*
  Продукт через российский вход без смены DNS (`docs/architecture/russian-entry-msk.md` §10.3, `e2e/entry.spec.ts`):
  имя продукта на 443 браузер этого прогона ищет по адресу входа, остальные имена — как всегда. Сертификат обязан
  быть настоящим: вход пропускает TLS насквозь, и чужой сертификат здесь — дефект, а не помеха проверке.
  Переменная — для `e2e/entry.spec.ts`: правило действует на весь прогон, и любой сценарий, запущенный вместе с ним,
  тоже пойдёт через вход (со своими встречами). `CORD_ENTRY_STRICT=1` (прогон после выкатки) без адреса входа или
  имени продукта — ошибка: иначе сценарий входа тихо стал бы «skipped».
*/
const entryIp = process.env.CORD_ENTRY_IP;
if (process.env.CORD_ENTRY_STRICT === '1' && (!entryIp || !deployedUrl))
  throw new Error(
    'CORD_ENTRY_STRICT=1 требует CORD_ENTRY_IP и PLAYWRIGHT_BASE_URL: без них проверять нечего',
  );
if (entryIp && !isIPv4(entryIp)) throw new Error('CORD_ENTRY_IP — IPv4-адрес входа, например 157.22.241.114');
if (entryIp && standDev)
  throw new Error('CORD_ENTRY_IP и CORD_STAND_DEV ведут одно имя в разные места: задайте одно');
const entryArgs =
  entryIp && deployedUrl ? [`--host-resolver-rules=MAP ${new URL(deployedUrl).hostname}:443 ${entryIp}`] : [];
export default defineConfig({
  testDir: './e2e',
  // Все сценарии, кроме знакомства, — от лица уже знакомого человека (E13, `e2e/global-setup.ts`).
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 45000,
  webServer: deployedUrl
    ? undefined
    : {
        command: 'npm run dev -- --strictPort',
        url: 'http://127.0.0.1:5173/',
        reuseExistingServer: !process.env.CI,
        timeout: 60000,
        stdout: 'pipe',
      },
  use: {
    baseURL: deployedUrl ?? 'http://localhost:5173',
    storageState: '.local/e2e/returning.json',
    // Сценарии читают русский текст. Язык браузера выбирается сам из переведённых (E14-B), а
    // Playwright по умолчанию — en-US: без этой строки e2e увидели бы английский интерфейс.
    locale: 'ru-RU',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: {
      // Стенд «разных адресов» (scripts/test-addresses): каждое соединение браузера — со своего адреса пула, как у
      // разных людей; защита от злоупотреблений на стенде не ослабляется.
      ...(process.env.CORD_TEST_PROXY ? { proxy: { server: process.env.CORD_TEST_PROXY } } : {}),
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--auto-select-desktop-capture-source=Entire screen',
        ...standArgs,
        ...entryArgs,
      ],
    },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chromium' },
    },
    // Преобразование кадров в Firefox своё, поэтому самопроверка шифрования идёт и в нём — пока только по просьбе: прогон
    // долгий, а ждать его каждому изменению незачем. Флаги Chromium ему не годятся, поддельные устройства — настройками.
    ...(process.env.E2EE_CHECK_FIREFOX === '1'
      ? [
          {
            name: 'firefox',
            testMatch: 'e2ee-check.spec.ts',
            use: {
              ...devices['Desktop Firefox'],
              launchOptions: {
                firefoxUserPrefs: {
                  'media.navigator.streams.fake': true,
                  'media.navigator.permission.disabled': true,
                  'media.autoplay.default': 0,
                  'media.peerconnection.ice.loopback': true,
                  'media.peerconnection.ice.obfuscate_host_addresses': false,
                },
              },
            },
          },
        ]
      : []),
  ],
  reporter: [['list'], ['html', { open: 'never' }]],
});
