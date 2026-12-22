import { isIP } from "node:net";
import { BACKBONE_PORT } from "./backbone-config.mjs";

// Ports owned by the stack itself. Nothing configurable may collide with them.
const RESERVED = [1080, 5432, 6379, 7880, 7881, 8080, 5349];

/**
 * Порт входа ядра (`docs/architecture/russian-entry-msk.md` §6, 12.12.2026): сюда edge входа (`msk`) отдаёт TLS имени
 * приложения, не вскрывая, с заголовком PROXY v2. Отдельный от 443: на 443 приходят люди напрямую, и заголовку PROXY
 * там верить нельзя никому. Брандмауэр пускает на этот порт только адреса входов.
 */
export const ENTRY_PORT = 8444;

// Where LiveKit reads the certificate it presents for TURN/TLS. scripts/turn-cert.mjs
// keeps these files in sync with the certificate Caddy issued for the same name.
export const TURN_CERT = "/etc/tls/turn.crt";
export const TURN_KEY = "/etc/tls/turn.key";
// Удостоверяющий центр клиентских сертификатов пульта (R211): без сертификата от него TLS к имени пульта не
// устанавливается вовсе. Файл кладёт `infra/fleet/admin-cert.sh`.
export const ADMIN_CA = "/etc/tls/admin-ca.crt";
export const TURN_TLS_PORT = 5349;

const validHost = (value) =>
  typeof value === "string" &&
  value.length <= 253 &&
  value.includes(".") &&
  value
    .split(".")
    .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));

export function servicePorts(args) {
  const ports = {};
  for (const [name, fallback] of [["gateway-port", 8091], ["hooks-port", 8090], ["admin-gateway-port", 8092]]) {
    const value = String(args[name] ?? fallback);
    if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535)
      throw new Error(`--${name} must be an unprivileged TCP port`);
    ports[name] = Number(value);
  }
  const used = [...RESERVED, ...Object.values(ports)];
  if (new Set(used).size !== used.length)
    throw new Error("Gateway/hooks ports conflict with a streaming service");
  return ports;
}

function legacyHosts(args, ports, taken) {
  const legacy = args["legacy-hosts"]?.split(",") ?? [];
  if (legacy.length > 20 || legacy.some((host) => !validHost(host)))
    throw new Error(
      "--legacy-hosts must contain at most 20 explicit, lowercase DNS names",
    );
  if (new Set([...taken, ...legacy]).size !== taken.length + legacy.length)
    throw new Error("App, RTC, TURN and legacy DNS names must all be distinct");
  const port = args["legacy-tls-port"] ?? "8443";
  if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535)
    throw new Error("--legacy-tls-port must be an unprivileged TCP port");
  if ([...RESERVED, ...Object.values(ports)].includes(Number(port)))
    throw new Error("--legacy-tls-port conflicts with a streaming service");
  if (args["legacy-tls-port"] && !legacy.length)
    throw new Error("--legacy-tls-port requires --legacy-hosts");
  return { legacy, port: Number(port) };
}

const unprivilegedPort = (value) => /^\d+$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535;
const commaList = (value) => (value ? String(value).split(",") : []);

/**
 * Российский вход (`docs/architecture/russian-entry-msk.md` §5–6). Пустая строка в любом аргументе значит «нет».
 *
 * Сторона ядра: `entry-from` — IPv4-адреса входов, `entry-port` — порт входа (по умолчанию `ENTRY_PORT`).
 * Сторона узла: `entry-hosts` — имена, которые edge узла пропускает сквозным проходом, `entry-upstream` — `IPv4:порт`
 * входа ядра. Проход и проверка заголовка PROXY держатся на SNI: в режиме `ip` имени нет — отказ.
 */
function entryArgs(args, { mode, ports, taken, legacy, legacyPort }) {
  const from = commaList(args["entry-from"]);
  const hosts = commaList(args["entry-hosts"]);
  const upstream = args["entry-upstream"] ? String(args["entry-upstream"]) : "";
  const portText = args["entry-port"] ? String(args["entry-port"]) : String(ENTRY_PORT);
  if (mode === "ip" && (from.length || hosts.length || upstream))
    throw new Error("The entry needs DNS names: the core and the entry node route it by TLS SNI, and --mode=ip has none");
  if (from.length > 20 || from.some((address) => isIP(address) !== 4))
    throw new Error("--entry-from must list at most 20 IPv4 addresses of entry nodes, comma-separated");
  if (new Set(from).size !== from.length) throw new Error("--entry-from lists an address twice");
  if (args["entry-port"] && !from.length) throw new Error("--entry-port requires --entry-from");
  if (!unprivilegedPort(portText)) throw new Error("--entry-port must be an unprivileged TCP port");
  const port = Number(portText);
  // Конфликты — только у включённого входа: без `--entry-from` порт входа никто не слушает, и установке с 8444 у
  // шлюза, крюков, пульта или чужого сайта отказывать не за что (ревью задачи 2, Р13).
  if (from.length && ([...RESERVED, ...Object.values(ports), BACKBONE_PORT].includes(port) || (legacy.length && port === legacyPort)))
    throw new Error("--entry-port conflicts with a streaming service");

  if (hosts.length > 20 || hosts.some((host) => !validHost(host)))
    throw new Error("--entry-hosts must contain at most 20 explicit, lowercase DNS names");
  const names = [...taken, ...legacy, ...hosts];
  if (new Set(names).size !== names.length)
    throw new Error("App, RTC, TURN, legacy and entry DNS names must all be distinct");
  const target = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/.exec(upstream);
  if (upstream && !(target && isIP(target[1]) === 4 && unprivilegedPort(target[2])))
    throw new Error("--entry-upstream must be IPv4:port of the core entry, for example 192.0.2.9:8444");
  if (Boolean(hosts.length) !== Boolean(upstream))
    throw new Error("--entry-hosts and --entry-upstream go together; an empty value removes both");
  return { from, port, hosts, upstream };
}

/**
 * Three deployment shapes, all driven by the same generated files.
 *
 * simple — one DNS name. The gateway already separates the app and `/rtc` by path,
 *   so signaling does not need a name of its own. TURN/TLS cannot share 443 with
 *   HTTPS under a single name (the edge routes by SNI and both would match), and
 *   LiveKit 1.13 advertises `turns:<domain>:443` whenever TURN/TLS is on at all —
 *   whatever `tls_port` and `external_tls` say (seen live on the stand, 01.11.2026).
 *   A TURN/TLS listener on 5349 would therefore only hand browsers a dead candidate,
 *   so this mode has none: TURN over UDP 3478 and ICE/TCP 7881 only.
 *   Networks that allow nothing but 443 need strict.
 * strict — three DNS names. Distinct SNI lets TURN/TLS share the external 443,
 *   which is the only thing that traverses firewalls allowing nothing but 443.
 * ip — no DNS at all. A self-signed certificate carrying the IP in a SAN. Browsers
 *   warn once; camera, microphone and screen capture need a secure context and do
 *   not work over plain HTTP, so this is the only workable no-domain shape.
 */
export function resolveTopology(args) {
  const ports = servicePorts(args);
  const named = ["app", "rtc", "turn"].filter((field) => args[field]);
  let mode = args.mode;
  if (mode && !["simple", "strict", "ip"].includes(mode))
    throw new Error("--mode must be simple, strict or ip");
  if (!mode) mode = named.length ? "strict" : args.domain ? "simple" : "ip";
  if (!isIP(args.ip ?? ""))
    throw new Error("Specify --ip=PUBLIC_IP of this machine");

  if (mode === "strict") {
    const hosts = ["app", "rtc", "turn"].map((field) => {
      if (!validHost(args[field]))
        throw new Error(`Specify --${field}=host.example.com`);
      return args[field];
    });
    // Пульт флота (R207, Р-119): четвёртое имя только у машины пульта — `admin.callcord.ru`. Edge берёт ему
    // сертификат и ведёт на шлюз, где блок `@admin` отдаёт `admin.html` и API службы `fleet`.
    const admin = args.admin || null;
    if (admin !== null && !validHost(admin))
      throw new Error("--admin must be a lowercase DNS name, for example admin.example.com");
    if (admin) hosts.push(admin);
    if (new Set(hosts).size !== hosts.length)
      throw new Error("App, RTC, TURN and legacy DNS names must all be distinct");
    const { legacy, port } = legacyHosts(args, ports, hosts);
    const entry = entryArgs(args, { mode, ports, taken: hosts, legacy, legacyPort: port });
    const [app, rtc, turn] = hosts;
    return {
      mode,
      app,
      rtc,
      turn,
      admin,
      ip: args.ip,
      hosts,
      legacy,
      legacyPort: port,
      entry,
      ports,
      // The edge terminates TLS for turn.* on 443 and forwards plaintext to LiveKit.
      // LiveKit then advertises turns:<domain>:443, which is what the SNI route serves.
      externalTls: true,
      turnTlsPort: TURN_TLS_PORT,
      scheme: "https",
      origin: `https://${app}`,
    };
  }

  if (args.admin && mode !== "strict")
    throw new Error("--admin needs strict mode (three DNS names): the console is a fourth name on the same edge");

  if (mode === "simple") {
    const domain = args.domain ?? args.app;
    if (!validHost(domain))
      throw new Error("Specify --domain=meet.example.com");
    const { legacy, port } = legacyHosts(args, ports, [domain]);
    const entry = entryArgs(args, { mode, ports, taken: [domain], legacy, legacyPort: port });
    return {
      mode,
      app: domain,
      rtc: domain,
      turn: domain,
      ip: args.ip,
      hosts: [domain],
      legacy,
      legacyPort: port,
      entry,
      ports,
      // No TURN/TLS here: LiveKit would advertise it on 443, which is the HTTPS edge
      // under this one name (see above).
      externalTls: false,
      turnTlsPort: 0,
      scheme: "https",
      origin: `https://${domain}`,
    };
  }

  if (args.domain || named.length)
    throw new Error("--mode=ip takes no DNS names; drop --domain/--app/--rtc/--turn");
  const { legacy, port } = legacyHosts(args, ports, []);
  const entry = entryArgs(args, { mode, ports, taken: [], legacy, legacyPort: port });
  const host = isIP(args.ip) === 6 ? `[${args.ip}]` : args.ip;
  return {
    mode,
    app: host,
    rtc: host,
    turn: args.ip,
    ip: args.ip,
    hosts: [],
    legacy,
    legacyPort: port,
    entry,
    ports,
    // No TURN/TLS: LiveKit would advertise turns:<ip>:443, and 443 is the HTTPS edge.
    externalTls: false,
    turnTlsPort: 0,
    scheme: "https",
    origin: `https://${host}`,
  };
}

/** Kept for callers that only need the strict-mode host triple. */
export function validateEdgeHosts(args) {
  const { hosts, legacy, legacyPort } = resolveTopology({
    ...args,
    ip: args.ip ?? "192.0.2.1",
  });
  return { hosts, legacy, port: legacyPort };
}

export function createEdge(args) {
  const topology = args.mode || args.domain || args.ip ? args : { ...args, ip: "192.0.2.1" };
  const { mode, app, rtc, turn, admin, hosts, legacy, legacyPort, entry, ports } =
    resolveTopology(topology);
  const gateway = ports["gateway-port"];
  // HTTP/2 — у имени приложения и пульта (22.12.2026): страница идёт одним TLS-соединением вместо шести. Фильтры у
  // российских операторов замораживают залп рукопожатий к одному имени. WebSocket браузер открывает отдельным
  // соединением HTTP/1.1, поэтому имени RTC второй протокол не нужен. Шлюз понимает h2 без TLS — `protocols
  // h1 h2c` в `infra/Caddyfile`: выкатывать его раньше этой конфигурации.
  const route = (sni, target, http = false, clientCa = null, alpn = ["http/1.1"]) => ({
    match: [sni.length ? { tls: { sni } } : { tls: {} }],
    handle: [
      {
        handler: "tls",
        ...(http
          ? {
              connection_policies: [
                {
                  alpn,
                  ...(clientCa
                    ? { client_authentication: { trusted_ca_certs_pem_files: [clientCa], mode: "require_and_verify" } }
                    : {}),
                },
              ],
            }
          : {}),
      },
      {
        handler: "proxy",
        ...(http ? { proxy_protocol: "v2" } : {}),
        upstreams: [{ dial: [`127.0.0.1:${target}`] }],
      },
    ],
  });
  // Preserve the existing server's TLS, authentication and HTTP routing end to end.
  // No TLS termination or PROXY header is inserted into this byte stream.
  const passthrough = {
    match: [{ tls: { sni: legacy } }],
    handle: [
      { handler: "proxy", upstreams: [{ dial: [`127.0.0.1:${legacyPort}`] }] },
    ],
  };

  const h2 = ["h2", "http/1.1"];
  const appRoute = route([app], gateway, true, null, h2);
  let routes;
  // Что ведёт порт входа: имя приложения и пульт (22.12.2026: прямой путь к пульту из России режут фильтры).
  const entryRoutes = [appRoute];
  if (mode === "strict") {
    routes = [route([turn], 5349), appRoute, route([rtc], gateway, true)];
    // Пульт (R207, R211) — на своём порту шлюза: блок пульта живёт только там, и подставленный `Host` на имени
    // приложения до него не дотянется. TLS к имени пульта — только с клиентским сертификатом нашего центра.
    // Проверка Let's Encrypt (TLS-ALPN-01, HTTP-01 выключен) — рукопожатие без клиентского сертификата, и требование
    // сертификата на имени пульта её роняет. Её рукопожатие пускаем отдельным маршрутом раньше пульта: только `acme-tls/1`,
    // без сертификата клиента и без прокси — после рукопожатия соединение закрывается, до порта пульта не доходит ничего.
    if (admin) {
      const adminRoutes = [
        {
          match: [{ tls: { sni: [admin], alpn: ["acme-tls/1"] } }],
          handle: [{ handler: "tls", connection_policies: [{ alpn: ["acme-tls/1"] }] }],
        },
        route([admin], ports["admin-gateway-port"], true, ADMIN_CA, h2),
      ];
      routes.push(...adminRoutes);
      entryRoutes.push(...adminRoutes);
    }
  }
  else if (mode === "simple") routes = [appRoute];
  else routes = [];
  // Вход (сторона узла, spec §5): имя продукта — сквозным проходом TLS на порт входа ядра, с заголовком PROXY v2 —
  // так ядро видит адрес человека, а не узла. Сертификат и ключ имени остаются на ядре: узел TLS не вскрывает.
  // После своих имён и перед чужим сайтом: имена не пересекаются (`entryArgs`), порядок — для читающего.
  if (entry.hosts.length)
    routes.push({
      match: [{ tls: { sni: entry.hosts } }],
      handle: [{ handler: "proxy", proxy_protocol: "v2", upstreams: [{ dial: [entry.upstream] }] }],
    });
  if (legacy.length) routes.push(passthrough);
  // Without a DNS name there is no SNI to match on, so the catch-all must come last.
  if (mode === "ip") routes.push(route([], gateway, true, null, h2));

  return {
    admin: { disabled: true },
    logging: { logs: { default: { level: "WARN" } } },
    storage: { module: "file_system", root: "/data" },
    apps: {
      tls: {
        certificates:
          mode === "ip"
            ? { load_files: [{ certificate: TURN_CERT, key: TURN_KEY }] }
            : { automate: hosts },
        // HTTP-01 выключен всегда (Р6, spec §4.4): порт 80 edge не слушает, а на машине узла он у чужого сайта; при
        // маршрутизации имени через вход запрос HTTP-01 ушёл бы туда же. Проверка — только TLS-ALPN-01 на 443.
        // Издатель в политике один — ACME Let's Encrypt, как на узлах с чужим сайтом с ноября.
        ...(mode !== "ip"
          ? {
              automation: {
                policies: [
                  {
                    subjects: hosts,
                    issuers: [
                      {
                        module: "acme",
                        challenges: { http: { disabled: true } },
                      },
                    ],
                  },
                ],
              },
            }
          : {}),
      },
      layer4: { servers: { main: { listen: [":443"], routes } } },
      ...(entry.from.length ? { http: { servers: { entry: entryServer(entry, entryRoutes) } } } : {}),
    },
  };
}

/**
 * Порт входа ядра (spec §6.1–6.2, Р3). Не сервер layer4, а сервер `http` с двумя обёртками слушателя: обработчик layer4
 * `proxy_protocol` в caddy-l4 0.1.1 рвёт TLS, когда заголовок PROXY и `ClientHello` пришли одним сегментом (§6.2), а
 * обёртка слушателя снимает заголовок до всякого чтения.
 *
 * 1. `proxy_protocol`: заголовок принимается только от адресов входов; от любого другого адреса — соединение рвётся
 *    (`REJECT`). Адресу входа заголовок необязателен — это поведение go-proxyproto, его закрывает пункт 2.
 * 2. `layer4`, первым маршрутом (Р3): адрес соединения после обёртки равен адресу входа, только когда заголовка не было
 *    (или он назвал адрес самого входа), — закрыть. Иначе все россияне были бы «одним человеком с адресом входа».
 * 3. Тот же маршрут имени приложения, что на 443: TLS снимается здесь, шлюз получает PROXY v2 с адресом человека.
 *    Так же — пульт: клиентский сертификат проверяется здесь, вход его не видит и не вскрывает. `rtc` и `turn` через
 *    вход не ведут.
 * 4. Всё, что не TLS этих имён, достаётся серверу `http`: 421 и закрыть.
 */
function entryServer(entry, entryRoutes) {
  const ranges = () => entry.from.map((address) => `${address}/32`);
  return {
    listen: [`:${entry.port}`],
    listener_wrappers: [
      { wrapper: "proxy_protocol", timeout: "5s", allow: ranges(), fallback_policy: "REJECT" },
      {
        wrapper: "layer4",
        routes: [{ match: [{ remote_ip: { ranges: ranges() } }], handle: [{ handler: "close" }] }, ...entryRoutes],
      },
    ],
    automatic_https: { disable: true },
    routes: [{ handle: [{ handler: "static_response", status_code: 421, close: true }] }],
  };
}
