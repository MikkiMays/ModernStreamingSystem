import { isIPv4 } from "node:net";
import { peerRules } from "./turn-guard.mjs";

/**
 * Конфигурация SFU (LiveKit 1.14.1) — одна функция для стенда (`configure.mjs`) и для медиаузлов
 * (`node-config.mjs`), чтобы узел B не разъезжался со стендом ни одним ключом.
 *
 * Чем узел отличается от стенда — только аргументами: `nodeIp`, тройка имён, куда слать вебхуки,
 * есть ли Redis. С R195 узлы — независимые SFU (`docs/architecture/distributed-media.md`, поправка
 * 08.11.2026): у них Redis нет вовсе (`redis` не передаётся), а узел комнаты знает ядро.
 */
/**
 * Предел памяти контейнера SFU для `.env` узла (05.12.2026): `compose.node.yaml` берёт `mem_limit` из
 * `SFU_MEMORY`, `GOMEMLIMIT` — из `SFU_GOMEMLIMIT`. До этого `--sfu-memory-mb` менял только оценку в реестре,
 * а контейнер оставался с 1 ГБ (OOM 29.10.2026). Сборщику Go — 90 % предела: запас на память вне кучи, чтобы
 * GC начинал работать раньше, чем придёт OOM-killer. Предел не задан — пусто, действуют умолчания compose.
 */
export function sfuMemoryEnv(mb) {
  if (mb === undefined || mb === null) return {};
  return { SFU_MEMORY: `${mb}m`, SFU_GOMEMLIMIT: `${Math.floor((mb * 9) / 10)}MiB` };
}

/**
 * Порты медиа SFU (06.12.2026). LiveKit держит на каждом порту `rtc.udp_port` свой UDP-мультиплексор и раздаёт их
 * соединениям по кругу (`mediatransportutil` `MultiPortsUDPMux`), но не больше, чем ядер у процесса
 * (`runtime.NumCPU()`, `rtcconfig/webrtc_config.go`). На одном порту 7882 весь медиатрафик читал один сокет: замер на
 * машине с 16 потоками — при ~600 пересылках видео (20 комнат по 6 человек) SFU сам терял пакеты («too much ext
 * packets», «could not get packet from bucket»), зрители получали 0,5 Мбит/с вместо 8 и 30 % потерь при свободных ЦП
 * и канале; с диапазоном 7882–7897 тот же прогон — 0 % потерь. LiveKit советует то же: портов не меньше, чем vCPU.
 *
 * Поэтому портов — по ядрам машины, от 1 до 16 (7882–7897: 7881/tcp и TURN 3478 в диапазон не попадают). Одно ядро —
 * прежний `7882` числом, такие установки не меняются. Брандмауэр открывает ровно этот диапазон (`sfuUdpRange`):
 * порт, закрытый снаружи, — это соединения, которые SFU поставил на него и которые не получат UDP.
 */
export const SFU_UDP_PORT = 7882;
export const SFU_UDP_PORTS_MAX = 16;

/** Число портов по числу ядер: целое от 1 до 16; ядра неизвестны — один порт, как раньше. */
export function sfuUdpPorts(cores) {
  const n = Math.floor(Number(cores));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, SFU_UDP_PORTS_MAX);
}

/** Явная настройка (`SFU_UDP_PORTS` в `.env`, `--sfu-udp-ports` узла): целое от 1 до 16, иначе отказ. */
export function parseSfuUdpPorts(value, name) {
  const text = String(value).trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < 1 || n > SFU_UDP_PORTS_MAX)
    throw new Error(`${name} must be an integer from 1 to ${SFU_UDP_PORTS_MAX} (got ${JSON.stringify(value)})`);
  return n;
}

/** Значение `rtc.udp_port`: `7882` числом для одного порта, строка `"7882-<конец>"` — для диапазона. */
export function sfuUdpPort(count) {
  return count > 1 ? sfuUdpRange(count) : SFU_UDP_PORT;
}

/** Диапазон для людей (`7882-7897`) и для `ufw` (`sep = ":"` → `7882:7897`); один порт — `7882`. */
export function sfuUdpRange(count, sep = "-") {
  return count > 1 ? `${SFU_UDP_PORT}${sep}${SFU_UDP_PORT + count - 1}` : String(SFU_UDP_PORT);
}

/**
 * Адрес медиа SFU — один, адрес самой машины (26.12.2026, Р-182).
 *
 * ЗАЧЕМ. LiveKit открывает каждый порт медиа отдельным сокетом на **каждом** адресе машины — на публичном и на всех
 * мостах Docker (`mediatransportutil`, `CreateUDPMuxesFromPorts`), а с заданным `node_ip` объявляет их клиентам одним и
 * тем же `node_ip:порт`. Повторы ICE отбрасывает, и соединение участника держит только первый по порядку сокет; порядок
 * — обход карты Go, один жребий на запуск (`NewMultiPortsUDPMux`). Выпал мост — пакеты браузера приходят на публичный
 * сокет, который этого соединения не знает, и молча пропадают. UDP тогда встаёт, лишь если встречная проверка самого SFU
 * успела первой и оставила след в MASQUERADE Docker; не успела — за обычным домашним роутером его нет вовсе.
 *
 * ЧТО ДЕЛАЕМ. `rtc.ips.includes` — LiveKit открывает сокеты и собирает кандидатов только на адресах из списка. Список
 * разрешающий: с запретом частных сетей (`excludes`) новый мост, VPN или туннель с другим адресом снова вошёл бы в
 * жребий, а имён интерфейсов (`interfaces`) узла здесь не знают. `2000::/3` — глобальный IPv6: такие адреса
 * объявляются сами собой, жребия между ними нет; частные сети IPv6 в него не попадают.
 *
 * ЧЕГО НЕ УМЕЕТ. Машина за NAT «один к одному» — публичного адреса нет ни на одном её интерфейсе: по такому списку SFU
 * не откроет ни одного сокета IPv4. Она не поддерживается; после запуска это видно по `scripts/sfu-sockets.mjs`.
 */
export const SFU_GLOBAL_IPV6 = "2000::/3";

/** Адрес узла для списка выше: IPv4 четырьмя числами, иначе отказ — по другому SFU не нашёл бы ни одного адреса. */
export function parseSfuIp(value, name) {
  if (!isIPv4(value))
    throw new Error(
      `${name} must be an IPv4 address of the machine itself (got ${JSON.stringify(value)}): ` +
        "the SFU listens for media on that single address",
    );
  return value;
}

/**
 * `--ip` настоящей машины (`configure.mjs`, `node-config.mjs`): то же и не петля `127.0.0.0/8` и не `0.0.0.0` — оттуда
 * медиа не дойдёт ни до кого. Частные адреса законны: установка в своей сети. Самому `createLivekit` петля разрешена —
 * на ней поднимает SFU лабораторная проба (`web/scripts/tile-sfu-probe.mjs`).
 */
export function parseNodeIp(value, name) {
  const ip = parseSfuIp(value, name);
  if (ip.startsWith("127.") || ip === "0.0.0.0")
    throw new Error(
      `${name} must not be ${ip}: the SFU would listen for media only on that address, and no participant could reach it`,
    );
  return ip;
}

export function createLivekit({
  ip,
  udpPorts = 1,
  turn,
  turnTlsPort,
  externalTls,
  key,
  secret,
  redis,
  metricsPassword,
  maxParticipants,
  webhookUrl,
}) {
  return {
    port: 7880,
    bind_addresses: ["0.0.0.0"],
    rtc: {
      tcp_port: 7881,
      // Число или строка-диапазон: LiveKit разбирает оба (`rtcconfig.PortRange`). См. `sfuUdpPorts` выше.
      udp_port: sfuUdpPort(udpPorts),
      use_external_ip: false,
      node_ip: ip,
      // Сокеты медиа — только на `node_ip`, а не на каждом адресе машины. См. `SFU_GLOBAL_IPV6` выше.
      ips: { includes: [`${parseSfuIp(ip, "ip")}/32`, SFU_GLOBAL_IPV6] },
      // Буфер пакетов звука на SFU — 400 вместо 200 (docs/research §2.8): при RTT 60–120 мс и NACK
      // прежнего не хватало с запасом; видео — 500 по умолчанию.
      packet_buffer_size_audio: 400,
      // Явно, а не по умолчанию: в 1.13.6–1.14.1 `allow_pause` по умолчанию выключен, а решение владельца —
      // пауза видео только у того зрителя, чей канал не тянет, защищает его речь и музыку; отправка у
      // стримящего при этом не деградирует (X10) — DECISIONS.md. До 1.13.11 видео после паузы могло не
      // вернуться вовсе (livekit/livekit#5009: проба копировала пакеты, уже перезаписанные в буфере, и слала
      // 0 байт) — исправлено в 1.13.11 (#5013, проба паддингом).
      //
      // ВОЗВРАТ КАЧЕСТВА ПОСЛЕ ПРОСАДКИ (22.12.2026, docs/codecs.md → «Слои»). С умолчаниями LiveKit зритель, чей канал
      // просел на 12–15 с, за 25 с после возврата канала не получал полного качества ни в одном прогоне. Три причины:
      // 1. оценка по REMB зрителя растёт только вместе с тем, что ему шлют, а на паузе ему не шлют почти ничего —
      //    поэтому считает сам SFU (`use_send_side_bwe`, по отчётам transport-cc);
      // 2. после неудачной пробы следующая откладывалась до двух минут — теперь не дольше 5 с;
      // 3. из перегрузки SFU выходит, когда накопленная задержка меньше `dqr_max_delay`. Она наследуется от группы
      //    пакетов к группе, и остаток в 25 мс при пороге 20 держал зрителя в нижнем слое навсегда, при свободном
      //    канале. Порог — выше обычного дрожания сети, `jqr_min_delay` (признак очереди) поднят следом.
      congestion_control: {
        enabled: true,
        allow_pause: true,
        use_send_side_bwe: true,
        send_side_bwe: {
          congestion_detector: {
            probe_regulator: { base_interval: "1s", backoff_factor: 1.5, max_interval: "5s" },
            dqr_max_delay: "60ms",
            jqr_min_delay: "100ms",
          },
        },
      },
      // ICE/TCP пробуется только при обороте до 150 мс, дальше — сразу TURN/TLS (§2.8).
      tcp_fallback_rtt_threshold: 150,
      // Без «принудительного TCP» (27.10.2026). Включённый по умолчанию, он после одного обрыва ICE
      // ставит участнику «только TCP» до конца сессии: UDP вернулся, Wi-Fi подключили — а медиа так и
      // идёт по TCP (на телефоне — 8–10 кадров), и ни ICE restart, ни resume его не возвращают; помогал
      // только перезаход. Опыт A/B на отдельном LiveKit (журнал 2026-10-27): без метки на время потери
      // UDP браузер сам находит TCP, а после возврата UDP новый раунд ICE (`web/src/media/path-retry.ts`)
      // пересаживает медиа обратно. Порог выше действует только вместе с этой меткой; оставлен, чтобы
      // её можно было вернуть одной строкой.
      allow_tcp_fallback: false,
    },
    // RED (RFC 2198) для Opus на отрезке SFU → слушатель. ВНИМАНИЕ: в LiveKit 1.13.6–1.14.1 к дорожке на
    // чистом Opus этот ключ не применяется — SFU записывает кодек дорожки по первому пакету и дальше
    // считает «RED у издателя выключен» (`IsRedEnabled`, `WrappedReceiver.DisableRed`; разбор —
    // services/publisher/red.go). Поэтому избыточность делают сами издатели: браузеры — своим RED
    // (`red: true`, Windows — две копии), издатель музыки — дорожкой `audio/red` с двумя повторами.
    // Ключ оставлен: он безвреден, а в версии, где его починят, включит RED и для чужих издателей.
    // `update_interval`/`smooth_intervals` — 200 мс / 2 вместо 500 / 4: кольцо говорящего в оверлее
    // (§2.5) должно загораться за ≤ 150 мс после голоса, а не через полсекунды.
    audio: { active_red_encoding: true, update_interval: 200, smooth_intervals: 2 },
    ...(redis ? { redis } : {}),
    keys: { [key]: secret },
    // Камера и микрофон человека — один поток (`<участник>|camera`), показ и его звук — другой (24.12.2026, Р-170). Без
    // этого SFU шлёт каждую дорожку отдельным потоком, а браузер сводит губы с голосом только внутри одного потока: после
    // просадки канала картинка и голос расходились на треть секунды и не сходились. Цена — SFU не переиспользует
    // transceiver, и описание сессии растёт, когда люди часто входят и выходят. В Firefox не действует (SFU выключает сам).
    room: {
      empty_timeout: 300,
      departure_timeout: 60,
      max_participants: maxParticipants + 4,
      sync_streams: true,
    },
    turn: {
      enabled: true,
      domain: turn,
      udp_port: 3478,
      // TURN/TLS — только в strict: edge снимает TLS с `turn.*` на 443 и отдаёт его сюда, на 5349.
      // LiveKit 1.13–1.14 объявляет `turns:<domain>:443` при любом включённом TLS — в simple/ip это был бы
      // мёртвый кандидат на HTTPS-edge (живой `join` стенда, 01.11.2026), поэтому там TLS нет вовсе.
      ...(turnTlsPort ? { tls_port: turnTlsPort, external_tls: externalTls } : {}),
      // Квота relay на человека. С LiveKit 1.14 (#5335) её ключ — ключ API + комната + identity, а не SID: перезаход
      // квоту не обнуляет, а выделения оборванной сессии живут до истечения (до 10 минут). Браузер с двумя PC, двумя
      // адресами TURN и двумя сетями (VPN) держит 8 выделений; прежние 12 (умолчание 1.13) оставляли второй вход за
      // 10 минут с половиной relay, третий — без relay вовсе (`turn-relay-check.mjs --quota`, журнал 21.12.2026).
      // 24 — новое умолчание LiveKit, «около трёх сессий». Число разных адресов на выделение
      // (`per_allocation_permission_limit`, 32) не задаём: relay и так ведёт только к SFU этой машины.
      per_user_relay_allocation_limit: 24,
      // Relay — только к SFU этой машины, не в интернет (A12, `turn-guard.mjs`): иначе учётка TURN любого
      // вошедшего пересылала бы UDP куда угодно с адреса сервера. Проверка живым LiveKit —
      // `scripts/turn-relay-check.sh`.
      ...peerRules(ip),
    },
    webhook: { api_key: key, urls: [webhookUrl] },
    logging: { level: "warn" },
    // Метрики SFU для профиля `monitoring` — только с паролем: LiveKit 1.13–1.14 слушает этот порт на тех же
    // `bind_addresses`, что и сигналинг (0.0.0.0), отдельной привязки к 127.0.0.1 у него нет. Без пароля
    // блока нет вовсе, и порт не открывается (docs/observability.md §3).
    ...(metricsPassword ? { prometheus: { port: 6789, username: "metrics", password: metricsPassword } } : {}),
  };
}
