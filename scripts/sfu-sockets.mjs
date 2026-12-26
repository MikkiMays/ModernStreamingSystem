#!/usr/bin/env node
/**
 * Где SFU слушает медиа: сокет порта медиа — на адресе узла и ни на одном другом IPv4 (Р-182).
 *
 *   node scripts/sfu-sockets.mjs [--wait=30] [infra/generated/livekit.json]    из каталога установки, на машине с SFU
 *
 * ЗАЧЕМ. SFU, который слушает медиа ещё и на мостах Docker, разыгрывает при запуске, какой сокет получит соединения
 * участников (`livekit-config.mjs`, `SFU_GLOBAL_IPV6`). Проигрыш не виден ни в журнале, ни в проверках здоровья: сигнал
 * работает, встреча идёт, только медиа молча уходит с UDP на TCP и ретранслятор. Так было неделями. Поэтому проверяется
 * не настройка, а сама машина: какие сокеты открыты на самом деле.
 *
 * ЧТО ГОВОРИТ — одной строкой и кодом выхода:
 *   0, PASS — первый порт медиа среди IPv4 занят только на `rtc.node_ip`;
 *   1, FAIL — он занят и на других адресах (названы) либо SFU работает, а на своём адресе сокета нет: адреса нет на
 *          самой машине (NAT «один к одному» не поддерживается) или он появился после запуска SFU;
 *   2, SKIP — «не знаю», с отметкой причины: `no-sfu` — SFU не работает, `no-ss` — нет команды `ss` или она упала,
 *          `no-config` — нет конфигурации или её не прочитать. Это не успех: сразу после перезапуска SFU поднимается
 *          несколько секунд (`--wait=30` ждёт его сам), а дольше — он не поднялся.
 * Сокеты IPv6 названы, но исхода не решают: такой адрес объявляется сам собой, жребия между ними нет.
 *
 * В `livekit.json` — ключи API: в вывод идут только адрес, порт, путь файла и код ошибки, ошибка разбора не цитируется.
 * Проверку зовут и `scripts/smoke.mjs`, `update.sh`, `infra/standby/promote.sh`.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const CONFIG = 'infra/generated/livekit.json';
/** ICE/TCP SFU (`rtc.tcp_port`): порт слушается, пока SFU работает, — по нему видно, есть ли он на машине. */
const SFU_TCP_PORT = 7881;

/**
 * Адреса, на которых занят порт, — из вывода `ss -H -lun` или `ss -H -ltn` (четвёртый столбец — свой адрес). `*` — сокет
 * на всех адресах сразу, включая IPv4; `[::ffff:a.b.c.d]` — тот же IPv4; `%lo` — имя интерфейса, не часть адреса.
 */
export function holders(listing, port) {
  const v4 = new Set();
  const v6 = new Set();
  for (const line of listing.split('\n')) {
    const local = line.trim().split(/\s+/)[3] ?? '';
    const at = local.lastIndexOf(':');
    if (at < 0 || local.slice(at + 1) !== String(port)) continue;
    const address = local.slice(0, at).replace(/%.*$/, '').replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d+\.)/, '');
    (address === '*' || isIPv4(address) ? v4 : v6).add(address);
  }
  return { v4: [...v4].sort(), v6: [...v6].sort() };
}

/** Первый порт `rtc.udp_port`: число или строка-диапазон `"7882-7897"`; не порт — null. */
export function firstPort(value) {
  const match = /^(\d+)(-\d+)?$/.exec(String(value));
  const port = match ? Number(match[1]) : 0;
  return port >= 1 && port <= 65535 ? port : null;
}

/** Исход по снятым спискам сокетов: `{ status: 'pass' | 'fail' | 'skip', line }`, у `skip` — ещё `cause` и `why`. */
export function verdict({ nodeIp, port, tcpPort, udp, tcp }) {
  const { v4, v6 } = holders(udp, port);
  const also = `IPv6: ${v6.length ? v6.join(', ') : 'нет'}`;
  const others = v4.filter((address) => address !== nodeIp);
  // Чужой сокет виден и без SFU: порт мог занять кто угодно, поэтому строка говорит о порте, а не о SFU.
  if (others.length)
    return fail(
      `на порту медиа ${port} слушают и другие адреса: ${others.join(', ')} (адрес узла — ${nodeIp}; ${also}) — ` +
        'SFU со старой конфигурацией: configure.mjs --refresh и перезапуск SFU без встреч; или порт занят другой ' +
        'программой: ss -lunp',
    );
  if (!listening(tcp, tcpPort)) return noSfu(tcpPort);
  if (v4.length)
    return { status: 'pass', line: `PASS: SFU слушает медиа только на адресе узла ${nodeIp}:${port}; ${also}` };
  return fail(
    `у SFU нет сокета медиа на собственном адресе ${nodeIp}:${port} (${also}) — этого адреса нет на самой машине ` +
      '(ip -4 addr; за NAT «один к одному» Cord не работает) или он появился после запуска SFU: тогда перезапустить SFU',
  );
}

const listening = (tcp, port) => {
  const { v4, v6 } = holders(tcp, port);
  return v4.length + v6.length > 0;
};
const fail = (text) => ({ status: 'fail', line: `FAIL: ${text}` });
const skip = (cause, why) =>
  ({ status: 'skip', cause, why, line: `SKIP (${cause}): сокеты медиа SFU не проверены — ${why}` });
const noSfu = (port) => skip('no-sfu', `SFU не работает, TCP ${port} никто не слушает: docker compose logs livekit`);

/** `rtc` порождённой конфигурации — `{ rtc }` или `{ problem }` словами, без содержимого файла. */
async function readRtc(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    return { problem: `${file} не прочитать (${error.code})` };
  }
  let rtc;
  try {
    rtc = JSON.parse(text)?.rtc;
  } catch {
    // Без текста ошибки: Node цитирует в нём сам файл, а в файле — ключи.
    return { problem: `${file} — не JSON` };
  }
  if (!isIPv4(rtc?.node_ip) || firstPort(rtc.udp_port) === null)
    return { problem: `в ${file} нет rtc.node_ip (IPv4) или rtc.udp_port` };
  return { rtc };
}

/** Вся проверка на этой машине: сокеты — `ss`, адрес узла и порт — из порождённого `livekit.json`. */
export async function checkSfuSockets(file = CONFIG) {
  const sockets = async (flags) => (await promisify(execFile)('ss', ['-H', flags])).stdout;
  let udp, tcp;
  try {
    // Сначала TCP: SFU открывает его после UDP, и в миг запуска обратный порядок показал бы SFU без сокетов медиа.
    tcp = await sockets('-ltn');
    udp = await sockets('-lun');
  } catch (error) {
    if (error.code === 'ENOENT') return skip('no-ss', 'в системе нет команды ss');
    return skip('no-ss', `команда ss завершилась с ошибкой (${error.code ?? error.signal})`);
  }
  const { rtc, problem } = await readRtc(file);
  // Без конфигурации неработающий SFU всё равно виден — по своему обычному порту, и это важнее пропавшего файла.
  if (problem) return listening(tcp, SFU_TCP_PORT) ? skip('no-config', problem) : noSfu(SFU_TCP_PORT);
  return verdict({
    nodeIp: rtc.node_ip, port: firstPort(rtc.udp_port), tcpPort: firstPort(rtc.tcp_port) ?? SFU_TCP_PORT, udp, tcp,
  });
}

/** То же после перезапуска: пока SFU не работает — спрашивать снова, но не дольше `seconds`. */
export async function waitForSfuSockets(seconds, file = CONFIG) {
  const deadline = Date.now() + seconds * 1000;
  let result = await checkSfuSockets(file);
  while (result.cause === 'no-sfu' && Date.now() < deadline) {
    await delay(250);
    result = await checkSfuSockets(file);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const wait = args.find((arg) => arg.startsWith('--wait='));
  const { status, line } = await waitForSfuSockets(Number(wait?.slice(7) ?? 0), args.find((arg) => arg !== wait));
  console.log(line);
  process.exitCode = { pass: 0, fail: 1, skip: 2 }[status];
}
