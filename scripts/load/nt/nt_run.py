#!/usr/bin/env python3
"""НТ Cord 06.12.2026: прогон lk load-test против локального SFU с замером всего стека.

usage: nt_run.py NAME [--duration 60] [--warmup 20] [--rooms N] [--max-participants M] [--stagger 0.2] -- <lk load-test args>

Отличия от scripts/load/sfu_run.py: тестер — родной бинарник lk (без контейнера на комнату), замер ЦП не только
SFU, но и ядра, базы, Redis, edge, шлюза; ЦП самих тестеров; счётчики UDP ядра ОС (ошибки буферов); итог тестера
(подписки, битрейт, потери) разбирается из его вывода. Итоги — /opt/cord-ops/nt/results/NAME.json.
"""
import argparse, base64, hashlib, hmac, json, os, re, subprocess, sys, time, urllib.request

REPO = '/opt/ModernStreamingSystem'
OUT = os.environ.get('NT_OUT', '/opt/cord-ops/nt/results')
os.makedirs(OUT, exist_ok=True)
CONTAINERS = {'sfu': 'modern-streaming-livekit-1', 'core': 'modern-streaming-core-1', 'pg': 'modern-streaming-postgres-1',
              'redis': 'modern-streaming-redis-1', 'edge': 'modern-streaming-edge-1', 'gateway': 'modern-streaming-gateway-1'}


def env():
    d = {}
    for line in open(os.path.join(REPO, '.env')):
        line = line.strip()
        if line and not line.startswith('#') and '=' in line:
            k, v = line.split('=', 1)
            d[k] = v
    return d


E = env()
KEY, SECRET = E['LIVEKIT_API_KEY'], E['LIVEKIT_API_SECRET']


def jwt(grants):
    b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b'=').decode()
    now = int(time.time())
    head = b64(json.dumps({'alg': 'HS256', 'typ': 'JWT'}).encode())
    body = b64(json.dumps({'iss': KEY, 'nbf': now - 5, 'exp': now + 3600, 'sub': 'loadtest', 'video': grants}).encode())
    sig = b64(hmac.new(SECRET.encode(), f'{head}.{body}'.encode(), hashlib.sha256).digest())
    return f'{head}.{body}.{sig}'


def twirp(method, payload):
    req = urllib.request.Request(
        f'http://127.0.0.1:7880/twirp/livekit.RoomService/{method}', data=json.dumps(payload).encode(),
        headers={'Content-Type': 'application/json',
                 'Authorization': 'Bearer ' + jwt({'roomCreate': True, 'roomList': True, 'roomAdmin': True})})
    return json.load(urllib.request.urlopen(req, timeout=10))


def cg(name):
    cid = subprocess.check_output(['docker', 'inspect', '-f', '{{.Id}}', name]).decode().strip()
    return f'/sys/fs/cgroup/system.slice/docker-{cid}.scope'


def cpu_usec(path):
    for line in open(path + '/cpu.stat'):
        if line.startswith('usage_usec'):
            return int(line.split()[1])
    return 0


def mem(path):
    return int(open(path + '/memory.current').read())


def oom(path):
    for line in open(path + '/memory.events'):
        if line.startswith('oom_kill '):
            return int(line.split()[1])
    return 0


def host_cpu():
    return list(map(int, open('/proc/stat').readline().split()[1:]))


def udp():
    lines = [l.split() for l in open('/proc/net/snmp') if l.startswith('Udp:')]
    return dict(zip(lines[0][1:], map(int, lines[1][1:])))


def net(iface):
    for line in open('/proc/net/dev'):
        if line.strip().startswith(iface + ':'):
            f = line.split(':')[1].split()
            return int(f[0]), int(f[8])
    return 0, 0


TICK = os.sysconf('SC_CLK_TCK')


def live_meeting():
    # Код 1 у active-meetings.sh — идут встречи людей (комнаты тестера lt-* ядру не известны и сюда не попадают).
    return subprocess.run([REPO + '/backlog/bin/active-meetings.sh'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 1


def proc_cpu(pids):
    t = 0
    for p in pids:
        try:
            f = open(f'/proc/{p}/stat').read().rsplit(')', 1)[1].split()
            t += int(f[11]) + int(f[12])
        except OSError:
            pass
    return t / TICK


def parse_log(path):
    txt = re.sub(r'\x1b\[[0-9;]*m', '', open(path, errors='replace').read())
    out = {'tracks': 0, 'expected': 0, 'mbps': 0.0, 'lost': 0, 'loss_pct': None, 'errors': 0, 'summary': False}
    m = re.search(r'│\s*Total\s*│\s*(\d+)/(\d+)\s*│\s*([\d.]+)(k|m)bps[^│]*│\s*(\d+)\s*\(([\d.]+)%\)\s*│\s*(\d+)', txt)
    if m:
        out.update(tracks=int(m[1]), expected=int(m[2]), mbps=float(m[3]) / (1000 if m[4] == 'k' else 1), lost=int(m[5]),
                   loss_pct=float(m[6]), errors=int(m[7]), summary=True)
    out['could_not'] = len(re.findall(r'(?i)could not|error|failed|timeout', txt))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('name')
    ap.add_argument('--duration', type=int, default=60)
    ap.add_argument('--warmup', type=int, default=20)
    ap.add_argument('--rooms', type=int, default=1)
    ap.add_argument('--max-participants', type=int, default=0)
    ap.add_argument('--stagger', type=float, default=0.2)
    ap.add_argument('--url', default='ws://127.0.0.1:7880')
    argv = sys.argv[1:]
    i = argv.index('--') if '--' in argv else len(argv)
    a = ap.parse_args(argv[:i])
    lk = argv[i + 1:]
    cgs = {k: cg(v) for k, v in CONTAINERS.items()}
    rooms = [f'lt-{a.name}-{i}' for i in range(a.rooms)]
    if a.max_participants:
        for r in rooms:
            twirp('CreateRoom', {'name': r, 'max_participants': a.max_participants, 'empty_timeout': 120, 'departure_timeout': 10})
    oom0 = oom(cgs['sfu'])
    procs, logs = [], []
    penv = {**os.environ, 'LIVEKIT_API_KEY': KEY, 'LIVEKIT_API_SECRET': SECRET}
    t0 = time.time()
    snap = lambda: (time.time(), {k: cpu_usec(p) for k, p in cgs.items()}, host_cpu(), net('lo'), udp(),
                    proc_cpu([p.pid for p in procs]))
    prev = snap()
    samples = []

    def sample():
        nonlocal prev
        now = snap()
        dt = now[0] - prev[0]
        hc = [x - y for x, y in zip(now[2], prev[2])]
        tot = sum(hc[:8]) or 1
        s = {'t': round(now[0] - t0, 1), 'sfu_mem_mib': round(mem(cgs['sfu']) / 2**20, 1),
             'host_busy_pct': round(100 * (tot - hc[3] - hc[4]) / tot, 1), 'host_softirq_pct': round(100 * hc[6] / tot, 1),
             'host_steal_pct': round(100 * hc[7] / tot, 1),
             'lo_mbps': round((now[3][0] - prev[3][0]) * 8 / dt / 1e6, 1),
             'tester_cores': round((now[5] - prev[5]) / dt, 2),
             'udp_rcvbuf_err': now[4].get('RcvbufErrors', 0) - prev[4].get('RcvbufErrors', 0),
             'udp_sndbuf_err': now[4].get('SndbufErrors', 0) - prev[4].get('SndbufErrors', 0),
             'udp_in_err': now[4].get('InErrors', 0) - prev[4].get('InErrors', 0)}
        for k in cgs:
            s[k + '_cores'] = round((now[1][k] - prev[1][k]) / 1e6 / dt, 3)
        samples.append(s)
        prev = now

    last = time.time()
    for r in rooms:
        lf = open(os.path.join(OUT, f'{a.name}-{r}.log'), 'w')
        logs.append(lf)
        procs.append(subprocess.Popen(['lk', 'load-test', '--url', a.url, '--room', r, '--duration', f'{a.duration}s'] + lk,
                                      stdout=lf, stderr=subprocess.STDOUT, env=penv))
        time.sleep(a.stagger)
        if time.time() - last >= 2:
            sample(); last = time.time()
    started = time.time() - t0
    aborted = False
    guard_at = time.time()
    while any(p.poll() is None for p in procs):
        time.sleep(2)
        sample()
        if time.time() - guard_at >= 6:
            guard_at = time.time()
            if live_meeting():
                aborted = True
                for p in procs:
                    if p.poll() is None:
                        p.terminate()
                break
    if aborted:
        print(json.dumps({'name': a.name, 'aborted': 'живая встреча — тест остановлен'}, ensure_ascii=False))
        sys.exit(3)
    for f in logs:
        f.close()
    # Первый тестер стартовал в t≈0 и уйдёт в t=duration: окно замера — от конца разгона+прогрева до ухода первого.
    lo, hi = started + a.warmup, a.duration - 3
    win = [s for s in samples if lo <= s['t'] <= hi] or samples
    avg = lambda k: round(sum(s[k] for s in win) / len(win), 3)
    parsed = [parse_log(os.path.join(OUT, f'{a.name}-{r}.log')) for r in rooms]
    tracks, expected = sum(p['tracks'] for p in parsed), sum(p['expected'] for p in parsed)
    res = {'name': a.name, 'rooms': a.rooms, 'lk': lk, 'duration': a.duration, 'ramp_s': round(started, 1),
           'sfu_cores_avg': avg('sfu_cores'), 'sfu_cores_max': max(s['sfu_cores'] for s in win),
           'sfu_mem_peak_mib': max(s['sfu_mem_mib'] for s in samples), 'sfu_mem_end_mib': samples[-1]['sfu_mem_mib'] if samples else 0,
           'sfu_cores_first': round(sum(s['sfu_cores'] for s in win[:3]) / max(1, len(win[:3])), 2), 'sfu_cores_last': round(sum(s['sfu_cores'] for s in win[-3:]) / max(1, len(win[-3:])), 2),
           'sfu_oom_kills': oom(cgs['sfu']) - oom0,
           'core_cores_avg': avg('core_cores'), 'pg_cores_avg': avg('pg_cores'), 'redis_cores_avg': avg('redis_cores'),
           'tester_cores_avg': avg('tester_cores'), 'host_busy_avg': avg('host_busy_pct'),
           'host_softirq_avg': avg('host_softirq_pct'), 'host_steal_avg': avg('host_steal_pct'), 'lo_mbps_avg': avg('lo_mbps'),
           'udp_rcvbuf_err': sum(s['udp_rcvbuf_err'] for s in samples), 'udp_sndbuf_err': sum(s['udp_sndbuf_err'] for s in samples),
           'udp_in_err': sum(s['udp_in_err'] for s in samples),
           'rooms_with_summary': sum(p['summary'] for p in parsed), 'tracks': tracks, 'tracks_expected': expected,
           'sub_mbps_total': round(sum(p['mbps'] for p in parsed), 1), 'pkts_lost': sum(p['lost'] for p in parsed),
           'loss_pct_max_room': max([p['loss_pct'] or 0 for p in parsed] or [0]), 'tester_errors': sum(p['errors'] for p in parsed),
           'samples': samples}
    json.dump(res, open(os.path.join(OUT, a.name + '.json'), 'w'), indent=1)
    # Логи комнат нужны только при разборе сбоя: без потерь и ошибок — убрать, чтобы не копить тысячи файлов.
    if res['tester_errors'] == 0 and res['pkts_lost'] == 0 and res['rooms_with_summary'] == a.rooms and tracks == expected:
        for r in rooms:
            os.remove(os.path.join(OUT, f'{a.name}-{r}.log'))
    print(json.dumps({k: v for k, v in res.items() if k != 'samples'}, ensure_ascii=False))


if __name__ == '__main__':
    main()
