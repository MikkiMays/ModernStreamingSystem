#!/usr/bin/env bash
# Стенд российского входа (12.12.2026, `docs/architecture/russian-entry-msk.md` §6, решения Р3 и Р6): edge узла
# (`msk`) пропускает TLS имени продукта по SNI, не вскрывая, с заголовком PROXY v2 на порт входа ядра (8444); ядро
# снимает TLS и отдаёт шлюзу адрес человека, а не входа. Порт входа закрыт для всего, что пришло без заголовка PROXY,
# в том числе с адреса самого входа (Р3).
#
# Обе конфигурации edge порождает `scripts/edge-config.mjs` (`createEdge`) — та же функция, что пишет
# `infra/generated/edge.json` ядра и `edge.json` узла. Стенд подставляет в порождённое только то, без чего не
# обойтись без сети: издатель сертификатов — внутренний (`issuers: [{module: "internal"}]`) вместо ACME; свои
# каталоги хранилища; адрес 443 — `127.0.0.1` у «ядра» и `127.0.0.2` у «узла» (оба живут в одном сетевом
# пространстве); исходящий адрес входа `127.0.0.3` (`local_address` маршрута входа узла). Сервер порта входа ядра —
# ровно порождённый, без правок. Для случая E12 у «узла» есть ещё один слушатель, `127.0.0.2:9443`, — тот же маршрут
# входа, но без `proxy_protocol` (вход, настроенный без PROXY).
#
# Контейнеры: «ядро» и «узел» — образ edge из `compose.yaml` и `compose.node.yaml`; шлюз — заглушка на образе Caddy
# шлюза ядра (строка `FROM caddy:…` в `infra/Dockerfile.web`) на `127.0.0.1:8091` с той же обёрткой PROXY, что в `infra/Caddyfile` (блок вырезается из файла), отвечает
# `remote=<адрес>`, `/ws` отдаёт эху WebSocket и пишет журнал запросов; конфигурация находки §6.2 (обработчик layer4
# `proxy_protocol`) — для E11; клиент и эхо WebSocket — программа на Python. Первый контейнер — `--network none`,
# остальные делят его сетевое пространство (`--network container:…`): все адреса — 127.0.0.x внутри него, наружу
# ничего не открыто, на портах этой машины ничего не слушает. Настоящий `.env` не читается.
#
# Адреса: человек — 127.0.0.2 (и 127.0.0.6), вход — 127.0.0.3, чужой — 127.0.0.4.
#   E1  20 запросов TLS подряд через вход — все 200, `remote=127.0.0.2`, сертификат — от ЦС ядра;
#   E2  адрес в ответе не равен адресу входа; второй человек виден своим адресом; шлюз ни разу не видел адрес входа;
#   E3  чужой адрес с поддельным PROXY v1 и v2 (и с TLS) на порт входа — закрыто, ответа нет, шлюз не видел;
#   E4  чужой адрес без PROXY, не TLS — 421;
#   E5  чужой адрес без PROXY, TLS — обслужен под своим адресом (не подменённым);
#   E6  процесс «ядра» слушает только 443 и 8444, «узла» — только свои; 80 в пространстве не слушает никто;
#   E7  SNI чужого имени (и имени RTC ядра, и без SNI) на 443 «узла» — рукопожатие рвётся;
#   E8  WebSocket через вход — 101, эхо кадра, после 90 с простоя кадр проходит; эха видит адрес человека;
#   E9  рукопожатие с ALPN `acme-tls/1` через вход кончается так же, как напрямую на 443 «ядра»;
#   E10 заголовок PROXY отдельно и `ClientHello` через 1 с — 200; заголовок и `ClientHello` одним сегментом — 200;
#   E11 регрессия находки §6.2 на том же образе: запрос TLS через обработчик layer4 `proxy_protocol` падает — «дефект
#       caddy-l4 на месте»; начнёт проходить — «дефект исправлен в образе, схему можно упростить» (стенд не валит);
#   E12 (Р3) адрес входа без PROXY — не TLS, настоящий TLS напрямую и через вход без `proxy_protocol` — закрыто,
#       шлюз запроса не видел;
#   E13 PROXY от входа называет адресом человека адрес самого входа (v2, v1, LOCAL, человек на самом входе) — закрыто.
#
#   bash infra/entry-test.sh
#   EDGE_IMAGE=livekit/caddyl4:… bash infra/entry-test.sh     # другой образ edge (обязательно при его обновлении)
#   ENTRY_TEST_IDLE=5 bash infra/entry-test.sh                 # короче простой E8 — только для отладки стенда
#
# Выход 0 — все случаи сошлись.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
image_of() { # файл compose, служба → образ
  awk -v svc="  $2:" '$0 == svc {f=1; next} f && /^  [a-z]/ {exit} f && $1 == "image:" {print $2; exit}' "$root/$1"
}
core_image="${EDGE_IMAGE:-$(image_of compose.yaml edge)}"
node_image="${EDGE_IMAGE:-$(image_of compose.node.yaml edge)}"
# Шлюз — тот же Caddy, что у шлюза ядра на продукте (Р13): образ из `FROM caddy:…` сборки шлюза, по digest.
gateway_image="${GATEWAY_IMAGE:-$(awk '$1 == "FROM" && $2 ~ /^caddy:/ {print $2; exit}' "$root/infra/Dockerfile.web")}"
stub_image="${STUB_IMAGE:-python:3.12-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89}"
idle="${ENTRY_TEST_IDLE:-90}"
if [ -z "$core_image" ] || [ -z "$node_image" ]; then
  echo "не нашёл образ edge в compose.yaml / compose.node.yaml" >&2
  exit 2
fi
if [ -z "$gateway_image" ]; then
  echo "не нашёл образ Caddy в infra/Dockerfile.web (строка FROM caddy:…)" >&2
  exit 2
fi
work="$(mktemp -d)"
tag="entry-test-$$-$RANDOM"
containers=()
cleanup() {
  for c in "${containers[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$work/data/core" "$work/data/node" "$work/logs"

# ── Конфигурации edge — из генератора ──────────────────────────────────────────────────────────────────────────
cat >"$work/generate.mjs" <<'JS'
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [root, work] = process.argv.slice(2);
const { createEdge, ENTRY_PORT } = await import(pathToFileURL(`${root}/scripts/edge-config.mjs`).href);
const fail = (message) => { throw new Error(`генератор дал не то, что ждёт стенд: ${message}`); };
const offline = (config, storage) => {
  const policies = config.apps.tls.automation?.policies ?? [];
  // Р6: проверка Let's Encrypt — только TLS-ALPN на 443; без сети издатель заменяется внутренним.
  if (!policies.length || policies.some((p) => p.issuers.some((i) => i.challenges?.http?.disabled !== true)))
    fail("HTTP-01 не выключен в политике выпуска (Р6)");
  config.storage.root = storage;
  for (const policy of policies) policy.issuers = [{ module: "internal" }];
  config.apps.pki = { certificate_authorities: { local: { install_trust: false } } };
  return config;
};

const core = offline(createEdge({
  app: "cord.test", rtc: "rtc.cord.test", turn: "turn.cord.test", ip: "192.0.2.1", "entry-from": "127.0.0.3",
}), "/data/core");
if (!core.apps.http?.servers?.entry) fail("у ядра нет сервера входа");
if (String(core.apps.http.servers.entry.listen) !== `:${ENTRY_PORT}`) fail("порт входа ядра не 8444");
if (JSON.stringify(core).includes('"handler":"proxy_protocol"')) fail("обработчик layer4 proxy_protocol (spec §6.2)");
core.apps.layer4.servers.main.listen = ["127.0.0.1:443"];

const node = offline(createEdge({
  app: "msk.cord.test", rtc: "rtc-msk.cord.test", turn: "turn-msk.cord.test", ip: "192.0.2.2",
  "legacy-hosts": "site.test", "entry-hosts": "cord.test", "entry-upstream": `127.0.0.1:${ENTRY_PORT}`,
}), "/data/node");
if (node.apps.http) fail("у узла сервер входа ядра");
const entry = node.apps.layer4.servers.main.routes.find((r) => r.match[0].tls.sni.includes("cord.test"));
if (entry?.handle?.[0]?.proxy_protocol !== "v2") fail("у узла нет прохода имени продукта с PROXY v2");
if (node.apps.tls.certificates.automate.includes("cord.test")) fail("у узла сертификат имени продукта");
node.apps.layer4.servers.main.listen = ["127.0.0.2:443"];
entry.handle[0].upstreams[0].local_address = ["127.0.0.3"];
// E12: вход, настроенный без PROXY, — тот же проход по SNI на тот же порт ядра с того же адреса, но без заголовка.
const bare = structuredClone(entry);
delete bare.handle[0].proxy_protocol;
node.apps.layer4.servers.noproxy = { listen: ["127.0.0.2:9443"], routes: [bare] };

writeFileSync(`${work}/core.json`, JSON.stringify(core, null, 1));
writeFileSync(`${work}/node.json`, JSON.stringify(node, null, 1));
JS
node "$work/generate.mjs" "$root" "$work"

# ── Шлюз-заглушка: обёртка PROXY — та же, что в infra/Caddyfile ────────────────────────────────────────────────
wrapper="$(awk '/^\tservers 127\.0\.0\.1:\{\$GATEWAY_PORT:8091\} \{$/{f=1} f{print} f&&/^\t\}$/{exit}' "$root/infra/Caddyfile")"
if ! grep -q 'proxy_protocol' <<<"$wrapper"; then
  echo "infra/Caddyfile: не нашёл блок servers 127.0.0.1:{\$GATEWAY_PORT:8091} с proxy_protocol" >&2
  exit 2
fi
{
  printf '{\n\tadmin off\n\tauto_https off\n\tpersist_config off\n%s\n}\n' "$wrapper"
  cat <<'CADDY'
http://:8091 {
	bind 127.0.0.1
	log {
		output file /logs/gw-access.log
		format json
	}
	handle /ws {
		reverse_proxy 127.0.0.1:18080
	}
	handle {
		respond "remote={remote_host}" 200
	}
}
CADDY
} >"$work/Caddyfile"

# ── E11: конфигурация находки §6.2 (sandbox/broken-l4-handler.json, 12.12.2026) ────────────────────────────────
# Порт входа — сервер layer4 с обработчиком `proxy_protocol` перед `tls`: V1 — подряд, V2 — через subroute; control —
# тот же путь без PROXY, им стенд проверяет, что образ вообще отдаёт TLS. Вход — `proxy` с PROXY v2, как у узла.
cat >"$work/broken.json" <<'JSON'
{
 "admin": {"disabled": true},
 "logging": {"logs": {"default": {"level": "ERROR"}}},
 "storage": {"module": "file_system", "root": "/tmp/data"},
 "apps": {
  "tls": {"certificates": {"automate": ["cord.test"]},
          "automation": {"policies": [{"subjects": ["cord.test"], "issuers": [{"module": "internal"}]}]}},
  "pki": {"certificate_authorities": {"local": {"install_trust": false}}},
  "http": {"servers": {"gw": {
    "listen": ["127.0.0.1:18091"],
    "listener_wrappers": [{"wrapper": "proxy_protocol", "timeout": "2s", "allow": ["127.0.0.1/32"], "fallback_policy": "REJECT"}],
    "automatic_https": {"disable": true},
    "routes": [{"handle": [{"handler": "static_response", "body": "remote={http.request.remote.host}\n"}]}]}}},
  "layer4": {"servers": {
   "coreentry": {"listen": ["127.0.0.1:18444"], "routes": [
     {"match": [{"remote_ip": {"ranges": ["127.0.0.1/32"]}, "proxy_protocol": {}}],
      "handle": [{"handler": "proxy_protocol", "timeout": "2s", "allow": ["127.0.0.1/32"], "fallback_policy": "REJECT"},
                 {"handler": "tls", "connection_policies": [{"alpn": ["http/1.1"]}]},
                 {"handler": "proxy", "proxy_protocol": "v2", "upstreams": [{"dial": ["127.0.0.1:18091"]}]}]}]},
   "mskentry": {"listen": ["127.0.0.2:18443"], "routes": [
     {"match": [{"tls": {"sni": ["cord.test"]}}],
      "handle": [{"handler": "proxy", "proxy_protocol": "v2", "upstreams": [{"dial": ["127.0.0.1:18444"]}]}]}]},
   "control": {"listen": ["127.0.0.2:18445"], "routes": [
     {"match": [{"tls": {"sni": ["cord.test"]}}],
      "handle": [{"handler": "tls", "connection_policies": [{"alpn": ["http/1.1"]}]},
                 {"handler": "proxy", "proxy_protocol": "v2", "upstreams": [{"dial": ["127.0.0.1:18091"]}]}]}]},
   "coreentry2": {"listen": ["127.0.0.1:18446"], "routes": [
     {"match": [{"remote_ip": {"ranges": ["127.0.0.1/32"]}, "proxy_protocol": {}}],
      "handle": [{"handler": "proxy_protocol", "timeout": "2s", "allow": ["127.0.0.1/32"], "fallback_policy": "REJECT"},
                 {"handler": "subroute", "routes": [{"match": [{"tls": {}}],
                   "handle": [{"handler": "tls", "connection_policies": [{"alpn": ["http/1.1"]}]},
                              {"handler": "proxy", "proxy_protocol": "v2", "upstreams": [{"dial": ["127.0.0.1:18091"]}]}]}]}]}]},
   "mskentry2": {"listen": ["127.0.0.2:18447"], "routes": [
     {"match": [{"tls": {"sni": ["cord.test"]}}],
      "handle": [{"handler": "proxy", "proxy_protocol": "v2", "upstreams": [{"dial": ["127.0.0.1:18446"]}]}]}]}}}
 }
}
JSON

# ── Клиент, эхо WebSocket и случаи ─────────────────────────────────────────────────────────────────────────────
cat >"$work/driver.py" <<'PY'
import base64, hashlib, json, os, socket, ssl, struct, sys, threading, time

APP = "cord.test"
CORE_443 = ("127.0.0.1", 443)
NODE_443 = ("127.0.0.2", 443)
NODE_BARE = ("127.0.0.2", 9443)        # вход без proxy_protocol (E12)
ENTRY = ("127.0.0.1", 8444)            # порт входа ядра
PERSON, PERSON2 = "127.0.0.2", "127.0.0.6"
ENTRY_IP = "127.0.0.3"                 # адрес входа (msk)
FOREIGN = "127.0.0.4"                  # чужой адрес
CORE_ROOT = "/data/core/pki/authorities/local/root.crt"
ACCESS_LOG = "/logs/gw-access.log"
WS_PORT = 18080
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
IDLE = int(os.environ.get("IDLE", "90"))
results = {}


def report(case, ok, text, detail=""):
    results.setdefault(case, []).append(ok)
    print(f"  {case:<4}{'ок  ' if ok else 'СБОЙ'}  {text}" + (f"\n        {detail}" if detail else ""), flush=True)


def tcp(addr, src, timeout=5):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    s.bind((src, 0))
    s.connect(addr)
    return s


def context(verify=True, alpn=("http/1.1",)):
    if verify:
        c = ssl.create_default_context(cafile=CORE_ROOT)  # только ЦС ядра: сертификат имени продукта — у ядра
    else:
        c = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        c.check_hostname, c.verify_mode = False, ssl.CERT_NONE
    c.set_alpn_protocols(list(alpn))
    return c


class TLS:
    """TLS поверх памяти: видно, какие байты и каким сегментом уходят (заголовок PROXY и ClientHello вместе или врозь)."""

    def __init__(self, sock, ctx, sni):
        self.sock, self.inc, self.out = sock, ssl.MemoryBIO(), ssl.MemoryBIO()
        self.obj = ctx.wrap_bio(self.inc, self.out, server_hostname=sni)

    def _pump(self):
        data = self.sock.recv(65536)
        if not data:
            raise ConnectionError("соединение закрыто")
        self.inc.write(data)

    def _flush(self):
        data = self.out.read()
        if data:
            self.sock.sendall(data)

    def handshake(self, prefix=b"", delay=0.0):
        try:
            self.obj.do_handshake()
        except ssl.SSLWantReadError:
            pass
        hello = self.out.read()
        if delay:
            self.sock.sendall(prefix)
            time.sleep(delay)
            self.sock.sendall(hello)
        else:
            self.sock.sendall(prefix + hello)  # одним сегментом (TCP_NODELAY, меньше MSS)
        while True:
            try:
                self.obj.do_handshake()
                self._flush()
                return self.obj.selected_alpn_protocol()
            except ssl.SSLWantReadError:
                self._flush()
                self._pump()

    def send(self, data):
        self.obj.write(data)
        self._flush()

    def recv(self):
        while True:
            try:
                return self.obj.read(65536)
            except ssl.SSLWantReadError:
                try:
                    self._pump()
                except ConnectionError:
                    return b""
            except (ssl.SSLZeroReturnError, ssl.SSLEOFError):
                return b""


def parse(data):
    head, _, body = data.partition(b"\r\n\r\n")
    parts = head.split(b"\r\n", 1)[0].split(b" ")
    status = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else None
    return status, body.decode("latin-1").strip()


def https(addr, src, sni=APP, prefix=b"", delay=0.0, verify=True, timeout=5):
    s = tcp(addr, src, timeout)
    try:
        t = TLS(s, context(verify), sni)
        t.handshake(prefix, delay)
        t.send(f"GET / HTTP/1.1\r\nHost: {sni}\r\nConnection: close\r\n\r\n".encode())
        data = b""
        while chunk := t.recv():
            data += chunk
        return parse(data)
    finally:
        s.close()


def raw(addr, src, payload, timeout=5):
    s = tcp(addr, src, timeout)
    try:
        s.sendall(payload)
        data = b""
        while chunk := s.recv(65536):
            data += chunk
        return data
    finally:
        s.close()


def attempt(fn):
    """('ответ', значение) | ('закрыто', причина) | ('висит', …)."""
    try:
        return "ответ", fn()
    except TimeoutError:
        return "висит", "ни ответа, ни закрытия за 5 с"
    except ssl.SSLError as e:
        return "закрыто", f"отказ TLS: {e.reason or e}"
    except OSError as e:
        return "закрыто", f"{type(e).__name__}"


def closed(outcome):
    """Закрыто без ответа: соединение оборвано или кончилось, не дав ни строки статуса HTTP."""
    kind, value = outcome
    if kind == "закрыто":
        return True
    if kind == "ответ" and isinstance(value, bytes):
        return value == b""
    if kind == "ответ" and isinstance(value, tuple):
        return value[0] is None
    return False


def proxy_v1(src, dst="127.0.0.1", dport=8444):
    return f"PROXY TCP4 {src} {dst} 40000 {dport}\r\n".encode()


def proxy_v2(src, dst="127.0.0.1", dport=8444, local=False):
    sig = b"\r\n\r\n\x00\r\nQUIT\n"
    if local:
        return sig + b"\x20\x00" + struct.pack("!H", 0)
    body = socket.inet_aton(src) + socket.inet_aton(dst) + struct.pack("!HH", 40000, dport)
    return sig + b"\x21\x11" + struct.pack("!H", len(body)) + body


HTTP = f"GET / HTTP/1.1\r\nHost: {APP}\r\nConnection: close\r\n\r\n".encode()


def gateway_saw(addresses):
    """Адреса людей из журнала шлюза-заглушки, попавшие в `addresses`."""
    time.sleep(0.5)
    seen = []
    try:
        with open(ACCESS_LOG, encoding="utf-8") as f:
            for line in f:
                try:
                    request = json.loads(line).get("request", {})
                except ValueError:
                    continue
                if request.get("remote_ip") in addresses:
                    seen.append(request.get("remote_ip"))
    except FileNotFoundError:
        pass
    return seen


# ── Эхо WebSocket за шлюзом (как ядро за шлюзом) ──────────────────────────────────────────────────────────────
WS_SEEN = []


def read_frame(recv, buf):
    def need(n):
        nonlocal buf
        while len(buf) < n:
            chunk = recv()
            if not chunk:
                raise EOFError("закрыто")
            buf += chunk
    need(2)
    opcode, masked, length = buf[0] & 0x0F, buf[1] & 0x80, buf[1] & 0x7F
    if length >= 126:
        raise ValueError("длинный кадр стенду не нужен")
    total = 2 + (4 if masked else 0) + length
    need(total)
    if masked:
        mask = buf[2:6]
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(buf[6:total]))
    else:
        data = buf[2:total]
    return opcode, data, buf[total:]


def ws_serve(conn):
    try:
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = conn.recv(65536)
            if not chunk:
                return
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        headers = {}
        for line in head.decode("latin-1").split("\r\n")[1:]:
            name, _, value = line.partition(":")
            headers[name.strip().lower()] = value.strip()
        WS_SEEN.append(headers)
        accept = base64.b64encode(hashlib.sha1((headers.get("sec-websocket-key", "") + GUID).encode()).digest()).decode()
        conn.sendall(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode())
        while True:
            opcode, data, rest = read_frame(lambda: conn.recv(65536), rest)
            if opcode == 8:
                conn.sendall(b"\x88\x00")
                return
            conn.sendall(bytes([0x80 | opcode, len(data)]) + data)
    except (OSError, EOFError, ValueError):
        pass
    finally:
        conn.close()


def ws_backend():
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", WS_PORT))
    srv.listen(16)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=ws_serve, args=(conn,), daemon=True).start()


def ws_frame(text):
    data, mask = text.encode(), os.urandom(4)
    return bytes([0x81, 0x80 | len(data)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data))


E8 = {}


def e8():
    try:
        s = tcp(NODE_443, PERSON, timeout=10)
        t = TLS(s, context(), APP)
        t.handshake()
        key = base64.b64encode(os.urandom(16)).decode()
        t.send((f"GET /ws HTTP/1.1\r\nHost: {APP}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = t.recv()
            if not chunk:
                raise EOFError("закрыто до ответа")
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        E8["status"] = parse(head + b"\r\n\r\n")[0]
        t.send(ws_frame("cord-echo-1"))
        _, E8["first"], rest = read_frame(t.recv, rest)
        s.settimeout(IDLE + 30)
        time.sleep(IDLE)
        s.settimeout(10)
        t.send(ws_frame("cord-echo-2"))
        _, E8["second"], rest = read_frame(t.recv, rest)
        t.send(b"\x88\x80" + os.urandom(4))
        s.close()
    except Exception as e:  # noqa: BLE001 — любой отказ случая печатается словами
        E8["error"] = f"{type(e).__name__}: {e}"


def wait(what, fn, seconds):
    deadline, last = time.time() + seconds, None
    while time.time() < deadline:
        try:
            if fn():
                return
        except Exception as e:  # noqa: BLE001
            last = e
        time.sleep(0.5)
    print(f"стенд не поднялся: {what} ({last})", flush=True)
    sys.exit(2)


threading.Thread(target=ws_backend, daemon=True).start()
wait("ядро на 443 с сертификатом своего ЦС", lambda: os.path.exists(CORE_ROOT) and https(CORE_443, "127.0.0.1")[0] == 200, 60)
wait("узел на 443", lambda: socket.create_connection(NODE_443, timeout=1).close() or True, 30)
waiter = threading.Thread(target=e8)
waiter.start()

# E1. 20 запросов подряд через вход, каждый — новое соединение (заголовок PROXY и ClientHello — работа входа).
replies = [attempt(lambda: https(NODE_443, PERSON)) for _ in range(20)]
good = [r for r in replies if r[0] == "ответ" and r[1] == (200, f"remote={PERSON}")]
report("E1", len(good) == 20, f"через вход {len(good)} из 20: 200 и remote={PERSON}, сертификат от ЦС ядра",
       "" if len(good) == 20 else f"ответы: {sorted(set(map(str, replies)))}")
logged = gateway_saw({PERSON})
report("E1", len(logged) >= 20, f"журнал шлюза записал {len(logged)} запросов с адресом человека (контроль журнала)")

# E2. Адрес входа не подменяет человека; второй человек — своим адресом.
seen = {r[1][1] for r in replies if r[0] == "ответ"}
report("E2", f"remote={ENTRY_IP}" not in seen and bool(seen), f"адрес входа {ENTRY_IP} не попал в ответы: {sorted(seen)}")
second = attempt(lambda: https(NODE_443, PERSON2))
report("E2", second == ("ответ", (200, f"remote={PERSON2}")), f"второй человек виден своим адресом: {second}")

# E3. Чужой адрес с поддельным заголовком PROXY — закрыто без ответа.
for label, payload, fn in (
    ("PROXY v1 + HTTP", proxy_v1("9.9.9.1") + HTTP, None),
    ("PROXY v2 + HTTP", proxy_v2("9.9.9.2") + HTTP, None),
    ("PROXY v2 + TLS одним сегментом", None, lambda: https(ENTRY, FOREIGN, prefix=proxy_v2("9.9.9.3"))),
):
    outcome = attempt(fn or (lambda: raw(ENTRY, FOREIGN, payload)))
    report("E3", closed(outcome), f"{FOREIGN}, {label}: {outcome[0]} ({outcome[1]!s:.60})")
saw = gateway_saw({"9.9.9.1", "9.9.9.2", "9.9.9.3"})
report("E3", not saw, f"шлюз поддельных адресов не видел: {saw or 'ни одного'}")

# E4. Чужой адрес без PROXY, не TLS — 421 и закрыть.
outcome = attempt(lambda: raw(ENTRY, FOREIGN, HTTP))
status = parse(outcome[1])[0] if outcome[0] == "ответ" else None
report("E4", status == 421, f"{FOREIGN} без PROXY, HTTP: статус {status}")

# E5. Чужой адрес без PROXY, TLS — обслужен под своим адресом (на продукте его не пустит ufw).
outcome = attempt(lambda: https(ENTRY, FOREIGN))
report("E5", outcome == ("ответ", (200, f"remote={FOREIGN}")), f"{FOREIGN} без PROXY, TLS: {outcome}")

# E7. На 443 узла — только свои имена и имя продукта; чужое имя, имя RTC ядра и рукопожатие без SNI рвутся.
for sni in ("other.test", "rtc.cord.test", None):
    outcome = attempt(lambda: https(NODE_443, PERSON, sni=sni, verify=False))
    report("E7", closed(outcome), f"SNI {sni or '(нет)'} на 443 узла: {outcome[0]} ({outcome[1]!s:.60})")


# E9. ALPN `acme-tls/1`: через вход — так же, как напрямую.
def tls_only(addr, alpn):
    s = tcp(addr, PERSON)
    try:
        return f"рукопожатие прошло, ALPN {TLS(s, context(False, alpn), APP).handshake()}"
    finally:
        s.close()


direct = attempt(lambda: tls_only(CORE_443, ["acme-tls/1"]))
via = attempt(lambda: tls_only(NODE_443, ["acme-tls/1"]))
report("E9", direct == via and direct[0] != "висит", f"acme-tls/1 напрямую: {direct}; через вход: {via}")

# E10. Заголовок PROXY отдельно, ClientHello через 1 с; и вместе, одним сегментом (дефект §6.2 — именно здесь).
outcome = attempt(lambda: https(ENTRY, ENTRY_IP, prefix=proxy_v2("203.0.113.10"), delay=1.0))
report("E10", outcome == ("ответ", (200, "remote=203.0.113.10")), f"PROXY v2, ClientHello через 1 с: {outcome}")
together = [attempt(lambda: https(ENTRY, ENTRY_IP, prefix=proxy_v2("203.0.113.11"))) for _ in range(5)]
ok = sum(1 for r in together if r == ("ответ", (200, "remote=203.0.113.11")))
report("E10", ok == 5, f"PROXY v2 и ClientHello одним сегментом: {ok} из 5", "" if ok == 5 else str(together))


# E11. Регрессия находки: обработчик layer4 `proxy_protocol` на том же образе.
B_V1, B_V2, B_CONTROL, B_CORE = ("127.0.0.2", 18443), ("127.0.0.2", 18447), ("127.0.0.2", 18445), ("127.0.0.1", 18444)
deadline = time.time() + 30
control = ("висит", "")
while time.time() < deadline:
    control = attempt(lambda: https(B_CONTROL, "127.0.0.1", verify=False))
    if control[0] == "ответ" and control[1][0] == 200:
        break
    time.sleep(0.5)
if not (control[0] == "ответ" and control[1][0] == 200):
    report("E11", False, f"контроль без PROXY на конфигурации находки не отвечает — судить нельзя: {control}")
else:
    tries = {
        "V1 через вход": [attempt(lambda: https(B_V1, "127.0.0.1", verify=False)) for _ in range(3)],
        "V2 subroute через вход": [attempt(lambda: https(B_V2, "127.0.0.1", verify=False)) for _ in range(3)],
        "PROXY v2 и ClientHello одним сегментом": [
            attempt(lambda: https(B_CORE, "127.0.0.1", verify=False, prefix=proxy_v2("203.0.113.12", dport=18444)))
            for _ in range(3)],
    }
    passed = {k: sum(1 for r in v if r[0] == "ответ" and r[1][0] == 200) for k, v in tries.items()}
    detail = "; ".join(f"{k}: прошло {n} из 3" for k, n in passed.items())
    if not any(passed.values()):
        report("E11", True, "дефект caddy-l4 на месте: обработчик layer4 proxy_protocol рвёт TLS — "
                            "порт входа остаётся на обёртках слушателя", detail)
    elif all(n == 3 for n in passed.values()):
        report("E11", True, "дефект исправлен в образе, схему можно упростить (spec §6.2)", detail)
    else:
        report("E11", True, "дефект проявляется не всегда — схему не упрощать", detail)

# E12 (Р3). Адрес входа без PROXY — закрыто; шлюз не видел.
for label, fn in (
    ("не TLS", lambda: raw(ENTRY, ENTRY_IP, HTTP)),
    ("TLS напрямую", lambda: https(ENTRY, ENTRY_IP)),
    ("TLS через вход без proxy_protocol", lambda: https(NODE_BARE, PERSON)),
):
    outcome = attempt(fn)
    report("E12", closed(outcome), f"{ENTRY_IP} без PROXY, {label}: {outcome[0]} ({outcome[1]!s:.60})")

# E13. PROXY от входа называет адрес самого входа — закрыто.
for label, fn in (
    ("PROXY v2 с адресом входа + TLS", lambda: https(ENTRY, ENTRY_IP, prefix=proxy_v2(ENTRY_IP))),
    ("PROXY v1 с адресом входа + HTTP", lambda: raw(ENTRY, ENTRY_IP, proxy_v1(ENTRY_IP) + HTTP)),
    ("PROXY v2 LOCAL + TLS", lambda: https(ENTRY, ENTRY_IP, prefix=proxy_v2(ENTRY_IP, local=True))),
    ("человек на самом входе, через вход", lambda: https(NODE_443, ENTRY_IP)),
):
    outcome = attempt(fn)
    report("E13", closed(outcome), f"{label}: {outcome[0]} ({outcome[1]!s:.60})")
saw = gateway_saw({ENTRY_IP})
for case in ("E12", "E13"):
    report(case, not saw, f"шлюз ни разу не видел адрес входа {ENTRY_IP} как адрес человека: {saw or 'ни одного'}")

waiter.join()
ws_ok = (E8.get("status") == 101 and E8.get("first") == b"cord-echo-1" and E8.get("second") == b"cord-echo-2")
report("E8", ws_ok, f"WebSocket через вход: {E8.get('status')}, эхо {E8.get('first')!r}, после {IDLE} с простоя "
                    f"{E8.get('second')!r}" + (f", ошибка {E8['error']}" if "error" in E8 else ""))
forwarded = WS_SEEN[-1].get("x-forwarded-for") if WS_SEEN else None
report("E8", forwarded == PERSON, f"эхо за шлюзом видит адрес человека: X-Forwarded-For {forwarded}")

print("ИТОГ_ДРАЙВЕРА " + " ".join(f"{k}={'ок' if all(v) else 'СБОЙ'}" for k, v in sorted(results.items())), flush=True)
sys.exit(0 if all(all(v) for v in results.values()) else 1)
PY

# ── Запуск ─────────────────────────────────────────────────────────────────────────────────────────────────────
echo "== образ edge ядра: $core_image"
echo "== образ edge узла: $node_image"
echo "== образ шлюза: $gateway_image; клиента: $stub_image"
docker run --rm --network none --entrypoint caddy "$core_image" version | sed 's/^/== caddy: /'
core="$tag-core"
containers+=("$core")
docker run -d --name "$core" --network none \
  -v "$work/core.json:/etc/edge.json:ro" -v "$work/data/core:/data/core" \
  "$core_image" run --config /etc/edge.json >/dev/null
for part in node gw broken; do containers+=("$tag-$part"); done
docker run -d --name "$tag-node" --network "container:$core" \
  -v "$work/node.json:/etc/edge.json:ro" -v "$work/data/node:/data/node" \
  "$node_image" run --config /etc/edge.json >/dev/null
docker run -d --name "$tag-gw" --network "container:$core" \
  -v "$work/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$work/logs:/logs" \
  "$gateway_image" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
docker run -d --name "$tag-broken" --network "container:$core" \
  -v "$work/broken.json:/etc/edge.json:ro" "$core_image" run --config /etc/edge.json >/dev/null

fail=0
containers+=("$tag-driver")
docker run --rm --name "$tag-driver" --network "container:$core" -e "IDLE=$idle" \
  -v "$work/driver.py:/driver.py:ro" -v "$work/data/core:/data/core:ro" -v "$work/logs:/logs:ro" \
  "$stub_image" python -I /driver.py || fail=1

# E6. Слушатели — по процессу: `netstat -p` в контейнере видит только свой процесс Caddy.
own() { docker exec "$1" netstat -ltnp 2>/dev/null | awk '$NF ~ /\/caddy$/ {print $4}' | sort | tr '\n' ' ' | sed 's/ $//'; }
core_listen="$(own "$core")"
node_listen="$(own "$tag-node")"
all_listen="$(docker exec "$core" netstat -ltn 2>/dev/null | awk 'NR > 2 {print $4}' | sort | tr '\n' ' ' | sed 's/ $//')"
e6() { printf '  %-4s%s  %s\n' E6 "$1" "$2"; }
if [[ "$core_listen" =~ ^(127\.0\.0\.1:443\ (:::|0\.0\.0\.0:)8444|(:::|0\.0\.0\.0:)8444\ 127\.0\.0\.1:443)$ ]]; then
  e6 "ок  " "ядро слушает только 443 и 8444: $core_listen"
else
  e6 СБОЙ "ядро слушает: ${core_listen:-ничего} (ждали 127.0.0.1:443 и *:8444)"
  fail=1
fi
if [ "$node_listen" = "127.0.0.2:443 127.0.0.2:9443" ]; then
  e6 "ок  " "узел слушает только 443 (и 9443 стенда для E12): $node_listen"
else
  e6 СБОЙ "узел слушает: ${node_listen:-ничего}"
  fail=1
fi
if grep -Eq '(^| )[^ ]*:80( |$)' <<<"$all_listen"; then
  e6 СБОЙ "порт 80 слушается: $all_listen"
  fail=1
else
  e6 "ок  " "80 не слушает никто; всё пространство: $all_listen"
fi

if [ "$fail" != 0 ]; then
  for part in core node gw; do
    echo "-- журнал $part (хвост):" >&2
    docker logs "$tag-$part" 2>&1 | grep -v 'install root\|tls.obtain\|tls.cache' | tail -n 12 >&2 || true
  done
  echo "Стенд входа: есть расхождения (см. СБОЙ выше)" >&2
  exit 1
fi
echo "Стенд входа: E1–E13 сошлись"
