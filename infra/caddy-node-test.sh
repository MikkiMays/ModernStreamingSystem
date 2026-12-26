#!/usr/bin/env bash
# Шлюз сигналинга без ядра (05.12.2026, правило — 06.12.2026): `/rtc` проходит к SFU только по пропуску ядра (2xx),
# по его явному «проверить не могу» (503 с `X-Cord-Core: unavailable`) или когда ядро не ответило вовсе; любой
# другой ответ ядра — отказ.
#
# Поднимает Caddy с настоящим `infra/Caddyfile.node` (шлюз-лайт медиаузла) и с `infra/Caddyfile` (шлюз узла
# управления) — по очереди, каждый в своём контейнере без сети (`--network none`). Заглушки ядра и SFU и клиент —
# одна программа на Python во втором контейнере, который делит с шлюзом сетевое пространство (`--network
# container:…`): все адреса — 127.0.0.1 внутри него, наружу ничего не открыто, на портах этой машины ничего не
# слушает. Клиент ходит через PROXY protocol, как edge (`scripts/smoke.mjs`): без заголовка PROXY шлюз соединение
# не примет.
#
# Случаи для каждого шлюза: ядро 2xx — к SFU; 503 с `X-Cord-Core: unavailable` — к SFU; ядро выключено, рвёт
# соединение или молчит дольше 2 с — к SFU с `X-Cord-Auth: skipped`; любой другой ответ ядра (3xx, 4xx, 5xx без
# этого заголовка, в том числе медленный 403) — клиенту как есть, SFU не тронут; тот же заголовок в запросе клиента
# ничего не меняет; SFU выключен — клиенту 5xx без петли; запрос к ядру тот же, что слал `forward_auth` (токен —
# только в `X-Media-Token`); WebSocket — настоящее рукопожатие 101 и эхо кадра; пути не `/rtc` — как прежде. У шлюза
# управления ещё `/api/v1/telegram/*` (шаг 3): к службе Telegram на 18400, а не к ядру, с секретом шлюза и настоящим
# адресом, без ключа службы и актора; тело — не больше 64 КиБ (срок тела — у службы: недошедшее тело она рвёт за 10 с,
# клиенту — её отказ `400 INVALID_REQUEST`; POST без тела с долгим ответом службы и следующий запрос на том же
# соединении проходят); ответ службы шлюз сжимает, как ответы ядра; картинку (шаг 4а, `/api/v1/telegram/media/<ключ>`)
# отдаёт как есть — тип, кэш и защита службы, без сжатия; ручки хаба (шаг 5: `GET app/hub`, `GET`, `PATCH`, `DELETE
# app/me`) доходят до службы с тем же методом, путём, телом и сессией, а ручки привязки (шаг 4б: `GET catalog`, панель
# Cord `GET rooms/<uuid>`, `POST …/codes`, `DELETE …/code` с пропуском комнаты, `GET` и `POST app/topics`) — с тем же
# методом, путём, телом и опознанием, мимо ядра; так же гостевые пропуски (шаг 4б, волна 2): двери гостя без опознания
# (`POST passes/look`, `POST passes/enter` — их пределы держатся на настоящем `X-Real-IP` шлюза), выдача, список и
# отзыв (`POST`, `GET app/passes`, `DELETE app/passes/<номер>`); вход через Telegram на сайте (шаг 6: `GET web/me`,
# `POST web/login`, `POST web/logout`, `GET web/callback?code=…&state=…`) — `Cookie`, `Origin` и `X-Cord-Web` доходят до
# службы, строка запроса возврата — тоже, а `Set-Cookie` и `303` службы — до клиента как есть; cookie сайта
# (`__Host-cord-tg`, `__Host-cord-tg-login`) шлюз отдаёт только службе Telegram, а из `Cookie` всех прочих получателей
# (ядро, службы, `insight`, tusd, SFU — и по ветке ошибок сигналинга, когда ядро не ответило) вырезает ровно эти две
# пары — остальные cookie целы, пустой заголовок не идёт; страница гостя `/g` —
# оболочка SPA (`index.html`, `Cache-Control: no-cache`), получатели не спрошены. И запись пути (задача 3a, итоговая проверка шага
# 3.1): `/%61pi/v1/…` шлюз отдаёт ядру как `@api`, сырым, с заголовками шлюза; прямой `/internal/*` (сырой или с
# %-кодами) ни в один блок ядра не ведёт; сегмент `.` или `..` в любой записи — сырой, `%2e`, через `%2f`, с
# параметром `;…` — на имени приложения шлюз отвергает сам (400) раньше всех блоков, и ни один получатель (ядро,
# службы, `insight`, служба Telegram, tusd, SFU) пути с ним не видит: ни выхода из `/api/v1/` к `/internal/*`, ни
# обратной записи (`/internal/../api/v1/…`, `/metrics/../…`) с секретом шлюза. Обычные пути (`;x=1`, `a..b`, `.env`,
# кириллица в %-кодах, файлы сборки) проходят как прежде. Имя RTC и шлюз узла до 12.12.2026 этого правила не имели:
# `/x/../rtc` проходил пропуск ядра и уходил к SFU сырым. Теперь и там 400 от шлюза, ни ядро, ни SFU не спрошены
# («точка в сигналинге»): на имени RTC — раньше всех блоков, у шлюза узла — первым в сигналинге. Прочие пути узла
# никуда не проксируются: пинг и объект шлюз отдаёт сам, остальное — редирект на продукт.
#
# Заголовки запроса больше 16 КиБ шлюз не принимает сам — 431, ни ядро, ни SFU не спрошены (предел Caddy по умолчанию
# с 2.11.6; прежде — 1 МБ Go).
#
# Простой записи (ревью задачи 6 освежения, 12.12.2026). GET медиа шлюз не рвёт, даже если клиент перестал читать, как
# плеер на паузе: трек музыки, файлы и сегменты кинозала, содержимое вложения у ядра
# (`/api/v1/attachments/{id}/content`), `/downloads/windows/*`. Любой другой путь, и не GET тех же путей, и `/uploads/*`
# (tusd в продукте GET не отдаёт) шлюз рвёт по пределу Caddy `write_idle`. Шлюз `stall` — тот же `infra/Caddyfile`, но
# предел сервера в нём снижен с минуты до 3 с, чтобы случай не ждал минуту.
#
# У шлюза узла ещё объект для замера пути (12.12.2026, `docs/architecture/russian-entry-msk.md` §3): `GET` и `HEAD
# /api/v1/blob` — 200 и ровно 262144 случайных байта из тома `./probe` узла (`/srv/probe/blob.bin`), с
# `Content-Type: application/octet-stream`, `Cache-Control: no-store` и `Access-Control-Allow-Origin: *`; отдаёт сам
# шлюз, ни ядро, ни SFU не спрошены. Запись (POST, PUT, DELETE), соседние пути и `..` файла не отдают; том тот же, что
# у `gateway` в `compose.node.yaml`.
#
# У шлюза управления на имени RTC ещё пинг (12.12.2026, `docs/architecture/russian-entry-msk.md` §5): `probeUrl` узла
# управления — `https://<RTC_HOST>`, и `GET /api/v1/ping` на этом имени — 200 с `{"serverTime":…,"node":…}`,
# `Access-Control-Allow-Origin: *` и `Cache-Control: no-store`, как у шлюза узла; ответ — от самого шлюза, ни ядро, ни
# SFU не спрошены. Прочие пути на имени RTC (`/`, соседние с пингом, `/api/v1/blob`) — 404, `/rtc` — как прежде.
#
#   bash infra/caddy-node-test.sh
#   GATEWAY_IMAGE=caddy:2.11.9-alpine bash infra/caddy-node-test.sh       # образ обоих шлюзов
#   CONTROL_GATEWAY_IMAGE=modern-streaming-gateway bash infra/caddy-node-test.sh   # шлюз управления — образ compose
#   CADDY_TEST_ONLY=node bash infra/caddy-node-test.sh                      # только один шлюз: node | control | stall
#   CADDY_TEST_VERBOSE=1 bash infra/caddy-node-test.sh                      # плюс запрос к ядру и ответы не-/rtc
#
# Выход 0 — все случаи сошлись. Секреты здесь выдуманные: настоящий `.env` не читается.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
image="${GATEWAY_IMAGE:-caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0}"
control_image="${CONTROL_GATEWAY_IMAGE:-$image}"
stub_image="${STUB_IMAGE:-python:3.12-alpine}"
only="${CADDY_TEST_ONLY:-}"
verbose="${CADDY_TEST_VERBOSE:-0}"
work="$(mktemp -d)"
tag="caddy-node-test-$$-$RANDOM"
containers=()
cleanup() {
  for c in "${containers[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
chmod 755 "$work"
# Своя сборка в `/srv` шлюза: файлы, на которых видно, что обычные пути («точка в пути») доходят до `file_server`.
mkdir -p "$work/srv/assets"
printf 'cord-test-asset' >"$work/srv/assets/index-B9x_Qz1-.js"
printf 'cord-test-dots' >"$work/srv/assets/app.v1..2.js"
printf 'cord-test-cyrillic' >"$work/srv/assets/шрифт-Ab_9.woff2"
printf 'cord-test-miniapp' >"$work/srv/tg.html"
printf 'cord-test-spa' >"$work/srv/index.html"
chmod -R a+rX "$work/srv"
# Том `./probe` узла: объект для замера пути — 262144 случайных байта, как его кладёт `node.sh deploy`.
mkdir -p "$work/probe"
head -c 262144 /dev/urandom >"$work/probe/blob.bin"
chmod 755 "$work/probe"
chmod 644 "$work/probe/blob.bin"

# Заглушки и клиент. Ядро и SFU — сырые сокеты: так видно ровно то, что пришло по проводу, и ядро можно «выключить»
# (порт закрыт — отказ в соединении), «оборвать» (принять и закрыть) или «заморозить» (принять и молчать).
cat >"$work/driver.py" <<'PY'
import base64, gzip, hashlib, json, os, socket, sys, threading, time

kind, gw_port, core_port, host, rtc_host, secret, node = sys.argv[1:8]
gw_port, core_port = int(gw_port), int(core_port)
verbose = os.environ.get("VERBOSE") == "1"
SFU_PORT = 7880
CLIENT_IP = "203.0.113.7"
TOKEN = "lk-token.CORDTESTTOKEN.sig"
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
PUBLIC_URL = "https://cord.test"
RTC_PATH = f"/rtc?access_token={TOKEN}&auto_subscribe=1"


def read_head(conn):
    return read_head_from(conn, b"")


def read_head_from(conn, buf):
    while b"\r\n\r\n" not in buf:
        chunk = conn.recv(65536)
        if not chunk:
            break
        buf += chunk
    head, _, rest = buf.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    headers = []
    for line in lines[1:]:
        if ":" in line:
            name, value = line.split(":", 1)
            headers.append((name.strip(), value.strip()))
    return lines[0], headers, rest


def hget(headers, name):
    values = [v for k, v in headers if k.lower() == name.lower()]
    return ",".join(values) if values else None


def recv_exact(conn, n, buf=b""):
    while len(buf) < n:
        chunk = conn.recv(65536)
        if not chunk:
            raise EOFError("closed")
        buf += chunk
    return buf


def read_frame(conn, buf=b""):
    buf = recv_exact(conn, 2, buf)
    opcode, length, masked = buf[0] & 0x0F, buf[1] & 0x7F, buf[1] & 0x80
    assert length < 126
    need = 2 + (4 if masked else 0) + length
    buf = recv_exact(conn, need, buf)
    if masked:
        mask, data = buf[2:6], buf[6:need]
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    else:
        data = buf[2:need]
    return opcode, data


class Stub:
    """Сервер на 127.0.0.1:port; handler(log, conn) обслуживает одно соединение.

    Поведение и журнал — общие для всех экземпляров одной роли (state): поток accept прежнего экземпляра, если он
    ещё не проснулся после закрытия, обслужит соединение так же, как новый, и случаи не перепутаются.
    """

    def __init__(self, port, handler, state):
        self.handler, self.state = handler, state
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", port))
        self.sock.listen(64)
        threading.Thread(target=self.loop, daemon=True).start()

    def loop(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self.serve, args=(conn,), daemon=True).start()

    def serve(self, conn):
        try:
            self.handler(self.state, conn)
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def stop(self):
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.sock.close()


def core_handler(state, conn):
    mode = state["mode"]
    if mode.get("reset"):  # принять и оборвать (RST), как магистраль без ядра за ней
        conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\x01\x00\x00\x00\x00\x00\x00\x00")
        return
    first, headers, _ = read_head(conn)
    method, target, _ = first.split(" ", 2)
    state["requests"].append({"method": method, "target": target, "headers": headers})
    if mode.get("silent"):  # замёрзшее ядро: соединение принято, ответа нет
        time.sleep(5)
        return
    time.sleep(mode.get("delay", 0))
    status = mode["status"]
    body = b"" if status in (204, 304) else f"core-says-{status}".encode()
    head = f"HTTP/1.1 {status} Stub\r\nContent-Type: text/plain\r\nX-Core-Stub: {status}\r\nConnection: close\r\n"
    if 300 <= status < 400:
        head += "Location: https://elsewhere.test/\r\n"
    for line in mode.get("headers", ()):
        head += line + "\r\n"
    if status not in (204, 304):
        head += f"Content-Length: {len(body)}\r\n"
    conn.sendall(head.encode() + b"\r\n" + body)


def sfu_handler(state, conn):
    first, headers, rest = read_head(conn)
    method, target, _ = first.split(" ", 2)
    state["requests"].append({"method": method, "target": target, "headers": headers})
    if (hget(headers, "Upgrade") or "").lower() == "websocket":
        key = hget(headers, "Sec-WebSocket-Key") or ""
        accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
        conn.sendall((f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Accept: {accept}\r\nX-Sfu: ws\r\n\r\n").encode())
        opcode, data = read_frame(conn, rest)
        conn.sendall(bytes([0x80 | opcode, len(data)]) + data)
        time.sleep(0.3)
        return
    body = b"SFU-MARKER"
    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Sfu: plain\r\nConnection: close\r\n"
                 + f"Content-Length: {len(body)}\r\n\r\n".encode() + body)


def request(path, req_host, ws=False, timeout=8.0, method="GET", extra=(), body=None, chunked=False, abort_after=None,
            declared=None):
    """Запрос через шлюз с заголовком PROXY; для ws — рукопожатие и эхо одного кадра.

    extra — свои заголовки клиента; body — тело (с Content-Length, или кусками при chunked); declared — Content-Length
    больше настоящего тела: клиент обещал тело и замолчал."""
    t0 = time.monotonic()
    out = {"status": 0, "headers": [], "body": b"", "echo": None, "raw_head": "", "error": None}
    try:
        s = socket.create_connection(("127.0.0.1", gw_port), timeout=timeout)
        s.settimeout(timeout)
        s.sendall(f"PROXY TCP4 {CLIENT_IP} 127.0.0.1 40000 {gw_port}\r\n".encode())
        lines = [f"{method} {path} HTTP/1.1", f"Host: {req_host}", "User-Agent: cord-caddy-node-test", f"Origin: {PUBLIC_URL}"]
        lines += list(extra)
        key = None
        if ws:
            key = base64.b64encode(os.urandom(16)).decode()
            lines += ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", f"Sec-WebSocket-Key: {key}"]
        else:
            lines += ["Connection: close"]
        payload = b""
        if body is not None and chunked:
            lines += ["Transfer-Encoding: chunked"]
            payload = f"{len(body):x}\r\n".encode() + body + b"\r\n0\r\n\r\n"
        elif body is not None:
            lines += [f"Content-Length: {len(body) if declared is None else declared}"]
            payload = body
        s.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1") + payload)
        if abort_after is not None:  # клиент ушёл, не дождавшись ответа
            time.sleep(abort_after)
            s.close()
            out["elapsed"] = time.monotonic() - t0
            out["aborted"] = True
            return out
        first, headers, rest = read_head(s)
        while first.startswith("HTTP/1.1 100 "):  # Expect: 100-continue — промежуточный ответ, ждём настоящий
            s2 = rest
            first, headers, rest = read_head_from(s, s2)
        out["raw_head"] = first + "\n" + "\n".join(f"{k}: {v}" for k, v in sorted(headers) if k.lower() != "date")
        out["status"] = int(first.split(" ")[1]) if first.startswith("HTTP/") else 0
        out["headers"] = headers
        out["key"] = key
        if out["status"] == 101:
            want = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
            out["accept_ok"] = hget(headers, "Sec-WebSocket-Accept") == want
            payload = b"cord-echo"
            mask = os.urandom(4)
            s.sendall(bytes([0x81, 0x80 | len(payload)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
            opcode, data = read_frame(s, rest)
            out["echo"] = data
        elif method == "HEAD":
            pass
        else:
            length = hget(headers, "Content-Length")
            if length is not None:
                out["body"] = recv_exact(s, int(length), rest)[: int(length)]
            elif "chunked" in (hget(headers, "Transfer-Encoding") or "").lower():
                buf = rest
                while not buf.endswith(b"0\r\n\r\n"):
                    chunk = s.recv(65536)
                    if not chunk:
                        break
                    buf += chunk
                body, data = b"", buf
                while data:
                    size_line, _, data = data.partition(b"\r\n")
                    size = int(size_line, 16)
                    if size == 0:
                        break
                    body, data = body + data[:size], data[size + 2:]
                out["body"] = body
            else:
                buf = rest
                try:
                    while True:
                        chunk = s.recv(65536)
                        if not chunk:
                            break
                        buf += chunk
                except socket.timeout:
                    pass
                out["body"] = buf
        s.close()
    except Exception as exc:  # noqa: BLE001 — любая поломка — это провал случая, а не скрипта
        out["error"] = f"{type(exc).__name__}: {exc}"
    out["elapsed"] = time.monotonic() - t0
    return out


def wait_gateway():
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", gw_port), timeout=1).close()
            return
        except OSError:
            time.sleep(0.1)
    print("шлюз не поднялся", file=sys.stderr)
    sys.exit(2)


results = []
captured = {}


CORE = {"mode": {}, "requests": [], "server": None}
SFU = {"requests": [], "server": None}


def listening(role, port, handler, on):
    if on and role["server"] is None:
        role["server"] = Stub(port, handler, role)
    elif not on and role["server"] is not None:
        role["server"].stop()
        role["server"] = None


def case(name, core, sfu=True, path=None, ws=False, req_host=None, checks=(), **req):
    """core: dict поведения ядра или None (выключено). checks: (описание, функция(r, core_reqs, sfu_reqs))."""
    CORE["mode"] = core or {}
    CORE["requests"], SFU["requests"] = [], []
    listening(CORE, core_port, core_handler, core is not None)
    listening(SFU, SFU_PORT, sfu_handler, sfu)
    time.sleep(0.05)
    r = request(path or RTC_PATH, req_host or host, ws=ws, **req)
    time.sleep(0.2)
    core_reqs, sfu_reqs = list(CORE["requests"]), list(SFU["requests"])
    captured[name] = (r, core_reqs, sfu_reqs)
    failed = []
    if r["error"] and not any(desc == "ошибка клиента допустима" for desc, _ in checks):
        failed.append(f"клиент: {r['error']}")
    for desc, fn in checks:
        try:
            ok = fn(r, core_reqs, sfu_reqs)
        except Exception as exc:  # noqa: BLE001
            ok, desc = False, f"{desc} ({type(exc).__name__}: {exc})"
        if not ok:
            failed.append(desc)
    results.append((name, failed, r))


h = lambda r, n: hget(r["headers"], n)  # noqa: E731


def reached_sfu(skipped):
    checks = [
        ("ответ SFU 200 SFU-MARKER", lambda r, c, s: r["status"] == 200 and r["body"] == b"SFU-MARKER"),
        ("SFU получил запрос с токеном в адресе", lambda r, c, s: len(s) == 1 and s[0]["target"] == RTC_PATH),
        ("Access-Control-Allow-Origin продукта", lambda r, c, s: h(r, "Access-Control-Allow-Origin") == PUBLIC_URL),
    ]
    if skipped:
        checks.append(("X-Cord-Auth: skipped", lambda r, c, s: h(r, "X-Cord-Auth") == "skipped"))
    else:
        checks.append(("без X-Cord-Auth", lambda r, c, s: h(r, "X-Cord-Auth") is None))
    return checks


def ws_reached(skipped):
    checks = [
        ("101 и верный Sec-WebSocket-Accept", lambda r, c, s: r["status"] == 101 and r.get("accept_ok")),
        ("эхо кадра от SFU", lambda r, c, s: r["echo"] == b"cord-echo"),
        ("SFU получил рукопожатие с токеном в адресе", lambda r, c, s: len(s) == 1 and s[0]["target"] == RTC_PATH
         and (hget(s[0]["headers"], "Upgrade") or "").lower() == "websocket"),
        ("Access-Control-Allow-Origin продукта", lambda r, c, s: h(r, "Access-Control-Allow-Origin") == PUBLIC_URL),
    ]
    if skipped:
        checks.append(("X-Cord-Auth: skipped", lambda r, c, s: h(r, "X-Cord-Auth") == "skipped"))
    else:
        checks.append(("без X-Cord-Auth", lambda r, c, s: h(r, "X-Cord-Auth") is None))
    return checks


def refused(status):
    body = b"" if status in (204, 304) else f"core-says-{status}".encode()
    return [
        (f"клиенту {status}", lambda r, c, s: r["status"] == status),
        ("тело ядра", lambda r, c, s: r["body"] == body),
        ("SFU не тронут", lambda r, c, s: len(s) == 0),
        ("без X-Cord-Auth", lambda r, c, s: h(r, "X-Cord-Auth") is None),
    ]


def within(sec):
    return (f"ответ не позже {sec} с", lambda r, c, s: r["elapsed"] < sec)


def finish():
    """Итог случаев — по строке на случай; выход 0, если все сошлись."""
    width = max(len(name) for name, _, _ in results)
    for name, failed, r in results:
        mark = "PASS" if not failed else "FAIL"
        detail = "" if not failed else "  — " + "; ".join(failed) + f" [статус {r['status']}, {r['elapsed']:.1f} с]"
        print(f"  {mark}  {name.ljust(width)}{detail}")

    if verbose and kind != "stall":
        r, c, _ = captured["запрос к ядру как у forward_auth"]
        print("--- запрос, который получило ядро (WebSocket, ядро 200):")
        for q in c:
            print(f"  {q['method']} {q['target']}")
            for k, v in q["headers"]:
                print(f"  {k}: {v}")
        for name, (r, _, _) in captured.items():
            if name.startswith(("не /rtc", "имя RTC: не", "объект: GET", "объект: HEAD", "объект: POST")):
                print(f"--- {name}:\n  " + r["raw_head"].replace("\n", "\n  ") + f"\n  тело: {r['body'][:120]!r}")

    sys.exit(0 if all(not failed for _, failed, _ in results) else 1)


# Простой записи у медиа (ревью задачи 6 освежения, 12.12.2026; caddy#8434). С 2.11.6 Caddy рвёт ответ, запись
# которого клиенту стоит дольше `write_idle` (минута), а медиа клиент перестаёт читать законно: плеер на паузе, запасная
# дека музыки, кинозал между диапазонами. Шлюз `stall` — настоящий `infra/Caddyfile`, где только предел сервера снижен
# до 3 с (его вставляет скрипт; иначе каждый случай ждал бы больше минуты). Получатели отдают по BIG байт, клиент
# читает начало, молчит STALL_PAUSE с и дочитывает: GET медиа (`@media_get`) доходит целиком, любой другой путь, и не
# GET того же пути, шлюз рвёт — у них предел Caddy на месте. Случаи идут разом, весь шлюз — секунд десять.
BIG = 32 << 20  # столько же — файлы `/srv/assets/big.js` и `/releases/Cord-Setup.exe` шлюза `stall`
STALL_PAUSE = 8.0


def big_handler(state, conn):
    first, _, _ = read_head(conn)
    method, target, _ = first.split(" ", 2)
    state["requests"].append({"method": method, "target": target})
    if target.startswith("/internal/upload-auth"):  # пропуск ядра к tusd (`forward_auth`)
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        return
    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n"
                 + f"Content-Length: {BIG}\r\n\r\n".encode())
    chunk = b"m" * (1 << 20)
    for _ in range(BIG // len(chunk)):
        conn.sendall(chunk)


def stalled(path, method="GET"):
    """Запрос через шлюз: прочесть начало ответа, замолчать на STALL_PAUSE с, дочитать до конца или обрыва."""
    t0 = time.monotonic()
    out = {"status": 0, "length": None, "got": 0, "error": None}
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 32768)  # до connect: окно клиента маленькое
        s.settimeout(STALL_PAUSE + 30)
        s.connect(("127.0.0.1", gw_port))
        s.sendall(f"PROXY TCP4 {CLIENT_IP} 127.0.0.1 40000 {gw_port}\r\n".encode())
        lines = [f"{method} {path} HTTP/1.1", f"Host: {host}", "User-Agent: cord-caddy-node-test", "Connection: close"]
        if method != "GET":
            lines.append("Content-Length: 0")
        s.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        first, headers, rest = read_head(s)
        out["status"] = int(first.split(" ")[1]) if first.startswith("HTTP/") else 0
        length = hget(headers, "Content-Length")
        out["length"] = int(length) if length is not None else None
        out["got"] = len(rest)
        while out["got"] < 256 * 1024:
            chunk = s.recv(65536)
            if not chunk:
                break
            out["got"] += len(chunk)
        time.sleep(STALL_PAUSE)
        while True:
            chunk = s.recv(1 << 20)
            if not chunk:
                break
            out["got"] += len(chunk)
        s.close()
    except Exception as exc:  # noqa: BLE001 — обрыв шлюзом здесь — ожидаемый исход для не-медиа
        out["error"] = f"{type(exc).__name__}: {exc}"
    out["elapsed"] = time.monotonic() - t0
    return out


def stall_cases():
    room, track, key = "0f8fad5b-d9cb-469f-a165-70867728950e", "7c9e6679-7425-40de-944b-e07fc1f90ae7", "Ab_9-xyz"
    att, upload = "3f2504e0-4f89-41d3-9a0c-0305e82c3301", "0f8fad5bd9cb469fa16570867728950e"
    roles = {"ядро": {"requests": [], "server": None, "port": core_port},
             "службы": {"requests": [], "server": None, "port": 18100},
             "tusd": {"requests": [], "server": None, "port": 1080},
             "telegram": {"requests": [], "server": None, "port": 18400}}
    for state in roles.values():
        listening(state, state["port"], big_handler, True)
    time.sleep(0.05)
    whole = ("ответ дошёл целиком", lambda r, got: r["status"] == 200 and r["length"] == BIG and r["got"] == BIG
             and r["error"] is None)
    cut = ("шлюз оборвал ответ (предел Caddy)", lambda r, got: r["status"] == 200 and r["got"] < BIG)
    # (путь, метод, кому идёт запрос — None: файл шлюза, медиа ли)
    plan = [(f"/api/v1/services/rooms/{room}/music/tracks/{track}/audio?grant=g", "GET", "службы", True),
            ("/api/v1/services/cinema/fetch?u=a&e=1&s=x", "GET", "службы", True),
            (f"/api/v1/services/cinema/seg/{key}/3", "GET", "службы", True),
            (f"/api/v1/services/cinema/r/{room}/fetch?u=a&e=1&s=x", "GET", "службы", True),
            (f"/api/v1/services/cinema/r/{room}/seg/{key}/3", "GET", "службы", True),
            (f"/api/v1/attachments/{att}/content", "GET", "ядро", True),
            ("/downloads/windows/Cord-Setup.exe", "GET", None, True),
            (f"/api/v1/services/rooms/{room}/music/tracks/{track}/audio?grant=g", "POST", "службы", False),
            (f"/api/v1/attachments/{att}/content", "POST", "ядро", False),
            # tusd продукта GET не отдаёт (`-disable-download`); случай — о шлюзе: у `/uploads/*` простоя нет.
            (f"/uploads/{upload}", "GET", "tusd", False),
            ("/api/v1/services/catalog", "GET", "службы", False),
            ("/api/v1/services/cinema/playlist?u=a&e=1&s=x", "GET", "службы", False),
            (f"/api/v1/rooms/{room}", "GET", "ядро", False),
            ("/api/v1/telegram/app/place", "GET", "telegram", False),
            ("/assets/big.js", "GET", None, False)]
    outs = [None] * len(plan)

    def go(i, path, method):
        outs[i] = stalled(path, method)

    threads = [threading.Thread(target=go, args=(i, path, method)) for i, (path, method, _, _) in enumerate(plan)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    got = {role: [q["target"] for q in state["requests"]] for role, state in roles.items()}
    for (path, method, role, media), r in zip(plan, outs):
        checks = [whole if media else cut]
        if role is not None:
            checks.append((f"{role}: путь как есть", lambda r, got, path=path, role=role: path in got[role]))
        failed = []
        for desc, fn in checks:
            if not fn(r, got):
                failed.append(f"{desc} (прочитано {r['got']} из {r['length']}; {r['error'] or 'без ошибки'})")
        shown = (path.split("?")[0].replace(room, "{room}").replace(track, "{track}").replace(key, "{key}")
                 .replace(att, "{id}").replace(upload, "{id}"))
        results.append((f"простой {STALL_PAUSE:.0f} с, {'медиа' if media else 'не медиа'}: {method} {shown}", failed, r))
    for state in roles.values():
        listening(state, state["port"], big_handler, False)


wait_gateway()
if kind == "stall":
    stall_cases()
    finish()

for status in (200, 204):
    case(f"ядро {status}", {"status": status}, checks=reached_sfu(False))
for status in (302, 400, 401, 403, 404, 410, 429):
    case(f"ядро {status}", {"status": status}, checks=refused(status)
         + ([("Location ядра", lambda r, c, s: h(r, "Location") == "https://elsewhere.test/")] if status == 302 else []))
# Ответ ядра ведёт к SFU без пропуска только как явное «проверка не состоялась»: 503 и X-Cord-Core: unavailable
# (05.12.2026, правка 3). Прочие 5xx — ответ, а значит отказ: клиенту как есть, SFU не тронут.
UNAVAILABLE = {"status": 503, "headers": ["X-Cord-Core: unavailable"]}
for status in (500, 502, 503, 504):
    case(f"ядро {status}", {"status": status}, checks=refused(status))
case("ядро 503 + X-Cord-Core: unavailable", UNAVAILABLE, checks=reached_sfu(True))
case("ядро 500 + X-Cord-Core: unavailable", {"status": 500, "headers": ["X-Cord-Core: unavailable"]},
     checks=refused(500))
case("ядро 503 + X-Cord-Core: другое", {"status": 503, "headers": ["X-Cord-Core: busy"]}, checks=refused(503))
case("X-Cord-Core: unavailable в запросе, ядро 403", {"status": 403},
     extra=["X-Cord-Core: unavailable"], checks=refused(403))
case("X-Cord-Core: unavailable в запросе, ядро 503", {"status": 503},
     extra=["X-Cord-Core: unavailable"], checks=refused(503))
case("ядро выключено", None, checks=reached_sfu(True) + [within(3)])
case("ядро рвёт соединение", {"reset": True}, checks=reached_sfu(True) + [within(3)])
case("ядро молчит 5 с", {"silent": True}, checks=reached_sfu(True) + [within(3)])
case("ядро 403 через 1,5 с", {"status": 403, "delay": 1.5}, checks=refused(403))
case("SFU выключен, ядро 200", {"status": 200}, sfu=False, checks=[
    ("клиенту 5xx", lambda r, c, s: 500 <= r["status"] < 600),
    ("ядро спрошено один раз", lambda r, c, s: len(c) == 1),
    ("без X-Cord-Auth", lambda r, c, s: h(r, "X-Cord-Auth") is None),
    within(3),
])
case("SFU и ядро выключены", None, sfu=False, checks=[
    ("клиенту 5xx", lambda r, c, s: 500 <= r["status"] < 600),
    within(3),
])


# Запрос к ядру несёт только нужное ему (05.12.2026, правка 3): этих заголовков клиента там нет никогда.
STRIPPED = ("content-type", "content-length", "content-encoding", "transfer-encoding", "expect", "upgrade",
            "connection", "http2-settings", "cookie", "range", "accept", "accept-encoding", "accept-language",
            "x-service-secret", "x-cord-actor")
STRIPPED_PREFIX = ("sec-websocket-", "if-")


def stripped_present(hs):
    return [k for k, _ in hs if k.lower() in STRIPPED or k.lower().startswith(STRIPPED_PREFIX)]


def core_request_ok(r, c, s):
    if len(c) != 1:
        return False
    q = c[0]
    hs = q["headers"]
    want = {
        "X-Internal-Secret": secret, "X-Real-IP": CLIENT_IP, "X-Media-Token": TOKEN, "X-Media-Node": node,
        "X-Forwarded-Method": "GET", "Origin": PUBLIC_URL,
    }
    for name, value in want.items():
        if hget(hs, name) != value:
            raise AssertionError(f"{name}={hget(hs, name)!r}")
    if q["method"] != "GET" or q["target"] != "/internal/signaling-auth":
        raise AssertionError(f"{q['method']} {q['target']}")
    if hget(hs, "X-Forwarded-Uri") is not None:
        raise AssertionError("X-Forwarded-Uri")
    extra = stripped_present(hs)
    if extra:
        raise AssertionError(f"лишние заголовки: {extra}")
    leaks = [k for k, v in hs if TOKEN in v and k.lower() != "x-media-token"]
    if leaks or TOKEN in q["target"]:
        raise AssertionError(f"токен в {leaks or 'адресе'}")
    return True


case("запрос к ядру как у forward_auth", {"status": 200}, ws=True, checks=[
    ("метод, путь, заголовки; токен только в X-Media-Token", core_request_ok)] + ws_reached(False))
case("WebSocket, ядро 200", {"status": 200}, ws=True, checks=ws_reached(False))
case("WebSocket, ядро 403", {"status": 403}, ws=True, checks=refused(403))
for status in (500, 502, 503, 504):
    case(f"WebSocket, ядро {status}", {"status": status}, ws=True, checks=refused(status))
case("WebSocket, ядро 503 + X-Cord-Core: unavailable", UNAVAILABLE, ws=True, checks=ws_reached(True))
case("WebSocket, X-Cord-Core в запросе, ядро 503", {"status": 503}, ws=True,
     extra=["X-Cord-Core: unavailable"], checks=refused(503))
case("WebSocket, ядро выключено", None, ws=True, checks=ws_reached(True) + [within(3)])
case("WebSocket, ядро молчит", {"silent": True}, ws=True, checks=ws_reached(True) + [within(3)])

not_core = ("ядро не спрошено", lambda r, c, s: len(c) == 0)
not_sfu = ("SFU не тронут", lambda r, c, s: len(s) == 0)
if kind == "node":
    case("не /rtc: /api/v1/ping", None, path="/api/v1/ping", checks=[
        ("200 и узел в теле", lambda r, c, s: r["status"] == 200 and f'"node":"{node}"'.encode() in r["body"]),
        ("Access-Control-Allow-Origin *", lambda r, c, s: h(r, "Access-Control-Allow-Origin") == "*"),
        ("Cache-Control no-store", lambda r, c, s: h(r, "Cache-Control") == "no-store"),
        not_sfu,
    ])
    case("не /rtc: редирект", {"status": 200}, path="/room/abc?x=1", checks=[
        ("302 на адрес продукта", lambda r, c, s: r["status"] == 302 and h(r, "Location") == f"{PUBLIC_URL}/room/abc?x=1"),
        not_core, not_sfu,
    ])

    # Объект для замера пути (12.12.2026, russian-entry-msk §3): пинг слишком мал — DPI замораживает соединение после
    # ≈ 16 КБ, — поэтому узел отдаёт 262144 случайных байта. Отдаёт сам шлюз из тома `./probe` (`/srv/probe/blob.bin`),
    # без ядра и SFU, без кэша, любому origin. Только точный путь и только чтение.
    BLOB_LEN = 262144
    with open("/probe/blob.bin", "rb") as f:
        BLOB = f.read()
    assert len(BLOB) == BLOB_LEN, len(BLOB)
    blob_headers = [
        (f"Content-Length {BLOB_LEN}", lambda r, c, s: h(r, "Content-Length") == str(BLOB_LEN)),
        ("Content-Type application/octet-stream", lambda r, c, s: h(r, "Content-Type") == "application/octet-stream"),
        ("Cache-Control no-store", lambda r, c, s: h(r, "Cache-Control") == "no-store"),
        ("Access-Control-Allow-Origin *", lambda r, c, s: h(r, "Access-Control-Allow-Origin") == "*"),
        not_core, not_sfu,
    ]
    no_blob = ("файла в ответе нет", lambda r, c, s: h(r, "Content-Length") != str(BLOB_LEN)
               and BLOB[:4096] not in r["body"])
    case("объект: GET /api/v1/blob", {"status": 200}, path="/api/v1/blob", checks=[
        ("200 и файл узла целиком", lambda r, c, s: r["status"] == 200 and r["body"] == BLOB)] + blob_headers)
    case("объект: GET /api/v1/blob?t=1", {"status": 200}, path="/api/v1/blob?t=1", checks=[
        ("200 и файл узла целиком", lambda r, c, s: r["status"] == 200 and r["body"] == BLOB)] + blob_headers)
    case("объект: HEAD /api/v1/blob", {"status": 200}, path="/api/v1/blob", method="HEAD", checks=[
        ("200", lambda r, c, s: r["status"] == 200)] + blob_headers)
    for method, body in (("POST", b"hello"), ("POST", None), ("PUT", b"hello"), ("DELETE", None)):
        case(f"объект: {method}{' с телом' if body else ''} — не отдаёт", {"status": 200}, path="/api/v1/blob",
             method=method, body=body, checks=[
                 ("405", lambda r, c, s: r["status"] == 405), no_blob, not_core, not_sfu])
    for odd in ("/api/v1/blob/x", "/api/v1/blob/../x", "/api/v1/blob/%2e%2e/x", "/api/v1/blob/..", "/api/v1/blob/",
                "/api/v1/blobx", "/api/v1/blob.bin", "/blob.bin", "/probe/blob.bin", "/srv/probe/blob.bin"):
        case(f"объект: {odd} — не отдаёт", {"status": 200}, path=odd, checks=[
            ("302 на адрес продукта", lambda r, c, s: r["status"] == 302 and h(r, "Location").startswith(PUBLIC_URL + "/")),
            no_blob, not_core, not_sfu])
else:
    case("не /rtc: /api при выключенном ядре", None, path="/api/v1/x", checks=[
        ("502 без тела", lambda r, c, s: r["status"] == 502 and r["body"] == b""),
        ("без X-Cord-Auth", lambda r, c, s: h(r, "X-Cord-Auth") is None),
        not_sfu,
    ])
    case("не /rtc: /api, ядро 503", {"status": 503}, path="/api/v1/x", checks=[
        ("503 и тело ядра", lambda r, c, s: r["status"] == 503 and r["body"] == b"core-says-503"),
        not_sfu,
    ])
    case("не /rtc: /uploads при выключенном ядре", None, path="/uploads/x", checks=[
        ("502 без тела", lambda r, c, s: r["status"] == 502 and r["body"] == b""),
        not_sfu,
    ])
    case("не /rtc: /uploads, ядро 503", {"status": 503}, path="/uploads/x", checks=[
        ("503 и тело ядра", lambda r, c, s: r["status"] == 503 and r["body"] == b"core-says-503"),
        not_sfu,
    ])
    case("имя RTC: WebSocket, ядро 200", {"status": 200}, ws=True, req_host=rtc_host, checks=ws_reached(False))
    case("имя RTC: WebSocket, ядро выключено", None, ws=True, req_host=rtc_host, checks=ws_reached(True))
    case("имя RTC: ядро 403", {"status": 403}, req_host=rtc_host, checks=refused(403))
    case("имя RTC: не /rtc", None, path="/x", req_host=rtc_host, checks=[
        ("404 без тела", lambda r, c, s: r["status"] == 404 and r["body"] == b""), not_sfu])
    # Замер узла управления — по прямому имени (12.12.2026, russian-entry-msk §5): `probeUrl` узла управления —
    # `https://<RTC_HOST>`, и шлюз на этом имени отвечает на пинг сам, как шлюз узла: тем же телом и заголовками, без
    # ядра и SFU (ядро включено и ответило бы 200 — видно, что его не спросили). Остальное на имени RTC — как прежде.
    def ping_body(r):
        body = json.loads(r["body"])
        return body.get("node") == node and isinstance(body.get("serverTime"), int)

    case("имя RTC: /api/v1/ping", {"status": 200}, path="/api/v1/ping", req_host=rtc_host, checks=[
        ("200", lambda r, c, s: r["status"] == 200),
        ("JSON с узлом и часами", lambda r, c, s: ping_body(r)),
        ("Content-Type application/json", lambda r, c, s: h(r, "Content-Type") == "application/json"),
        ("Access-Control-Allow-Origin *", lambda r, c, s: h(r, "Access-Control-Allow-Origin") == "*"),
        ("Cache-Control no-store", lambda r, c, s: h(r, "Cache-Control") == "no-store"),
        not_core, not_sfu,
    ])
    case("имя RTC: /api/v1/ping при выключенном ядре", None, path="/api/v1/ping", req_host=rtc_host, checks=[
        ("200 и узел в теле", lambda r, c, s: r["status"] == 200 and ping_body(r)), not_sfu])
    for odd in ("/", "/api/v1/ping/x", "/api/v1/pingx", "/api/v1/blob", "/api/v1/capabilities"):
        case(f"имя RTC: не /rtc {odd}", {"status": 200}, path=odd, req_host=rtc_host, checks=[
            ("404 без тела", lambda r, c, s: r["status"] == 404 and r["body"] == b""), not_core, not_sfu])

    # Служба Telegram (шаг 3, `@telegram_api`): `/api/v1/telegram/*` — к службе на 127.0.0.1:18400, а не к ядру. Шлюз
    # ставит свой секрет и настоящий адрес (служба верит X-Real-IP только с ним), срезает ключ службы и актора;
    # тело — не больше 64 КиБ. Заглушка службы дочитывает тело — так виден и обрыв на пределе.
    #
    # Срок тела — у службы, а не у шлюза (шаг 3.1, Ruling 10): `request_body read_timeout` Caddy ставит срок на всё
    # соединение клиента и рвёт POST без тела с долгим ответом и следующие запросы на нём же. Заглушка держит срок
    # службы (`newServer`: ReadTimeout 10 с): запрос целиком — за 10 с от начала. Тело к сроку не дошло — как у службы:
    # обработчик (`decodeBody` входа и создания) получает ошибку чтения и отвечает `400 INVALID_REQUEST`, Go закрывает
    # соединение. На ответ срок не действует (Go снимает срок чтения, когда тело прочитано), и `?slow=N` отвечает через
    # N с.
    SERVICE_READ_TIMEOUT = 10.0
    TELEGRAM = {"requests": [], "server": None}
    TELEGRAM_BIG = ('{"roomId":"r","snapshot":{"participants":[' +
                    ",".join(f'{{"id":"p{i}","name":"Участник {i}","status":"CONNECTED"}}' for i in range(60)) +
                    ']}}').encode()

    # Картинка Telegram со своего домена (шаг 4а): служба отдаёт байты из своей базы со своим кэшем (только браузер,
    # 7 суток) и своей защитой.
    # 4 КиБ, которые сжались бы в разы, — чтобы было видно, что шлюз картинку не сжимает.
    TELEGRAM_PICTURE = b"\xff\xd8\xff\xe0" + bytes(range(256)) * 16
    TELEGRAM_PICTURE_HEADERS = [("Cache-Control", "private, max-age=604800, immutable"),
                                ("X-Content-Type-Options", "nosniff"),
                                ("Content-Security-Policy", "default-src 'none'; sandbox"),
                                ("Cross-Origin-Resource-Policy", "same-origin")]

    # Cookie входа на сайте (шаг 6), как их ставит служба: сессия устройства и якорь попытки — обе `__Host-` на пути
    # `/`, `HttpOnly; Secure; SameSite=Lax`, без `Domain`.
    TELEGRAM_SESSION_COOKIE = "__Host-cord-tg=" + "s" * 43 + "; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax"
    TELEGRAM_LOGIN_COOKIE = "__Host-cord-tg-login=" + "a" * 43 + "; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax"
    TELEGRAM_LOGIN_DROPPED = "__Host-cord-tg-login=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"

    def telegram_handler(state, conn):
        deadline = time.monotonic() + SERVICE_READ_TIMEOUT
        conn.settimeout(SERVICE_READ_TIMEOUT)
        first, headers, rest = read_head(conn)
        method, target, _ = first.split(" ", 2)
        body, complete = b"", True
        if (hget(headers, "Transfer-Encoding") or "").lower() == "chunked":
            while not rest.endswith(b"0\r\n\r\n"):
                chunk = conn.recv(65536)
                if not chunk:
                    break
                rest += chunk
            data = rest
            while data:
                size_line, _, data = data.partition(b"\r\n")
                size = int(size_line, 16)
                if size == 0:
                    break
                body, data = body + data[:size], data[size + 2:]
        elif hget(headers, "Content-Length"):
            length = int(hget(headers, "Content-Length"))
            body = rest
            expired = False
            try:
                while len(body) < length:  # обрыв или срок посреди тела — запрос записан с тем, что дошло
                    conn.settimeout(max(0.001, deadline - time.monotonic()))
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    body += chunk
            except socket.timeout:
                expired = True
            body, complete = body[:length], len(body) >= length
        state["requests"].append({"method": method, "target": target, "headers": headers, "body": len(body),
                                  "data": body})
        if not complete:
            if expired:
                refusal = b'{"code":"INVALID_REQUEST"}'
                conn.sendall(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/problem+json\r\n"
                             + f"Connection: close\r\nContent-Length: {len(refusal)}\r\n\r\n".encode() + refusal)
            return
        conn.settimeout(None)
        if "?slow=" in target:  # долгий ответ службы (вход: ядро до 30 с)
            time.sleep(float(target.split("?slow=", 1)[1]))
        payload, kind, more, status = b"telegram-says-200", "text/plain", "", "200 OK"
        if target.endswith("?big=1"):  # ответ со снимком встречи — JSON в несколько КиБ
            payload, kind = TELEGRAM_BIG, "application/json"
        if target.startswith("/api/v1/telegram/media/"):  # картинка: заголовки — как у службы (`internal/api/media.go`)
            payload, kind = TELEGRAM_PICTURE, "image/jpeg"
            more = "".join(f"{name}: {value}\r\n" for name, value in TELEGRAM_PICTURE_HEADERS)
        # Вход на сайте (шаг 6, `internal/api/web.go`): ответы `web/*` — без кэша и с cookie службы. Возврат от Telegram
        # — переход `303` на главную с итогом, cookie сессии и стёртой cookie попытки; начало входа — cookie попытки;
        # прочие (заход с продлением, выход) — cookie сессии.
        if target.startswith("/api/v1/telegram/web/callback"):
            payload, status = b"", "303 See Other"
            more = ("Location: https://cord.online/?tg=ok\r\nCache-Control: no-store\r\n"
                    "Referrer-Policy: no-referrer\r\n"
                    + "".join(f"Set-Cookie: {cookie}\r\n" for cookie in (TELEGRAM_SESSION_COOKIE, TELEGRAM_LOGIN_DROPPED)))
        elif target.startswith("/api/v1/telegram/web/login"):
            more = f"Cache-Control: no-store\r\nSet-Cookie: {TELEGRAM_LOGIN_COOKIE}\r\n"
        elif target.startswith("/api/v1/telegram/web/"):
            more = f"Cache-Control: no-store\r\nSet-Cookie: {TELEGRAM_SESSION_COOKIE}\r\n"
        conn.sendall(f"HTTP/1.1 {status}\r\nContent-Type: {kind}\r\n{more}Connection: close\r\n".encode()
                     + f"Content-Length: {len(payload)}\r\n\r\n".encode() + (b"" if method == "HEAD" else payload))

    def telegram_case(name, path, checks, **req):
        """Как case, но проверкам — запросы службы Telegram и ядра (ядро здорово, 200)."""
        CORE["mode"], CORE["requests"], TELEGRAM["requests"] = {"status": 200}, [], []
        listening(CORE, core_port, core_handler, True)
        listening(TELEGRAM, 18400, telegram_handler, True)
        time.sleep(0.05)
        r = request(path, host, **req)
        time.sleep(0.2)
        tg, core_reqs = list(TELEGRAM["requests"]), list(CORE["requests"])
        failed = [f"клиент: {r['error']}"] if r["error"] and not any(
            desc == "ошибка клиента допустима" for desc, _ in checks) else []
        for desc, fn in checks:
            try:
                ok = fn(r, tg, core_reqs)
            except Exception as exc:  # noqa: BLE001
                ok, desc = False, f"{desc} ({type(exc).__name__}: {exc})"
            if not ok:
                failed.append(desc)
        results.append((name, failed, r))

    def telegram_got(tg, name):
        return hget(tg[0]["headers"], name) if len(tg) == 1 else "<не спрошена>"

    forged_tg = ["X-Internal-Secret: forged-secret", "X-Real-IP: 198.51.100.9", "X-Forwarded-For: 198.51.100.9",
                 "X-Service-Secret: forged", "X-Cord-Actor: tg:forgedforged", "Authorization: tma query_id=1",
                 "X-Cord-Client: telegram", "X-Cord-Caps: e2ee1", "Content-Type: application/json"]
    telegram_case("telegram: к службе, заголовки шлюза", "/api/v1/telegram/app/session", method="POST",
                  body=b"{}", extra=forged_tg, checks=[
        ("ответ службы 200", lambda r, tg, c: r["status"] == 200 and r["body"] == b"telegram-says-200"),
        ("служба спрошена один раз, путь как есть", lambda r, tg, c: len(tg) == 1 and tg[0]["method"] == "POST"
         and tg[0]["target"] == "/api/v1/telegram/app/session"),
        ("ядро не спрошено", lambda r, tg, c: len(c) == 0),
        ("X-Internal-Secret — секрет шлюза", lambda r, tg, c: telegram_got(tg, "X-Internal-Secret") == secret),
        ("X-Real-IP — настоящий адрес", lambda r, tg, c: telegram_got(tg, "X-Real-IP") == CLIENT_IP),
        ("X-Service-Secret срезан", lambda r, tg, c: telegram_got(tg, "X-Service-Secret") is None),
        ("X-Cord-Actor срезан", lambda r, tg, c: telegram_got(tg, "X-Cord-Actor") is None),
        ("Authorization как есть", lambda r, tg, c: telegram_got(tg, "Authorization") == "tma query_id=1"),
        ("X-Cord-Client как есть", lambda r, tg, c: telegram_got(tg, "X-Cord-Client") == "telegram"),
        ("X-Cord-Caps как есть", lambda r, tg, c: telegram_got(tg, "X-Cord-Caps") == "e2ee1"),
        ("тело дошло", lambda r, tg, c: len(tg) == 1 and tg[0]["body"] == 2),
    ])
    telegram_case("telegram: тело 64 КиБ проходит", "/api/v1/telegram/app/enter", method="POST",
                  body=b"x" * (64 * 1024), checks=[
        ("ответ службы 200", lambda r, tg, c: r["status"] == 200 and r["body"] == b"telegram-says-200"),
        ("тело дошло целиком", lambda r, tg, c: len(tg) == 1 and tg[0]["body"] == 64 * 1024),
    ])
    for chunked in (False, True):
        telegram_case(f"telegram: тело больше 64 КиБ{', chunked' if chunked else ''} — 413",
                      "/api/v1/telegram/app/enter", method="POST", body=b"x" * (64 * 1024 + 1), chunked=chunked,
                      checks=[
            ("клиенту 413", lambda r, tg, c: r["status"] == 413),
            ("служба не получила тело целиком", lambda r, tg, c: all(q["body"] <= 64 * 1024 for q in tg)),
        ])
    # Тело не дошло (шаг 3.1, аудит SEC-004): клиент обещал 1 КиБ, прислал 10 байт и молчит. Шлюз тело стримит, служба
    # по своему сроку (10 с) рвёт запрос, не получив тела целиком, — клиенту отказ службы (400), не 200, не позже 13 с,
    # а не ожидание без конца.
    telegram_case("telegram: тело не дошло — служба рвёт по сроку, клиенту не 200", "/api/v1/telegram/app/enter",
                  method="POST", body=b"x" * 10, declared=1024, timeout=20.0, checks=[
        ("клиенту отказ службы (400), не 200", lambda r, tg, c: r["status"] == 400
         and r["body"] == b'{"code":"INVALID_REQUEST"}'),
        ("за 9–13 с — срок службы", lambda r, tg, c: 9.0 <= r["elapsed"] <= 13.0),
        ("служба не получила тело целиком", lambda r, tg, c: len(tg) == 1 and tg[0]["body"] < 1024),
        ("ядро не спрошено", lambda r, tg, c: len(c) == 0),
    ])

    # POST без тела (`app/session`, `app/place` — `Content-Length: 0`), служба отвечает через 11 с — дольше срока тела:
    # клиент получает ответ службы; затем второй запрос на том же соединении клиента (keep-alive браузера — edge идёт
    # L4, соединение одно) доходит до службы. С `read_timeout` у шлюза первый получал пустой 200 на 10 с, второй —
    # пустой 200 сразу, мимо службы.
    def read_response(s, buf):
        first, headers, rest = read_head_from(s, buf)
        out = {"status": int(first.split(" ")[1]) if first.startswith("HTTP/") else 0, "headers": headers,
               "body": b"", "error": None}
        length = hget(headers, "Content-Length")
        if length is not None:
            data = recv_exact(s, int(length), rest)
            return out | {"body": data[:int(length)]}, data[int(length):]
        if "chunked" in (hget(headers, "Transfer-Encoding") or "").lower():
            data, body = rest, b""
            while True:
                while b"\r\n" not in data:
                    data = recv_exact(s, len(data) + 1, data)
                size_line, _, data = data.partition(b"\r\n")
                size = int(size_line, 16)
                data = recv_exact(s, size + 2, data)
                if size == 0:
                    return out | {"body": body}, data[2:]
                body, data = body + data[:size], data[size + 2:]
        return out, rest

    def keepalive_cases():
        CORE["mode"], CORE["requests"], TELEGRAM["requests"] = {"status": 200}, [], []
        listening(CORE, core_port, core_handler, True)
        listening(TELEGRAM, 18400, telegram_handler, True)
        time.sleep(0.05)
        answers = []
        try:
            s = socket.create_connection(("127.0.0.1", gw_port), timeout=25)
            s.settimeout(25)
            s.sendall(f"PROXY TCP4 {CLIENT_IP} 127.0.0.1 40000 {gw_port}\r\n".encode())
            buf = b""
            for path in ("/api/v1/telegram/app/session?slow=11", "/api/v1/telegram/app/place"):
                t0 = time.monotonic()
                s.sendall((f"POST {path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: cord-caddy-node-test\r\n"
                           f"Origin: {PUBLIC_URL}\r\nAuthorization: Session x\r\nContent-Length: 0\r\n\r\n").encode())
                r, buf = read_response(s, buf)
                answers.append(r | {"elapsed": time.monotonic() - t0})
            s.close()
        except Exception as exc:  # noqa: BLE001
            answers.append({"status": 0, "headers": [], "body": b"", "elapsed": 0.0,
                            "error": f"{type(exc).__name__}: {exc}"})
        time.sleep(0.2)
        tg = list(TELEGRAM["requests"])
        first = answers[0]
        second = answers[1] if len(answers) > 1 else answers[0]
        for name, r, checks in (
            ("telegram: POST без тела, служба отвечает через 11 с — ответ службы", first, [
                ("ответ службы 200", lambda r: r["status"] == 200 and r["body"] == b"telegram-says-200"),
                ("не раньше 11 с — ответ, а не срок шлюза", lambda r: r["elapsed"] >= 10.9),
                ("служба получила запрос", lambda r: len(tg) >= 1
                 and tg[0]["target"] == "/api/v1/telegram/app/session?slow=11"),
            ]),
            ("telegram: следующий запрос на том же соединении — до службы", second, [
                ("ответ службы 200", lambda r: r["status"] == 200 and r["body"] == b"telegram-says-200"),
                ("служба получила второй запрос", lambda r: len(tg) == 2
                 and tg[1]["target"] == "/api/v1/telegram/app/place"),
            ])):
            failed = [f"клиент: {r['error']}"] if r.get("error") else []
            for desc, fn in checks:
                try:
                    ok = fn(r)
                except Exception as exc:  # noqa: BLE001
                    ok, desc = False, f"{desc} ({type(exc).__name__}: {exc})"
                if not ok:
                    failed.append(desc)
            results.append((name, failed, r))

    keepalive_cases()
    # Ответ службы со снимком встречи (`Admission` входа) — JSON в несколько КиБ: шлюз сжимает его, как ответы ядра
    # (`@api`), если клиент умеет; не умеет — отдаёт как есть.
    def gunzip(r):
        return gzip.decompress(r["body"]) if hget(r["headers"], "Content-Encoding") == "gzip" else None
    telegram_case("telegram: ответ службы сжат", "/api/v1/telegram/app/enter?big=1", method="POST", body=b"{}",
                  extra=["Accept-Encoding: gzip"], checks=[
        ("клиенту 200", lambda r, tg, c: r["status"] == 200),
        ("Content-Encoding: gzip", lambda r, tg, c: hget(r["headers"], "Content-Encoding") == "gzip"),
        ("после распаковки — ответ службы", lambda r, tg, c: gunzip(r) == TELEGRAM_BIG),
        ("сжатый меньше исходного", lambda r, tg, c: len(r["body"]) < len(TELEGRAM_BIG)),
    ])
    telegram_case("telegram: без Accept-Encoding — как есть", "/api/v1/telegram/app/enter?big=1", method="POST",
                  body=b"{}", checks=[
        ("клиенту 200 и ответ службы как есть", lambda r, tg, c: r["status"] == 200 and r["body"] == TELEGRAM_BIG),
        ("без Content-Encoding", lambda r, tg, c: hget(r["headers"], "Content-Encoding") is None),
    ])
    # Картинка (шаг 4а, `GET /api/v1/telegram/media/<ключ>`): браузер берёт её обычным `<img>`, без опознания. Шлюз
    # ведёт запрос к службе и отдаёт её ответ как есть: тип и кэш — службы, а сжимать картинку нечем и незачем
    # (JPEG, PNG и WebP уже сжаты; `encode` их типы не трогает). Защита службы доходит до браузера: её политика
    # (`default-src 'none'; sandbox`) идёт вторым заголовком рядом с политикой сайта — браузер исполняет обе, то есть
    # строжайшую.
    picture = "/api/v1/telegram/media/AAAAAAAAAAAAAAAAAAAAAA"
    telegram_case("telegram: картинка — к службе, тип и кэш как у службы, без Content-Encoding", picture,
                  extra=["Accept-Encoding: zstd, gzip"], checks=[
        ("клиенту 200 и байты службы как есть", lambda r, tg, c: r["status"] == 200
         and r["body"] == TELEGRAM_PICTURE),
        ("служба спрошена один раз, GET, путь как есть", lambda r, tg, c: len(tg) == 1 and tg[0]["method"] == "GET"
         and tg[0]["target"] == picture),
        ("ядро не спрошено", lambda r, tg, c: len(c) == 0),
        ("Content-Type службы", lambda r, tg, c: hget(r["headers"], "Content-Type") == "image/jpeg"),
        ("Cache-Control службы", lambda r, tg, c: hget(r["headers"], "Cache-Control")
         == "private, max-age=604800, immutable"),
        ("без Content-Encoding", lambda r, tg, c: hget(r["headers"], "Content-Encoding") is None),
        ("Content-Length — длина картинки", lambda r, tg, c: hget(r["headers"], "Content-Length")
         == str(len(TELEGRAM_PICTURE))),
        ("политика службы дошла", lambda r, tg, c: "default-src 'none'; sandbox" in [
            v for k, v in r["headers"] if k.lower() == "content-security-policy"]),
        ("Cross-Origin-Resource-Policy службы", lambda r, tg, c: hget(r["headers"], "Cross-Origin-Resource-Policy")
         == "same-origin"),
        ("nosniff", lambda r, tg, c: "nosniff" in (hget(r["headers"], "X-Content-Type-Options") or "")),
        ("X-Internal-Secret — секрет шлюза", lambda r, tg, c: telegram_got(tg, "X-Internal-Secret") == secret),
        ("X-Real-IP — настоящий адрес", lambda r, tg, c: telegram_got(tg, "X-Real-IP") == CLIENT_IP),
    ])
    telegram_case("telegram: HEAD картинки — к службе, без тела", picture, method="HEAD", checks=[
        ("клиенту 200 без тела", lambda r, tg, c: r["status"] == 200 and r["body"] == b""),
        ("служба спрошена один раз, HEAD", lambda r, tg, c: len(tg) == 1 and tg[0]["method"] == "HEAD"
         and tg[0]["target"] == picture),
        ("Content-Type и длина — службы", lambda r, tg, c: hget(r["headers"], "Content-Type") == "image/jpeg"
         and hget(r["headers"], "Content-Length") == str(len(TELEGRAM_PICTURE))),
    ])
    # Хаб Mini App (шаг 5, итоговая проверка): `GET app/hub`, `GET` / `PATCH` / `DELETE app/me` — к службе как есть.
    # Шлюз ведёт `/api/v1/telegram/*` по пути, а не по методу: метод, путь, тело и сессия доходят без правок, заголовки
    # шлюза — как у `app/session` (свой секрет и настоящий адрес, ключ службы и актор срезаны).
    hub_tg = [line for line in forged_tg if not line.startswith("Authorization:")] + [
        "Authorization: Session hub-session-token"]
    for verb, path, payload in (("GET", "/api/v1/telegram/app/hub", None),
                                ("GET", "/api/v1/telegram/app/me", None),
                                ("PATCH", "/api/v1/telegram/app/me", b'{"invisible":true,"avatar":null}'),
                                ("DELETE", "/api/v1/telegram/app/me", None)):
        telegram_case(f"telegram: {verb} {path.removeprefix('/api/v1/telegram/')} — к службе как есть", path,
                      method=verb, body=payload, extra=hub_tg, checks=[
            ("ответ службы 200", lambda r, tg, c: r["status"] == 200 and r["body"] == b"telegram-says-200"),
            ("служба спрошена один раз, метод и путь как есть", lambda r, tg, c, verb=verb, path=path: len(tg) == 1
             and tg[0]["method"] == verb and tg[0]["target"] == path),
            ("тело как есть", lambda r, tg, c, payload=payload: len(tg) == 1 and tg[0]["data"] == (payload or b"")),
            ("ядро не спрошено", lambda r, tg, c: len(c) == 0),
            ("X-Internal-Secret — секрет шлюза", lambda r, tg, c: telegram_got(tg, "X-Internal-Secret") == secret),
            ("X-Real-IP — настоящий адрес", lambda r, tg, c: telegram_got(tg, "X-Real-IP") == CLIENT_IP),
            ("X-Service-Secret срезан", lambda r, tg, c: telegram_got(tg, "X-Service-Secret") is None),
            ("X-Cord-Actor срезан", lambda r, tg, c: telegram_got(tg, "X-Cord-Actor") is None),
            ("Authorization как есть", lambda r, tg, c: telegram_got(tg, "Authorization")
             == "Session hub-session-token"),
            ("Content-Type как есть", lambda r, tg, c: telegram_got(tg, "Content-Type") == "application/json"),
        ])
    # Привязка существующей встречи (шаг 4б, итоговая проверка волны 1): каталог и панель «Подключить Telegram» в Cord
    # (`GET catalog` без опознания; `GET rooms/<uuid>`, `POST rooms/<uuid>/codes`, `DELETE rooms/<uuid>/code` —
    # пропуском комнаты `Bearer`) и «Темы» листа «Встреча беседы» в Mini App (`GET` / `POST app/topics` — сессией).
    # Гостевые пропуски (шаг 4б, волна 2; итоговая проверка волны, I-4): двери гостя `POST passes/look` и `POST
    # passes/enter` — единственные двери службы без опознания, их пределы держатся на настоящем `X-Real-IP` от шлюза, а
    # пропуск и ключ гостя — только в теле; выдача, список и отзыв пропусков (`POST`, `GET app/passes`, `DELETE
    # app/passes/<номер>`) — сессией Mini App.
    # Тот же маршрут `@telegram_api`: к службе как есть — метод, путь, тело, опознание; ядро не спрошено (номер встречи
    # в пути не уводит к его `/api/v1/rooms/…`); заголовки шлюза — как у прочих ручек службы.
    panel_room = "16fd2706-8baf-433b-82eb-8c7fada847da"
    panel_tg = [line for line in forged_tg if not line.startswith("Authorization:")] + [
        f"Authorization: Bearer {panel_room}.room-pass-test"]
    anonymous_tg = [line for line in forged_tg if not line.startswith("Authorization:")]
    guest_pass, guest_key = "GsTpAsSgStPaSsGsTpAsS1", "k" * 43
    for verb, path, payload, extra, auth in (
            ("GET", "/api/v1/telegram/catalog", None, anonymous_tg, None),
            ("GET", f"/api/v1/telegram/rooms/{panel_room}", None, panel_tg, f"Bearer {panel_room}.room-pass-test"),
            ("POST", f"/api/v1/telegram/rooms/{panel_room}/codes", None, panel_tg,
             f"Bearer {panel_room}.room-pass-test"),
            ("DELETE", f"/api/v1/telegram/rooms/{panel_room}/code", None, panel_tg,
             f"Bearer {panel_room}.room-pass-test"),
            ("GET", "/api/v1/telegram/app/topics", None, hub_tg, "Session hub-session-token"),
            ("POST", "/api/v1/telegram/app/topics", '{"name":"Юг"}'.encode(), hub_tg, "Session hub-session-token"),
            ("POST", "/api/v1/telegram/passes/look", f'{{"pass":"{guest_pass}"}}'.encode(), anonymous_tg, None),
            ("POST", "/api/v1/telegram/passes/enter",
             f'{{"pass":"{guest_pass}","name":"Ольга","key":"{guest_key}"}}'.encode(), anonymous_tg, None),
            ("GET", "/api/v1/telegram/app/passes", None, hub_tg, "Session hub-session-token"),
            ("POST", "/api/v1/telegram/app/passes", b"{}", hub_tg, "Session hub-session-token"),
            ("DELETE", "/api/v1/telegram/app/passes/AbCdEfGhIjKl_-12", None, hub_tg, "Session hub-session-token")):
        telegram_case(f"telegram: {verb} {path.removeprefix('/api/v1/telegram/')} — к службе как есть", path,
                      method=verb, body=payload, extra=extra, checks=[
            ("ответ службы 200", lambda r, tg, c: r["status"] == 200 and r["body"] == b"telegram-says-200"),
            ("служба спрошена один раз, метод и путь как есть", lambda r, tg, c, verb=verb, path=path: len(tg) == 1
             and tg[0]["method"] == verb and tg[0]["target"] == path),
            ("тело как есть", lambda r, tg, c, payload=payload: len(tg) == 1 and tg[0]["data"] == (payload or b"")),
            ("ядро не спрошено", lambda r, tg, c: len(c) == 0),
            ("X-Internal-Secret — секрет шлюза", lambda r, tg, c: telegram_got(tg, "X-Internal-Secret") == secret),
            ("X-Real-IP — настоящий адрес", lambda r, tg, c: telegram_got(tg, "X-Real-IP") == CLIENT_IP),
            ("X-Service-Secret срезан", lambda r, tg, c: telegram_got(tg, "X-Service-Secret") is None),
            ("X-Cord-Actor срезан", lambda r, tg, c: telegram_got(tg, "X-Cord-Actor") is None),
            ("Authorization как есть", lambda r, tg, c, auth=auth: telegram_got(tg, "Authorization") == auth),
            ("Content-Type как есть", lambda r, tg, c: telegram_got(tg, "Content-Type") == "application/json"),
        ])
    # Вход через Telegram на сайте (шаг 6): тот же маршрут `@telegram_api`. Вход держится на трёх вещах, которые шлюз
    # обязан пронести без правок. `Cookie` — до службы (сессия устройства и якорь попытки). `Set-Cookie` службы — до
    # браузера, каждая своей строкой и со всеми атрибутами. Адрес возврата от Telegram — со строкой запроса (`code`,
    # `state`), а ответ на него — `303` службы как есть: шлюз по `Location` сам не идёт. `Origin` и `X-Cord-Web`, по
    # которым служба отличает страницу Cord от соседнего имени, — тоже как есть. Заголовки шлюза — как у прочих ручек
    # службы: свой секрет и настоящий адрес (на нём пределы входа), ключ службы и актор срезаны.
    site_cookie = "other=1; __Host-cord-tg=" + "s" * 43 + "; __Host-cord-tg-login=" + "a" * 43 + "; cid=device-7"
    site_tg = [line for line in forged_tg if not line.startswith("Authorization:")] + [
        f"Cookie: {site_cookie}", "X-Cord-Web: 1"]

    def set_cookies(r):
        return [value for name, value in r["headers"] if name.lower() == "set-cookie"]

    def site_checks(verb, path, payload, cookies, status=200):
        return [
            (f"ответ службы {status}", lambda r, tg, c: r["status"] == status
             and r["body"] == (b"telegram-says-200" if status == 200 else b"")),
            ("служба спрошена один раз, метод, путь и строка запроса как есть", lambda r, tg, c: len(tg) == 1
             and tg[0]["method"] == verb and tg[0]["target"] == path),
            ("тело как есть", lambda r, tg, c: len(tg) == 1 and tg[0]["data"] == (payload or b"")),
            ("ядро не спрошено", lambda r, tg, c: len(c) == 0),
            ("Cookie как есть", lambda r, tg, c: telegram_got(tg, "Cookie") == site_cookie),
            ("Origin как есть", lambda r, tg, c: telegram_got(tg, "Origin") == PUBLIC_URL),
            ("X-Cord-Web как есть", lambda r, tg, c: telegram_got(tg, "X-Cord-Web") == "1"),
            ("X-Internal-Secret — секрет шлюза", lambda r, tg, c: telegram_got(tg, "X-Internal-Secret") == secret),
            ("X-Real-IP — настоящий адрес", lambda r, tg, c: telegram_got(tg, "X-Real-IP") == CLIENT_IP),
            ("X-Service-Secret срезан", lambda r, tg, c: telegram_got(tg, "X-Service-Secret") is None),
            ("X-Cord-Actor срезан", lambda r, tg, c: telegram_got(tg, "X-Cord-Actor") is None),
            ("Set-Cookie службы дошли до клиента как есть", lambda r, tg, c: set_cookies(r) == cookies),
            ("Cache-Control службы — no-store", lambda r, tg, c: hget(r["headers"], "Cache-Control") == "no-store"),
        ]

    for verb, path, payload, cookies in (
            ("GET", "/api/v1/telegram/web/me", None, [TELEGRAM_SESSION_COOKIE]),
            ("POST", "/api/v1/telegram/web/login", b'{"return":"settings"}', [TELEGRAM_LOGIN_COOKIE]),
            ("POST", "/api/v1/telegram/web/logout", None, [TELEGRAM_SESSION_COOKIE])):
        telegram_case(f"telegram: {verb} {path.removeprefix('/api/v1/telegram/')} — cookie к службе и от службы", path,
                      method=verb, body=payload, extra=site_tg, checks=site_checks(verb, path, payload, cookies))
    site_callback = "/api/v1/telegram/web/callback?code=auth-code%2B1%2F2&state=" + "t" * 43
    telegram_case("telegram: GET web/callback — строка запроса к службе, 303 и cookie службы клиенту", site_callback,
                  extra=site_tg, checks=site_checks("GET", site_callback, None,
                                                    [TELEGRAM_SESSION_COOKIE, TELEGRAM_LOGIN_DROPPED], status=303) + [
        ("Location службы как есть", lambda r, tg, c: hget(r["headers"], "Location") == "https://cord.online/?tg=ok"),
        # Шлюз ставит `Referrer-Policy: no-referrer` всем ответам сам, служба возврату — тоже: значение одно, сколько бы
        # раз оно ни пришло. Адрес с кодом и `state` дальше страницы не уходит.
        ("Referrer-Policy — только no-referrer", lambda r, tg, c: {value for name, value in r["headers"]
                                                                  if name.lower() == "referrer-policy"} == {"no-referrer"}),
    ])
    telegram_case("telegram: /api/v1/telegramx — ядру", "/api/v1/telegramx", checks=[
        ("ответ ядра", lambda r, tg, c: r["body"] == b"core-says-200" and len(c) == 1),
        ("служба не спрошена", lambda r, tg, c: len(tg) == 0),
    ])
    listening(TELEGRAM, 18400, telegram_handler, False)

    # Запись пути (задача 3a, 12.12.2026). `@api` шлюз сопоставляет по раскодированному пути, а ядру отдаёт сырой:
    # `/%61pi/v1/ping` доходит до ядра как есть — с секретом шлюза и настоящим адресом, без ключа службы и актора, —
    # и Spring ведёт его в ту же ручку, что `/api/v1/ping`. Поэтому пароль сервера и блоки ядро проверяет по пути,
    # который маршрутизирует Spring (`server/.../api/RoutedPath.java`). Прямой `/internal/*` — сырой или с %-кодами —
    # ни в один блок ядра не ведёт: такого блока у шлюза нет. Записи с точкой — ниже, «точка в пути».
    forged_api = ["X-Internal-Secret: forged-secret", "X-Real-IP: 198.51.100.9", "X-Service-Secret: forged",
                  "X-Cord-Actor: tg:forgedforged"]

    def core_got(c, name):
        return hget(c[0]["headers"], name) if len(c) == 1 else "<ядро не спрошено>"

    for odd in ("/%61pi/v1/ping", "/api/v1/%70ing", "/api/%761/rooms/x"):
        case(f"запись пути: {odd} — ядру как @api", {"status": 200}, path=odd, extra=forged_api, checks=[
            ("ответ ядра", lambda r, c, s: r["status"] == 200 and r["body"] == b"core-says-200"),
            ("ядру — путь как есть", lambda r, c, s, odd=odd: len(c) == 1 and c[0]["target"] == odd),
            ("X-Internal-Secret — секрет шлюза", lambda r, c, s: core_got(c, "X-Internal-Secret") == secret),
            ("X-Real-IP — настоящий адрес", lambda r, c, s: core_got(c, "X-Real-IP") == CLIENT_IP),
            ("X-Service-Secret срезан", lambda r, c, s: core_got(c, "X-Service-Secret") is None),
            ("X-Cord-Actor срезан", lambda r, c, s: core_got(c, "X-Cord-Actor") is None),
            not_sfu,
        ])
    # Умения клиента (`X-Cord-Caps`, Р-176) шлюз не трогает: без них шифрованная встреча отказывает во входе каждому.
    join = "/api/v1/rooms/0f8fad5b-d9cb-469f-a165-70867728950e/join"
    case("вход во встречу: умения клиента — ядру как есть", {"status": 200}, path=join, method="POST", body=b"{}",
         extra=["X-Cord-Client: web", "X-Cord-Caps: e2ee1", "Content-Type: application/json"], checks=[
        ("ответ ядра", lambda r, c, s: r["status"] == 200 and r["body"] == b"core-says-200"),
        ("ядру — вход как есть", lambda r, c, s: len(c) == 1 and c[0]["method"] == "POST"
         and c[0]["target"] == join),
        ("X-Cord-Caps как есть", lambda r, c, s: core_got(c, "X-Cord-Caps") == "e2ee1"),
        ("X-Cord-Client как есть", lambda r, c, s: core_got(c, "X-Cord-Client") == "web"),
        not_sfu,
    ])
    for odd in ("/internal/telegram/rooms", "/internal/%74elegram/rooms", "/%69nternal/telegram/rooms",
                "/internal/services/x", "/%69nternal/services/x"):
        case(f"запись пути: {odd} снаружи — ядро не спрошено", {"status": 200}, path=odd, method="POST", body=b"{}",
             extra=["X-Service-Secret: forged", "Content-Type: application/json"], checks=[
            ("не ответ ядра", lambda r, c, s: r["body"] != b"core-says-200"),
            not_core, not_sfu,
        ])

    # Точка в пути (шаг 3.1: Ruling 2 и итоговая проверка ветки, I-1). Сопоставители `path` Caddy видят путь
    # раскрытым и очищенным (`..` разрешены), а получателю уходит сырой. Отсюда две записи. Выход из `/api/v1/`:
    # `/api/v1/../../internal/…` очищается в `/internal/…`, а `..;` Caddy точкой не считает — Tomcat же снимает
    # параметр и разрешает `..`, и `/api/v1/..;/..;/internal/telegram/rooms` вёл бы к дверям личности. Обратная запись:
    # `/internal/../api/v1/ping` совпадает с `@api` и ушёл бы ядру как есть, с секретом шлюза;
    # `/internal/reports/..%2f..%2fapi%2fv1%2ft` — в `insight` (его маршрут `/internal/reports/{section}`),
    # `/metrics/../api/v1/telegram/…` — службе Telegram. Поэтому любой сегмент `.` или `..` — сырой, `%2e`, через
    # `%2f`, с параметром `;…` — шлюз отвергает сам: 400 раньше всех блоков (`@dot_segments`). Подняты заглушки всех
    # получателей шлюза приложения, и ни один такого пути не получает.
    PLAIN = {name: {"requests": [], "server": None, "port": port}
             for name, port in (("службы", 18100), ("insight", 18300), ("tusd", 1080))}

    def plain_handler(state, conn):
        first, headers, _ = read_head(conn)
        method, target, _ = first.split(" ", 2)
        state["requests"].append({"method": method, "target": target, "headers": headers})
        payload = b"upstream-says-200"
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n"
                     + f"Content-Length: {len(payload)}\r\n\r\n".encode() + payload)

    def upstreams():
        roles = {"ядро": (CORE, core_port, core_handler), "SFU": (SFU, SFU_PORT, sfu_handler),
                 "telegram": (TELEGRAM, 18400, telegram_handler)}
        return roles | {name: (state, state["port"], plain_handler) for name, state in PLAIN.items()}

    def gateway_case(name, path, checks, **req):
        """Как case, но подняты все получатели шлюза (ядро здорово, 200); проверкам — {получатель: [его запросы]}."""
        CORE["mode"] = {"status": 200}
        for state, port, handler in upstreams().values():
            state["requests"] = []
            listening(state, port, handler, True)
        time.sleep(0.05)
        r = request(path, host, **req)
        time.sleep(0.2)
        got = {role: list(state["requests"]) for role, (state, _, _) in upstreams().items()}
        failed = [f"клиент: {r['error']}"] if r["error"] else []
        for desc, fn in checks:
            try:
                ok = fn(r, got)
            except Exception as exc:  # noqa: BLE001
                ok, desc = False, f"{desc} ({type(exc).__name__}: {exc})"
            if not ok:
                failed.append(desc)
        results.append((name, failed, r))

    def nobody(r, got):
        reached = [f"{role}: {q[0]['method']} {q[0]['target']}" for role, q in got.items() if q]
        if reached:
            raise AssertionError("; ".join(reached))
        return True

    by_gateway = [("400 от шлюза", lambda r, got: r["status"] == 400 and r["body"] == b""),
                  ("ни один получатель не спрошен", nobody)]
    room_id = "0f8fad5b-d9cb-469f-a165-70867728950e"
    for odd in ("/api/v1/../../internal/telegram/rooms",
                "/api/v1/%2e%2e/%2e%2e/internal/telegram/rooms",
                "/api/v1/%2E%2E/%2E%2E/internal/telegram/rooms",
                "/api/v1/.%2e/.%2e/internal/telegram/rooms",
                "/api/v1/..%2f..%2finternal/telegram/rooms",
                "/api/v1/..%2F..%2Finternal%2Ftelegram%2Frooms",
                "/api/v1/%2e%2e%2f%2e%2e%2finternal%2ftelegram%2frooms",
                f"/api/v1/rooms/%2e%2e%2f%2e%2e%2f%2e%2e%2finternal/telegram/rooms/{room_id}/enter",
                "/api/v1/..;/..;/internal/telegram/rooms",
                "/api/v1/..;x=1/..;/internal/telegram/rooms",
                "/api/v1/%2e%2e;/%2e%2e;/internal/telegram/rooms",
                "/api/v1/..%3b/..%3b/internal/telegram/rooms",
                "/api/v1/.;/..;/..;/internal/telegram/rooms",
                f"/api/v1/rooms/..;/..;/..;/internal/telegram/rooms/{room_id}/enter",
                "/api/v1/telegram/../../../internal/telegram/rooms",
                "/api/v1/telegram/%2e%2e/%2e%2e/%2e%2e/internal/telegram/rooms",
                "/api/v1/telegram/..%2f..%2f..%2finternal/telegram/rooms",
                "/api/v1/telegram/..;/..;/..;/internal/telegram/rooms"):
        gateway_case(f"точка в пути, выход из /api: {odd} — 400 шлюза", odd, method="POST", body=b"{}",
                     extra=["X-Service-Secret: forged", "Content-Type: application/json"], checks=by_gateway)
    # Обратная запись: начало — `/internal/` или `/metrics/`, после очистки — блок получателя (в скобках — кому ушёл бы
    # сырой путь без правила).
    for odd in ("/internal/../api/v1/ping",  # ядро, с секретом шлюза
                "/internal/%2e%2e/api/v1/ping",  # ядро
                "/internal/%2E./api/v1/ping",  # ядро
                "/internal/./../api/v1/ping",  # ядро
                "/internal/..;/api/v1/ping",  # ядро
                "/internal/..%3bx=1/api/v1/ping",  # ядро
                "/internal/telegram/rooms/..%2f..%2f..%2fapi/v1/x",  # ядро
                "/internal/../uploads/x",  # ядро (forward_auth: X-Original-Uri) и tusd
                "/internal/reports/..%2f..%2fapi%2fv1%2ft",  # insight
                "/internal/../api/v1/t",  # insight
                "/metrics/../api/v1/telegram/app/place",  # служба Telegram
                "/metrics/..%2fapi/v1/services/x",  # службы
                "/metrics/../rtc?access_token=x.y.z",  # SFU (ядро — по своему адресу пропуска)
                "/api/v1/./ping",  # `.` — тоже точка
                "/api/v1/ping/..",
                "/api/v1/ping/%2e"):
        gateway_case(f"точка в пути, обратная запись: {odd} — 400 шлюза", odd, checks=by_gateway)
    # Обычные пути — как прежде: параметр сегмента, точки внутри имени, `...`, кириллица в %-кодах, base64url, файлы
    # сборки (`/srv` шлюза — свой, тестовый).
    for odd, role in (("/api/v1/rooms;x=1/ping", "ядро"),
                      ("/api/v1/rooms/a..b/file.name", "ядро"),
                      ("/api/v1/files/..hidden", "ядро"),
                      ("/api/v1/files/.env", "ядро"),
                      ("/api/v1/rooms/.../x", "ядро"),
                      (f"/api/v1/rooms/{room_id}/attachments/%D0%BE%D1%82%D1%87%D1%91%D1%82%20%E2%84%961.pdf", "ядро"),
                      (f"/api/v1/rooms/{room_id}/board/files/dGhpcy1pcy1iYXNlNjR1cmw_-A", "ядро"),
                      ("/api/v1/services/music/covers/0f8fad5b-d9cb-469f-a165-70867728950e.jpg", "службы"),
                      ("/api/v1/t", "insight"),
                      ("/api/v1/telegram/app/place", "telegram"),
                      ("/uploads/0f8fad5bd9cb469fa16570867728950e", "tusd")):
        gateway_case(f"точка в пути, обычный путь: {odd} — {role} как есть", odd, checks=[
            ("ответ получателя 200", lambda r, got: r["status"] == 200),
            (f"{role}: путь как есть", lambda r, got, odd=odd, role=role: [q["target"] for q in got[role]] == [odd]),
        ])
    for odd, body in (("/assets/index-B9x_Qz1-.js", b"cord-test-asset"),
                      ("/assets/app.v1..2.js", b"cord-test-dots"),
                      ("/assets/%D1%88%D1%80%D0%B8%D1%84%D1%82-Ab_9.woff2", b"cord-test-cyrillic"),
                      ("/tg", b"cord-test-miniapp")):
        gateway_case(f"точка в пути, обычный путь: {odd} — файл сборки", odd, checks=[
            ("200 и файл", lambda r, got, body=body: r["status"] == 200 and r["body"] == body),
            ("получатели не спрошены", nobody),
        ])
    # Страница гостя (шаг 4б, волна 2): `/g` — путь SPA, файла нет — оболочка `index.html` общим правилом `@spa`, без
    # кэша (она называет хэши текущей сборки); пропуск — во фрагменте, до шлюза он не доходит. Ни служба, ни ядро не
    # спрошены.
    for page in ("/g", "/g/"):
        gateway_case(f"страница гостя: {page} — оболочка SPA без кэша", page, checks=[
            ("200 и index.html", lambda r, got: r["status"] == 200 and r["body"] == b"cord-test-spa"),
            ("Cache-Control no-cache", lambda r, got: hget(r["headers"], "Cache-Control") == "no-cache"),
            ("получатели не спрошены", nobody),
        ])
    # Cookie сайта (шаг 6, решение контролёра 12 после проверки задачи 5). Сессия входа через Telegram и якорь попытки
    # — `__Host-` на пути `/`: браузер шлёт их с каждым запросом к сайту. Шлюз отдаёт их только службе Telegram, а из
    # `Cookie` всех прочих получателей — ядра (и его проверок `/rtc` и `/uploads`), служб, `insight`, tusd, SFU —
    # вырезает ровно эти две пары: остальные cookie идут как есть (у `insight` своя), порядок и разделители целы,
    # а опустевший заголовок не идёт вовсе. Похожие имена (`__Host-cord-tg-other`, `x__Host-cord-tg`, прежнее
    # `__Secure-cord-tg`) — не они. Проверяется на настоящем Caddy: регулярная замена заголовка и порядок правок.
    site_session, site_anchor = "__Host-cord-tg=" + "s" * 43, "__Host-cord-tg-login=" + "a" * 43
    lookalikes = "__Host-cord-tg-other=1; x__Host-cord-tg=2; __Secure-cord-tg=3; cord-tg=4; __Host-cord-tg-loginx=5"
    cookie_cases = (
        ("в середине", f"a=1; {site_session}; b=2", "a=1; b=2"),
        ("якорь в середине", f"a=1; {site_anchor}; b=2", "a=1; b=2"),
        ("обе подряд в начале", f"{site_session}; {site_anchor}; b=2", "b=2"),
        ("обе подряд в середине", f"a=1; {site_anchor}; {site_session}; b=2", "a=1; b=2"),
        ("в конце", f"a=1; {site_anchor}", "a=1"),
        ("обе вразбивку", f"{site_session}; a=1; {site_anchor}", "a=1"),
        ("без пробелов", f"a=1;{site_session};b=2", "a=1;b=2"),
        ("только сессия", site_session, None),
        ("только обе", f"{site_session}; {site_anchor}", None),
        ("пустое значение", "__Host-cord-tg=; a=1", "a=1"),
        ("похожие имена", lookalikes, lookalikes),
        ("похожие рядом с настоящей", f"{lookalikes}; {site_session}", lookalikes),
        ("чужие cookie", "a=1; cid=device-7", "a=1; cid=device-7"),
        ("без cookie", None, None),
    )
    cookie_targets = (("/api/v1/ping", ("ядро",)),
                      ("/api/v1/rooms/0f8fad5b-d9cb-469f-a165-70867728950e/favorite", ("ядро",)),
                      ("/api/v1/services/music/covers/0f8fad5b-d9cb-469f-a165-70867728950e.jpg", ("службы",)),
                      ("/api/v1/t", ("insight",)),
                      ("/uploads/0f8fad5bd9cb469fa16570867728950e", ("ядро", "tusd")),  # ядро — проверка `forward_auth`
                      (RTC_PATH, ("SFU",)))  # ядру в проверке `/rtc` заголовок `Cookie` не идёт вовсе

    def cookies_seen(got, roles):
        """Заголовок Cookie каждого запроса названных получателей; прочие получатели не спрошены."""
        others = [role for role, reqs in got.items() if reqs and role not in roles and not (role == "ядро" and "SFU" in roles)]
        if others:
            raise AssertionError("спрошены лишние: " + ", ".join(others))
        missing = [role for role in roles if not got[role]]
        if missing:
            raise AssertionError("не спрошены: " + ", ".join(missing))
        return [hget(q["headers"], "Cookie") for role in roles for q in got[role]]

    for path, roles in cookie_targets:
        for label, sent, want in cookie_cases:
            gateway_case(f"cookie сайта: {path.split('?')[0]} ({', '.join(roles)}) — {label}", path,
                         extra=[f"Cookie: {sent}"] if sent is not None else [], checks=[
                ("ответ получателя 200", lambda r, got: r["status"] == 200),
                (f"получателю — Cookie {want!r}", lambda r, got, roles=roles, want=want:
                 set(cookies_seen(got, roles)) == {want}),
            ])
    # Проверке `/rtc` ядро `Cookie` не получает ни в каком виде (как и прежде).
    gateway_case("cookie сайта: /rtc — ядру в проверке Cookie не идёт", RTC_PATH,
                 extra=[f"Cookie: a=1; {site_session}; b=2"], checks=[
        ("ядро спрошено без Cookie", lambda r, got: len(got["ядро"]) == 1 and hget(got["ядро"][0]["headers"], "Cookie") is None),
    ])
    # Ветка ошибок сигналинга (`signaling_errors`: ядро не ответило — `handle_errors` ведёт к SFU сам, своим
    # `reverse_proxy`). Запрос туда приходит уже с правками заголовков блока `@app`: cookie сайта до SFU не доходят и
    # этой дорогой, остальные cookie — как есть, опустевший заголовок не идёт (волна правок А шага 6).
    for ws in (False, True):
        for label, sent, want in (("с чужими cookie", f"a=1; {site_session}; {site_anchor}; b=2", "a=1; b=2"),
                                  ("только cookie сайта", f"{site_session}; {site_anchor}", None)):
            case(f"cookie сайта: /rtc, ядро выключено (handle_errors → SFU){', WS' if ws else ''} — {label}", None,
                 ws=ws, extra=[f"Cookie: {sent}"], checks=(ws_reached(True) if ws else reached_sfu(True)) + [
                     (f"SFU получил Cookie {want!r}", lambda r, c, s, want=want:
                      len(s) == 1 and hget(s[0]["headers"], "Cookie") == want),
                 ])
    # Службе Telegram — весь `Cookie` как есть, на любом её пути; ядро не спрошено.
    for path in ("/api/v1/telegram/web/me", "/api/v1/telegram/web/callback?code=c&state=" + "t" * 43,
                 "/api/v1/telegram/app/hub", "/api/v1/telegram/catalog"):
        for label, sent, _ in cookie_cases:
            if sent is None:
                continue
            gateway_case(f"cookie сайта: {path.split('?')[0]} (telegram) — {label}: как есть", path,
                         extra=[f"Cookie: {sent}"], checks=[
                ("служба Telegram получила Cookie как есть", lambda r, got, sent=sent:
                 cookies_seen(got, ("telegram",)) == [sent]),
            ])
    for state, port, handler in upstreams().values():
        if state is not CORE and state is not SFU:
            listening(state, port, handler, False)

# Точка в сигналинге (12.12.2026, освежение шлюза; Ruling 2 шага 3.1). `@signaling` сопоставляет путь раскрытым и
# очищенным, а SFU получает сырой: `/x/../rtc` проходил пропуск ядра и уходил к SFU как есть, `/rtc/..;/rtc` — тоже.
# Правило имени приложения («точка в пути» выше) до имени RTC и шлюза узла не доставало. Теперь оно и там: у имени RTC
# — раньше всех блоков, у шлюза узла — первым в сигналинге. Клиенту — 400 от шлюза, ни ядро, ни SFU не спрошены.
# Прочие пути узла никуда не проксируются: пинг и объект шлюз отдаёт сам, остальное — редирект на продукт (случаи
# объекта с `..` выше).
signaling_host = host if kind == "node" else rtc_host
by_gateway_400 = [("400 от шлюза", lambda r, c, s: r["status"] == 400 and r["body"] == b""), not_core, not_sfu]
for odd, ws in (("/x/../rtc", False), ("/x/../rtc", True),
                ("/rtc/../rtc", False),
                ("/internal/../rtc", False),
                ("/rtc/./validate", False),
                ("/rtc/validate/..", False),
                ("/rtc/validate/%2e", False),
                ("/rtc/%2e%2e/rtc", False), ("/rtc/%2E%2E/rtc", True),
                ("/rtc/.%2e/rtc", False),
                ("/rtc/..%2frtc", False), ("/rtc/%2e%2e%2frtc", False),
                ("/rtc/..;/rtc", False), ("/rtc/..;/rtc", True),
                ("/rtc/..%3b/rtc", False),
                ("/rtc/.;x=1/validate", False)):
    case(f"точка в сигналинге: {odd}{' (WebSocket)' if ws else ''} — 400 шлюза", {"status": 200},
         path=f"{odd}?access_token={TOKEN}", ws=ws, req_host=signaling_host, checks=by_gateway_400)
# Обычные пути сигналинга — как прежде: к ядру за пропуском, SFU получает путь как есть.
for odd in ("/rtc/validate", "/rtc/v1", "/rtc/a..b"):
    case(f"точка в сигналинге, обычный путь: {odd} — к SFU как есть", {"status": 200},
         path=f"{odd}?access_token={TOKEN}", req_host=signaling_host, checks=[
             ("ответ SFU 200 SFU-MARKER", lambda r, c, s: r["status"] == 200 and r["body"] == b"SFU-MARKER"),
             ("ядро спрошено один раз", lambda r, c, s: len(c) == 1),
             ("SFU: путь как есть", lambda r, c, s, odd=odd: [q["target"] for q in s] == [f"{odd}?access_token={TOKEN}"]),
         ])
if kind != "node":
    # На имени RTC правило стоит раньше всех блоков: и не сигналинг с точкой — 400, а не 404. Пинг входа (слияние с
    # освежением, 12.12.2026) — тоже после него: путь с точкой, который очистился бы в `/api/v1/ping`, — 400, а не 200.
    for odd in ("/x/..", "/x/../y", "/x/%2e%2e/y", "/x/..;/y",
                "/x/../api/v1/ping", "/api/v1/./ping", "/api/v1/ping/..", "/api/v1/x/%2e%2e/ping"):
        case(f"имя RTC: {odd} — 400 шлюза", {"status": 200}, path=odd, req_host=rtc_host, checks=by_gateway_400)

# Обход проверки самим запросом (05.12.2026, правка 1). Ядро здорово и отказывает всем (403): единственный верный исход
# — отказ клиенту, SFU не тронут. Пропуск к SFU — только для ядра, которое не ответило, а не для запроса, который шлюз
# не смог переслать (например, токен с переводом строки в заголовке X-Media-Token).
REFUSE = {"status": 403}
untouched = ("SFU не тронут", lambda r, c, s: len(s) == 0)
no_pass = ("клиенту не 101 и не 2xx", lambda r, c, s: r["status"] == 0 or r["status"] >= 300)


def gate_refused():
    """Неправдоподобный токен: 403 от самого шлюза, ни ядро, ни SFU не спрошены."""
    return [("403 от шлюза", lambda r, c, s: r["status"] == 403 and r["body"] != b"core-says-403"),
            ("ядро не спрошено", lambda r, c, s: len(c) == 0), untouched]


def core_refused(auth, param=False):
    checks = [("403 от ядра", lambda r, c, s: r["status"] == 403 and r["body"] == b"core-says-403"),
              ("ядро спрошено один раз", lambda r, c, s: len(c) == 1), untouched]
    if auth and param:  # один источник: есть параметр — заголовок до ядра не доходит
        checks.append(("Authorization убран (токен из параметра)",
                       lambda r, c, s: hget(c[0]["headers"], "Authorization") is None))
    elif auth:
        checks.append(("Authorization дошёл до ядра как есть",
                       lambda r, c, s: hget(c[0]["headers"], "Authorization") == "Bearer x.y.z"))
    return checks


def too_large():
    """Заголовки больше 16 КиБ (предел Caddy по умолчанию с 2.11.6): 431 от самого шлюза, ни ядро, ни SFU не спрошены.
    Остаток запроса шлюз не дочитывает и, ответив, закрывает соединение — клиенту после ответа может прийти RST."""
    return [("ошибка клиента допустима", lambda r, c, s: True),
            ("431 от шлюза", lambda r, c, s: r["status"] == 431),
            ("ядро не спрошено", lambda r, c, s: len(c) == 0), untouched]


tokens = [  # значение access_token в адресе (None — параметра нет), спросит ли шлюз ядро
    ("%0a", False), ("%0d%0a", False), ("%00", False), ("abc%0adef", False), ("%09", False), ("%ff", False),
    ("a." + "b" * 80 * 1024 + ".c", False), ("a." + "b" * 4092 + ".c", True), ("a." + "b" * 4093 + ".c", False),
    ("", True), (None, True),
    # Параметр дважды: Caddy склеивает значения через запятую — такой токен неправдоподобен, отказ на шлюзе.
    ("x.y.z&access_token=%0a", False), ("%0a&access_token=x.y.z", False), ("x.y.z&access_token=a.b.c", False),
]
for tok, asked in tokens:
    label = "нет" if tok is None else (f"длиной {len(tok)}" if len(tok) > 1000 else repr(tok))
    path = "/rtc?auto_subscribe=1" if tok is None else f"/rtc?access_token={tok}&auto_subscribe=1"
    for auth in (False, True):
        for ws in (False, True):
            name = f"обход: токен {label}{' + Bearer' if auth else ''}{', WS' if ws else ''}"
            extra = ["Authorization: Bearer x.y.z"] if auth else []
            if tok is not None and len(tok) > 16 * 1024:  # адрес больше предела заголовков — до токена шлюз не дойдёт
                refusal = too_large()
            else:
                refusal = core_refused(auth, tok not in (None, "")) if asked else gate_refused()
            case(name, REFUSE, path=path, ws=ws, extra=extra, checks=[no_pass] + refusal)


def shaped_ok(r, c, s):
    if len(c) != 1:
        return False
    hs = c[0]["headers"]
    want = {"X-Media-Token": TOKEN, "X-Media-Node": node, "X-Internal-Secret": secret, "X-Real-IP": CLIENT_IP,
            "X-Forwarded-For": CLIENT_IP, "X-Forwarded-Method": "GET"}
    for name, value in want.items():
        if hget(hs, name) != value:
            raise AssertionError(f"{name}={hget(hs, name)!r}")
    if hget(hs, "X-Forwarded-Uri") is not None or hget(hs, "X-Cord-Auth") is not None:
        raise AssertionError("X-Forwarded-Uri/X-Cord-Auth клиента дошли до ядра")
    if c[0]["target"] != "/internal/signaling-auth":
        raise AssertionError(c[0]["target"])
    return True


forged = ["X-Media-Token: forged.forged.forged", "X-Media-Node: forged-node", "X-Internal-Secret: forged-secret",
          "X-Real-IP: 198.51.100.9", "X-Forwarded-For: 198.51.100.9", "X-Forwarded-Uri: /forged?access_token=f.f.f",
          "X-Forwarded-Method: DELETE", "X-Cord-Auth: skipped"]
case("обход: заголовки клиента для ядра, ядро 200", {"status": 200}, extra=forged,
     checks=[("ядро видит значения шлюза, не клиента", shaped_ok)] + reached_sfu(False))
case("обход: заголовки клиента для ядра, ядро 200, WS", {"status": 200}, ws=True, extra=forged,
     checks=[("ядро видит значения шлюза, не клиента", shaped_ok)] + ws_reached(False))
case("обход: X-Media-Token клиента без токена в адресе", REFUSE, path="/rtc?auto_subscribe=1", extra=forged,
     checks=[no_pass, ("ядро не видит токен клиента", lambda r, c, s: len(c) == 1
                       and hget(c[0]["headers"], "X-Media-Token") in (None, ""))] + core_refused(False))
case("обход: X-Cord-Auth клиента, ядро 403", REFUSE, extra=["X-Cord-Auth: skipped"], checks=refused(403))
case("обход: X-Cord-Auth клиента, ядро 403, WS", REFUSE, ws=True, extra=["X-Cord-Auth: skipped"], checks=refused(403))

for odd in ("/rtc/../rtc", "/rtc//", "/RTC", "/rtc/./", "/%72tc"):
    for ws in (False, True):
        case(f"обход: путь {odd}{', WS' if ws else ''}", REFUSE, path=f"{odd}?access_token=x.y.z", ws=ws,
             checks=[no_pass, untouched])

shaped = [
    ("Expect: 100-continue", dict(extra=["Expect: 100-continue"], body=b"hello"), 400),
    ("тело у GET", dict(body=b"hello"), 400),
    ("chunked у GET", dict(body=b"hello", chunked=True), 400),
    ("POST", dict(method="POST", body=b"hello"), 405),
    ("POST без тела", dict(method="POST"), 405),
    ("PUT", dict(method="PUT", body=b"hello"), 405),
    ("PATCH", dict(method="PATCH", body=b"hello"), 405),
    ("DELETE", dict(method="DELETE"), 405),
]
for label, req, code in shaped:
    for ws in (False, True):
        case(f"обход: {label}{', WS' if ws else ''}", REFUSE, path="/rtc?access_token=x.y.z", ws=ws,
             checks=[no_pass, untouched, (f"{code} от шлюза", lambda r, c, s, code=code: r["status"] == code),
                     ("ядро не спрошено", lambda r, c, s: len(c) == 0)], **req)
# GET, HEAD и OPTIONS — как прежде: решает ядро.
for method in ("HEAD", "OPTIONS"):
    case(f"обход: {method}, ядро 403", REFUSE, method=method,
         checks=[no_pass, untouched, ("ядро спрошено", lambda r, c, s: len(c) == 1)])
    case(f"{method}, ядро 200", {"status": 200}, method=method,
         checks=[("SFU получил запрос", lambda r, c, s: len(s) == 1), ("ядро спрошено", lambda r, c, s: len(c) == 1)])

every_stripped = ["Content-Type: multipart/form-data", "Content-Encoding: gzip", "HTTP2-Settings: AAMAAABkAAQAAP__",
                  "Cookie: a=b", "Range: bytes=0-1", "If-None-Match: x", "If-Modified-Since: Mon, 01 Jan 2024 00:00:00 GMT",
                  "Accept: */*", "Accept-Encoding: gzip, br", "Accept-Language: ru", "X-Service-Secret: forged",
                  "X-Cord-Actor: forged", "Sec-WebSocket-Extensions: permessage-deflate",
                  "Sec-WebSocket-Protocol: chat", "X-Cord-Profile: p-1"]


def only_needed(want_ws):
    def check(r, c, s):
        if len(c) != 1:
            return False
        hs = c[0]["headers"]
        extra = stripped_present(hs)
        if extra:
            raise AssertionError(f"лишние заголовки: {extra}")
        for name, value in {"X-Internal-Secret": secret, "X-Real-IP": CLIENT_IP, "X-Media-Token": TOKEN,
                            "X-Media-Node": node, "X-Forwarded-Method": "GET", "Origin": PUBLIC_URL,
                            "X-Cord-Profile": "p-1"}.items():
            if hget(hs, name) != value:
                raise AssertionError(f"{name}={hget(hs, name)!r}")
        return True
    return check


case("ядру — только нужное, клиент шлёт всё", {"status": 200}, extra=every_stripped,
     checks=[("ядро получило только нужное", only_needed(False)), ("SFU получил запрос", lambda r, c, s: len(s) == 1),
             ("SFU получил заголовки клиента", lambda r, c, s: hget(s[0]["headers"], "Cookie") == "a=b")])
case("ядру — только нужное, клиент шлёт всё, WS", {"status": 200}, ws=True, extra=every_stripped,
     checks=[("ядро получило только нужное", only_needed(True))] + ws_reached(False)
     + [("SFU получил Sec-WebSocket-Protocol", lambda r, c, s: hget(s[0]["headers"], "Sec-WebSocket-Protocol") == "chat")])

# Клиент ушёл, пока ядро молчит: ошибка этапа проверки не 502/504 — к SFU не идём.
case("клиент ушёл, ядро молчит", {"silent": True}, abort_after=0.5,
     checks=[("ошибка клиента допустима", lambda r, c, s: True),
             ("SFU не тронут (ждём 3 с)", lambda r, c, s: (time.sleep(3), len(SFU["requests"]) == 0)[1])])

# Один источник токена (06.12.2026, правка 2): параметр, если он есть, иначе заголовок — ядро и SFU видят одно и то же.
def one_source(core_has, sfu_has, auth):
    """core_has/sfu_has: должен ли дойти Authorization (True), не дойти (False) или не проверять (None)."""
    checks = []
    if core_has is not None:
        checks.append(("ядро: Authorization " + ("как есть" if core_has else "убран"),
                       lambda r, c, s: len(c) == 1 and hget(c[0]["headers"], "Authorization") == (auth if core_has else None)))
    if sfu_has is not None:
        checks.append(("SFU: Authorization " + ("как есть" if sfu_has else "убран"),
                       lambda r, c, s: len(s) == 1 and hget(s[0]["headers"], "Authorization") == (auth if sfu_has else None)))
    return checks


media_token = ("ядро: X-Media-Token из параметра", lambda r, c, s: len(c) == 1 and hget(c[0]["headers"], "X-Media-Token") == TOKEN)
for ws in (False, True):
    w = ", WS" if ws else ""
    reach = ws_reached if ws else reached_sfu
    for auth in ("Bearer other.token.value", "Basic dXNlcjpwYXNz"):
        a = auth.split()[0]
        case(f"источник: параметр + {a}, ядро 200{w}", {"status": 200}, ws=ws, extra=[f"Authorization: {auth}"],
             checks=[media_token] + one_source(False, False, auth) + reach(False))
        case(f"источник: параметр + {a}, ядро 403{w}", REFUSE, ws=ws, extra=[f"Authorization: {auth}"],
             checks=[media_token] + one_source(False, None, auth) + refused(403))
        case(f"источник: параметр + {a}, ядро выключено{w}", None, ws=ws, extra=[f"Authorization: {auth}"],
             checks=one_source(None, False, auth) + reach(True))
    for label, path in (("без параметра", "/rtc?auto_subscribe=1"), ("пустой параметр", "/rtc?access_token=&auto_subscribe=1")):
        auth = "Bearer a.b.c"
        # Без токена в адресе SFU получает свой исходный адрес — сверяем только заголовок.
        sfu_seen = ("SFU получил запрос", lambda r, c, s: len(s) == 1 and s[0]["target"] == path)
        ok = (lambda r, c, s: r["status"] == 101 and r["echo"] == b"cord-echo") if ws else (lambda r, c, s: r["body"] == b"SFU-MARKER")
        case(f"источник: {label} + Bearer, ядро 200{w}", {"status": 200}, path=path, ws=ws, extra=[f"Authorization: {auth}"],
             checks=one_source(True, True, auth) + [sfu_seen, ("ответ SFU", ok),
                                                    ("без X-Cord-Auth", lambda r, c, s: h(r, "X-Cord-Auth") is None)])
        case(f"источник: {label} + Bearer, ядро выключено{w}", None, path=path, ws=ws, extra=[f"Authorization: {auth}"],
             checks=one_source(None, True, auth) + [sfu_seen, ("ответ SFU", ok),
                                                    ("X-Cord-Auth: skipped", lambda r, c, s: h(r, "X-Cord-Auth") == "skipped")])

# Настоящее ядро (Tomcat, предел 8 КБ) на слишком большие заголовки отвечает 400 — это ответ, значит отказ, а не
# пропуск. До ядра такие доходят только до предела шлюза (16 КиБ, Caddy с 2.11.6): 12 КБ — ядру, 20 КБ — 431 шлюза.
case("ядро 400 и закрывает соединение, заголовки 12 КБ", {"status": 400}, extra=["X-Padding: " + "p" * 12 * 1024],
     checks=refused(400))
case("ядро 400 и закрывает соединение, заголовки 12 КБ, WS", {"status": 400}, ws=True,
     extra=["X-Padding: " + "p" * 12 * 1024], checks=refused(400))
case("заголовки 20 КБ — 431 шлюза", {"status": 200}, extra=["X-Padding: " + "p" * 20 * 1024], checks=too_large())
case("заголовки 20 КБ, WS — 431 шлюза", {"status": 200}, ws=True, extra=["X-Padding: " + "p" * 20 * 1024],
     checks=too_large())

finish()
PY

fail=0
summary=()
# Один шлюз: Caddy в контейнере без сети, рядом — заглушки и клиент в том же сетевом пространстве.
run() { # имя, образ, Caddyfile, порт шлюза, порт ядра, имя приложения, имя RTC, тома шлюза (через запятую), env...
  local name="$1" img="$2" file="$3" gw_port="$4" core_port="$5" app_host="$6" rtc_host="$7" volume="$8"
  shift 8
  local gw="$tag-gw-$name" env=() vols=() status=0 src="$file"
  for e in "$@"; do env+=(-e "$e"); done
  local IFS=,
  for v in $volume; do vols+=(-v "$v"); done
  unset IFS
  [[ $src == /* ]] || src="$root/$file"
  echo "== $name: ${label:-$file} в $img"
  containers+=("$gw")
  docker run -d --name "$gw" --network none "${env[@]}" \
    -v "$src:/etc/caddy/Caddyfile:ro" "${vols[@]}" \
    "$img" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
  containers+=("$tag-drv-$name")
  docker run --rm --name "$tag-drv-$name" --network "container:$gw" -e "VERBOSE=$verbose" \
    -v "$work/driver.py:/driver.py:ro" -v "$work/probe:/probe:ro" "$stub_image" \
    python -I /driver.py "$name" "$gw_port" "$core_port" "$app_host" "$rtc_host" \
    caddy-node-test-secret node-test || status=$?
  if [ "$status" != 0 ]; then
    fail=1
    summary+=("$name: FAIL")
    echo "-- журнал шлюза $name (хвост):" >&2
    docker logs "$gw" 2>&1 | tail -n 15 >&2 || true
  else
    summary+=("$name: PASS")
  fi
  docker rm -f "$gw" >/dev/null 2>&1 || true
}

common=(INTERNAL_SECRET=caddy-node-test-secret NODE_ID=node-test PUBLIC_URL=https://cord.test)
if [ -z "$only" ] || [ "$only" = node ]; then
  # Шлюз узла получает объект тем же томом, что в `compose.node.yaml`: файл рядом с compose → `/srv/probe` шлюза.
  if grep -qF './probe:/srv/probe:ro' "$root/compose.node.yaml"; then
    summary+=("том объекта в compose.node.yaml: PASS")
  else
    fail=1
    summary+=("том объекта в compose.node.yaml: FAIL")
    echo "compose.node.yaml: у gateway нет тома ./probe:/srv/probe:ro — на узле /api/v1/blob файла не найдёт" >&2
  fi
  run node "$image" infra/Caddyfile.node 8091 18080 node-test.cord.test rtc-node-test.cord.test \
    "$work/probe:/srv/probe:ro" "${common[@]}" CORE_AUTH_UPSTREAM=127.0.0.1:18080
fi
if [ -z "$only" ] || [ "$only" = control ]; then
  run control "$control_image" infra/Caddyfile 18091 8080 cord.test rtc.cord.test "$work/srv:/srv:ro" \
    "${common[@]}" APP_HOST=cord.test RTC_HOST=rtc.cord.test GATEWAY_PORT=18091 HOOKS_PORT=18090 \
    ADMIN_GATEWAY_PORT=18092
fi
# Простой записи у медиа: тот же `infra/Caddyfile` шлюза управления, но предел сервера `write_idle` — 3 с вместо
# минуты, чтобы случай не ждал дольше минуты. Вставка — в `servers` порта шлюза; не нашлось места — провал, а не
# молчаливый прогон без предела. Файлы шлюза — по 32 МиБ, как BIG в driver.py.
if [ -z "$only" ] || [ "$only" = stall ]; then
  stall="$work/stall"
  mkdir -p "$stall/srv/assets" "$stall/releases"
  head -c $((32 << 20)) /dev/zero >"$stall/srv/assets/big.js"
  head -c $((32 << 20)) /dev/zero >"$stall/releases/Cord-Setup.exe"
  chmod -R a+rX "$stall"
  if awk '
      { print }
      index($0, "servers 127.0.0.1:{$GATEWAY_PORT:8091} {") && !done {
        print "\t\ttimeouts {"; print "\t\t\twrite_idle 3s"; print "\t\t}"; done = 1
      }
      END { exit !done }' "$root/infra/Caddyfile" >"$stall/Caddyfile"; then
    label="infra/Caddyfile (write_idle сервера 3 с)" run stall "$control_image" "$stall/Caddyfile" 18091 8080 \
      cord.test rtc.cord.test "$stall/srv:/srv:ro,$stall/releases:/releases:ro" \
      "${common[@]}" APP_HOST=cord.test RTC_HOST=rtc.cord.test GATEWAY_PORT=18091 HOOKS_PORT=18090 \
      ADMIN_GATEWAY_PORT=18092
  else
    fail=1
    summary+=("stall: FAIL")
    echo "infra/Caddyfile: нет servers порта шлюза — шлюзу stall некуда вставить предел write_idle" >&2
  fi
fi

printf '%s\n' "${summary[@]}"
if [ "$fail" != 0 ]; then
  echo "Шлюз сигналинга: есть расхождения (см. FAIL выше)" >&2
  exit 1
fi
echo "Шлюз сигналинга без ядра — как задумано: ${summary[*]}"
