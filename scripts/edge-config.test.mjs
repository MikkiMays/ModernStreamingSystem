import { test } from "node:test";
import assert from "node:assert/strict";
import { createEdge } from "./edge-config.mjs";

const hosts = {
  app: "meet.example.test",
  rtc: "rtc.example.test",
  turn: "turn.example.test",
};

test("cohost preserves legacy TLS/auth and leaves HTTP challenge port to existing Caddy", () => {
  const config = createEdge({
    ...hosts,
    "legacy-hosts": "jarvis.example.test,media.example.test",
  });
  const tls = config.apps.tls;
  assert.deepEqual(tls.certificates.automate, Object.values(hosts));
  assert.equal(
    tls.automation.policies[0].issuers[0].challenges.http.disabled,
    true,
  );
  const routes = config.apps.layer4.servers.main.routes;
  assert.equal(routes.length, 4);
  assert.deepEqual(routes.at(-1), {
    match: [{ tls: { sni: ["jarvis.example.test", "media.example.test"] } }],
    handle: [{ handler: "proxy", upstreams: [{ dial: ["127.0.0.1:8443"] }] }],
  });
  assert(routes.every((route) => route.match[0].tls.sni.length));
});

test("cohost rejects ambiguous SNI, unsafe hosts and internal service port collisions", () => {
  for (const options of [
    { "legacy-hosts": hosts.app },
    { "legacy-hosts": "*.example.test" },
    { "legacy-hosts": "a..example.test" },
    { "legacy-hosts": "jarvis.example.test,jarvis.example.test" },
    { "legacy-hosts": "https://jarvis.example.test" },
    { "legacy-hosts": "jarvis.example.test", "legacy-tls-port": "8091" },
    { "legacy-hosts": "jarvis.example.test", "legacy-tls-port": "8443;sh" },
    { "legacy-tls-port": "8443" },
    { "gateway-port": "8080" },
    { "hooks-port": "8091" },
    { "gateway-port": "80" },
    { "hooks-port": "18090;sh" },
    { "legacy-hosts": "jarvis.example.test", "legacy-tls-port": "18091", "gateway-port": "18091" },
  ])
    assert.throws(
      () => createEdge({ ...hosts, ...options }),
      JSON.stringify(options),
    );
  assert.throws(() => createEdge({ ...hosts, app: "-meet.example.test" }));
});

test("вход ведёт и пульт: сертификат клиента требуется и там, без пульта маршрут один", () => {
  const entry = (extra) => {
    const config = createEdge({ ...hosts, "entry-from": "198.51.100.7", ...extra });
    return { main: config.apps.layer4.servers.main.routes, wrapped: config.apps.http.servers.entry.listener_wrappers[1].routes };
  };
  const { main, wrapped } = entry({ admin: "admin.example.test" });
  // Закрыть безымянный вход, имя приложения, проверка Let's Encrypt, пульт — те же маршруты, что на 443.
  assert.equal(wrapped.length, 4);
  assert.deepEqual(wrapped[0].handle, [{ handler: "close" }]);
  assert.deepEqual(wrapped.slice(-2), main.slice(-2));
  const [policy] = wrapped.at(-1).handle[0].connection_policies;
  assert.equal(policy.client_authentication.mode, "require_and_verify");
  assert.deepEqual(policy.alpn, ["h2", "http/1.1"]);
  assert.equal(entry({}).wrapped.length, 2);
});

test("admin console name (R207, R211) gets a certificate, its own gateway port and a client-certificate check, strict mode only", () => {
  const config = createEdge({ ...hosts, admin: "admin.example.test" });
  assert.deepEqual(config.apps.tls.certificates.automate, [...Object.values(hosts), "admin.example.test"]);
  const routes = config.apps.layer4.servers.main.routes;
  assert.equal(routes.length, 5);
  assert.deepEqual(routes.at(-1).match, [{ tls: { sni: ["admin.example.test"] } }]);
  // Проверка Let's Encrypt (TLS-ALPN-01) — раньше пульта: только `acme-tls/1`, без сертификата клиента и без прокси,
  // так что этим рукопожатием до порта пульта не дойти.
  const acme = routes.at(-2);
  assert.deepEqual(acme.match, [{ tls: { sni: ["admin.example.test"], alpn: ["acme-tls/1"] } }]);
  assert.deepEqual(acme.handle, [{ handler: "tls", connection_policies: [{ alpn: ["acme-tls/1"] }] }]);
  // Свой порт шлюза (R211): на порту приложения блока пульта нет, подставленный `Host` до него не дотянется.
  assert.deepEqual(routes.at(-1).handle.at(-1).upstreams, [{ dial: ["127.0.0.1:8092"] }]);
  // TLS к имени пульта — только с клиентским сертификатом нашего центра; у остальных имён проверки нет.
  assert.deepEqual(routes.at(-1).handle[0].connection_policies[0].client_authentication, {
    trusted_ca_certs_pem_files: ["/etc/tls/admin-ca.crt"],
    mode: "require_and_verify",
  });
  for (const other of routes.slice(0, -1))
    assert.equal(other.handle[0].connection_policies?.[0]?.client_authentication, undefined);
  for (const other of routes.slice(0, -2)) assert.equal(other.handle.at(-1).handler, "proxy");
  assert.equal(createEdge(hosts).apps.layer4.servers.main.routes.length, 3);
  for (const options of [
    { admin: hosts.app },
    { admin: "Admin.example.test" },
    { admin: "admin.example.test", "legacy-hosts": "admin.example.test" },
  ])
    assert.throws(() => createEdge({ ...hosts, ...options }), JSON.stringify(options));
  assert.throws(() => createEdge({ domain: "meet.example.test", ip: "192.0.2.1", admin: "admin.example.test" }), /strict/);
});

// Российский вход (docs/architecture/russian-entry-msk.md §5–6, Р3, Р6). Сторона ядра — порт входа: сервер `http` с
// обёртками слушателя `proxy_protocol` и `layer4`, обработчика layer4 `proxy_protocol` нет (дефект caddy-l4 0.1.1, §6.2).
test("вход ядра: PROXY только от адресов входа, без заголовка закрыто и для них, ведёт только имя приложения", () => {
  const config = createEdge({ ...hosts, "entry-from": "198.51.100.7" });
  const entry = config.apps.http.servers.entry;
  assert.deepEqual(entry.listen, [":8444"]);
  assert.deepEqual(entry.listener_wrappers[0], {
    wrapper: "proxy_protocol", timeout: "5s", allow: ["198.51.100.7/32"], fallback_policy: "REJECT",
  });
  const app = config.apps.layer4.servers.main.routes.find((r) => r.match[0].tls.sni[0] === hosts.app);
  // Р3: после обёртки PROXY адрес соединения равен адресу входа, только когда заголовка не было, — такое закрываем первым.
  assert.deepEqual(entry.listener_wrappers[1], { wrapper: "layer4", routes: [
    { match: [{ remote_ip: { ranges: ["198.51.100.7/32"] } }], handle: [{ handler: "close" }] },
    app,
  ] });
  assert.equal(entry.listener_wrappers.length, 2);
  assert.deepEqual(entry.automatic_https, { disable: true });
  assert.deepEqual(entry.routes, [{ handle: [{ handler: "static_response", status_code: 421, close: true }] }]);
  // Обработчика layer4 `proxy_protocol` нет нигде (spec §6.2).
  assert.equal(JSON.stringify(config).includes('"handler":"proxy_protocol"'), false);
  assert.equal(createEdge(hosts).apps.http, undefined);
  const two = createEdge({ ...hosts, "entry-from": "198.51.100.7,198.51.100.8", "entry-port": "9444" }).apps.http.servers.entry;
  assert.deepEqual(two.listen, [":9444"]);
  assert.deepEqual(two.listener_wrappers[0].allow, ["198.51.100.7/32", "198.51.100.8/32"]);
  assert.deepEqual(two.listener_wrappers[1].routes[0].match[0].remote_ip.ranges, ["198.51.100.7/32", "198.51.100.8/32"]);
});

test("вход ядра: негодные адреса и порты — отказ", () => {
  for (const options of [
    { "entry-from": "msk.example.test" }, { "entry-from": "::1" },
    { "entry-from": "198.51.100.7,198.51.100.7" }, { "entry-port": "8444" },
    { "entry-from": "198.51.100.7", "entry-port": "8091" }, { "entry-from": "198.51.100.7", "entry-port": "443" },
    { "entry-from": "198.51.100.7", "entry-port": "8444;sh" },
  ]) assert.throws(() => createEdge({ ...hosts, ...options }), JSON.stringify(options));
  assert.throws(() => createEdge({ mode: "ip", ip: "192.0.2.1", "entry-from": "198.51.100.7" }), /SNI/);
});

test("вход узла: имя продукта уходит на порт входа ядра без вскрытия TLS, с PROXY v2", () => {
  const config = createEdge({ ...hosts, "entry-hosts": "cord.example.test", "entry-upstream": "192.0.2.9:8444",
    "legacy-hosts": "jarvis.example.test" });
  const routes = config.apps.layer4.servers.main.routes;
  assert.deepEqual(routes.at(-2), {
    match: [{ tls: { sni: ["cord.example.test"] } }],
    handle: [{ handler: "proxy", proxy_protocol: "v2", upstreams: [{ dial: ["192.0.2.9:8444"] }] }],
  });
  // Сертификата на имя продукта у входа нет: он остаётся на ядре.
  assert.deepEqual(config.apps.tls.certificates.automate, Object.values(hosts));
  for (const options of [
    { "entry-hosts": "cord.example.test" }, { "entry-upstream": "192.0.2.9:8444" },
    { "entry-hosts": hosts.app, "entry-upstream": "192.0.2.9:8444" },
    { "entry-hosts": "jarvis.example.test", "entry-upstream": "192.0.2.9:8444", "legacy-hosts": "jarvis.example.test" },
    { "entry-hosts": "cord.example.test", "entry-upstream": "core.example.test:8444" },
    { "entry-hosts": "*.example.test", "entry-upstream": "192.0.2.9:8444" },
  ]) assert.throws(() => createEdge({ ...hosts, ...options }), JSON.stringify(options));
});

test("HTTP-01 выключен всегда: сертификат проверяется только по TLS-ALPN на 443 (Р6)", () => {
  for (const args of [hosts, { domain: "meet.example.test", ip: "192.0.2.1" }, { ...hosts, "entry-from": "198.51.100.7" }])
    assert.equal(createEdge(args).apps.tls.automation.policies[0].issuers[0].challenges.http.disabled, true, JSON.stringify(args));
  assert.equal(createEdge({ mode: "ip", ip: "192.0.2.1" }).apps.tls.automation, undefined);
});

// Ревью задачи 2 (Р13): без `--entry-from` порт входа не проверяется на конфликты — установка с 8444 у шлюза, крюков,
// пульта или чужого сайта собирается, как до входа. HTTP/2 — у имени приложения и пульта (22.12.2026).
// Прочее ожидаемое — вывод генератора 5bbbfebe для тех же аргументов (с
// `legacy-hosts` политика выпуска была и там, поэтому совпадает целиком).
test("без входа порт 8444 свободен для служб: вывод — как у генератора до входа", () => {
  const dial = (port) => [{ dial: [`127.0.0.1:${port}`] }];
  const app = (sni, alpn) => ({
    match: [{ tls: { sni: [sni] } }],
    handle: [{ handler: "tls", connection_policies: [{ alpn }] }, { handler: "proxy", proxy_protocol: "v2", upstreams: dial(8444) }],
  });
  assert.deepEqual(createEdge({ ...hosts, "gateway-port": "8444", "legacy-hosts": "jarvis.example.test" }), {
    admin: { disabled: true },
    logging: { logs: { default: { level: "WARN" } } },
    storage: { module: "file_system", root: "/data" },
    apps: {
      tls: {
        certificates: { automate: Object.values(hosts) },
        automation: { policies: [{ subjects: Object.values(hosts), issuers: [{ module: "acme", challenges: { http: { disabled: true } } }] }] },
      },
      layer4: { servers: { main: { listen: [":443"], routes: [
        { match: [{ tls: { sni: [hosts.turn] } }], handle: [{ handler: "tls" }, { handler: "proxy", upstreams: dial(5349) }] },
        app(hosts.app, ["h2", "http/1.1"]),
        app(hosts.rtc, ["http/1.1"]),
        { match: [{ tls: { sni: ["jarvis.example.test"] } }], handle: [{ handler: "proxy", upstreams: dial(8443) }] },
      ] } } },
    },
  });
  for (const options of [{ "gateway-port": "8444" }, { "hooks-port": "8444" }, { "admin-gateway-port": "8444" },
    { "legacy-hosts": "jarvis.example.test", "legacy-tls-port": "8444" }])
    assert.equal(createEdge({ ...hosts, ...options }).apps.http, undefined, JSON.stringify(options));
  // Со входом конфликт — по-прежнему отказ; свой порт входа его снимает.
  assert.throws(() => createEdge({ ...hosts, "gateway-port": "8444", "entry-from": "198.51.100.7" }), /conflicts/);
  assert.deepEqual(createEdge({ ...hosts, "gateway-port": "8444", "entry-from": "198.51.100.7", "entry-port": "9444" })
    .apps.http.servers.entry.listen, [":9444"]);
});
