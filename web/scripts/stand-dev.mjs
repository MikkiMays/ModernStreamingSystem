// Невыкаченный веб против выкаченной установки со всем медиа: страница — из этого рабочего каталога
// (dev-сервер Vite), ядро, SFU, службы и загрузки — настоящие на цели `CORD_STAND` (или `PLAYWRIGHT_BASE_URL`).
// Цель — только явно: стенда нет (прежний выведен 08.12.2026), а встречи на продукте настоящие.
//
//   CORD_STAND=https://cord.online node scripts/stand-dev.mjs          # https://127.0.0.1:5443 → цель
//   CORD_STAND_DEV=127.0.0.1:5443 PLAYWRIGHT_BASE_URL=https://cord.online npx playwright test e2e/…
//
// Зачем так. Ядро отвечает 403 на чужой `Origin` (`RequestGuard` сравнивает с `PUBLIC_URL`), а SFU
// пускает только страницу своей установки, поэтому обычный dev-сервер с прокси держит встречу секунд двадцать
// (скилл `verify`). Здесь браузер думает, что открыл саму цель: Chromium запускают с
// `--host-resolver-rules=MAP <имя цели>:443 127.0.0.1:5443` и `--ignore-certificate-errors`
// (это делает `playwright.config.ts` при `CORD_STAND_DEV`), а Vite на 5443 отдаёт приложение и
// проксирует `/api`, `/rtc` и `/uploads` настоящей цели — Node разрешает имя обычным DNS. Origin у
// запросов — адрес цели, медиа идёт напрямую на адреса SFU из ICE.
//
// Firefox правил имён не знает, и сменить вместе с адресом порт ему нечем. Для него рядом, на следующем порту, стоит прокси
// (CONNECT): имя цели он ведёт на dev-сервер, остальным отказывает. Его и сертификат берёт `e2e/browsers.ts`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const web = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const stand = process.env.CORD_STAND ?? process.env.PLAYWRIGHT_BASE_URL;
if (!stand) {
  console.error(
    'Нужна цель: CORD_STAND=https://… (или PLAYWRIGHT_BASE_URL). Стенда нет — продукт только явно.',
  );
  process.exit(2);
}
const [host, port] = (process.env.CORD_STAND_DEV ?? '127.0.0.1:5443').split(':');
const name = new URL(stand).hostname;

// Самоподписанный сертификат на имя стенда — только для этого браузера (`--ignore-certificate-errors`).
const certs = path.join(web, '.local', 'stand-dev');
const key = path.join(certs, 'key.pem');
const cert = path.join(certs, 'cert.pem');
if (!existsSync(cert)) {
  mkdirSync(certs, { recursive: true });
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '30',
      '-keyout',
      key,
      '-out',
      cert,
      '-subj',
      `/CN=${name}`,
      '-addext',
      `subjectAltName=DNS:${name}`,
    ],
    { stdio: 'ignore' },
  );
}

const upstream = { target: stand, changeOrigin: true, secure: true, ws: true };
const server = await createServer({
  root: web,
  configFile: path.join(web, 'vite.config.ts'),
  // Свой кэш зависимостей: `node_modules` у рабочих копий общий, и чужой dev-сервер не пересобирает его.
  cacheDir: path.join(web, '.local', 'stand-dev', 'vite'),
  server: {
    host,
    port: Number(port),
    strictPort: true,
    https: { key: readFileSync(key), cert: readFileSync(cert) },
    proxy: { '/api': upstream, '/rtc': upstream, '/uploads': upstream },
    // Клиент HMR открывает сокет на адрес страницы — то есть на «стенд», которого браузер не покидал.
    hmr: { clientPort: 443, host: name },
    // `node_modules` рабочей копии бывает ссылкой на общий каталог — шрифты оттуда тоже отдаются.
    fs: { allow: [web, realpathSync(path.join(web, 'node_modules'))] },
  },
});
await server.listen();

const proxy = http.createServer((_request, response) => response.writeHead(405).end());
proxy.on('connect', (request, client, head) => {
  client.on('error', () => {});
  if (request.url !== `${name}:443`) return client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  const page = net.connect(Number(port), host, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    page.write(head);
    page.pipe(client).pipe(page);
  });
  page.on('error', () => client.destroy());
  client.on('close', () => page.destroy());
});
proxy.listen(Number(port) + 1, host);
console.log(`stand-dev: https://${host}:${port} → ${stand}`);
console.log(`chromium: --host-resolver-rules="MAP ${name}:443 ${host}:${port}" --ignore-certificate-errors`);
console.log(`firefox: прокси http://${host}:${Number(port) + 1}`);
