#!/usr/bin/env python3
"""Сводка зонда музыки (music.probe.spec.ts.txt): <метка>.json → критерии «прошёл / не прошёл» и замеры.

    python3 -I analyze_music.py ИТОГ.json [ИТОГ.json ...]

Рядом с каждым итогом пишется <метка>.summary.json — те же числа для отчёта.

Время всех событий — часы этой машины (оба браузера на ней): момент, когда отсчёт уходит в устройство вывода
(`getOutputTimestamp`). Расхождение слушателей — по одним и тем же щелчкам файла (трек, секунда файла); живая
дорожка — по ближайшему щелчку (сдвиг известен с точностью до целой секунды, целая часть — по старту после «играть»).
"""

import json
import os
import statistics as st
import sys

GUARD_MS = 3000  # без первых 3 с после старта или перемотки
CLICK_MAX_MS = 40
CLICK_MEDIAN_MS = 15
START_MS = 100
PAUSE_MS = 100
TAIL_EARLY_MS = 50
OVERLAP_SLACK_MS = 6  # шаг анализатора 64 отсчёта и подстановка — ≈ 1–2 мс; больше — уже наложение


def fmt(x, unit="мс", digits=0):
    if x is None:
        return "—"
    return f"{x:.{digits}f} {unit}".strip()


def verdict(ok):
    if ok is None:
        return "нет данных"
    return "прошёл" if ok else "НЕ ПРОШЁЛ"


class Listener:
    def __init__(self, raw, index):
        self.name = raw.get("name") or f"слушатель {index + 1}"
        self.parts = [p for p in raw.get("parts", []) if p]
        self.taps = []
        for n, part in enumerate(self.parts):
            ctx = {c["id"]: c for c in part.get("contexts", [])}
            for tap in part.get("taps", []):
                tap = dict(tap)
                tap["part"] = n
                tap["context"] = ctx.get(tap.get("ctx"), {})
                if tap["kind"] == "element":
                    infer_seconds(tap)
                self.taps.append(tap)
        self.modes = sorted((m for p in self.parts for m in p.get("modes", [])), key=lambda m: m["at"])
        self.errors = [e for p in self.parts for e in p.get("errors", [])]
        self.contexts = [c for p in self.parts for c in p.get("contexts", [])]

    def element_events(self, kind, t0=None, t1=None, track=None):
        out = []
        for tap in self.taps:
            if tap["kind"] != "element":
                continue
            for e in tap["events"]:
                if e["type"] != kind:
                    continue
                if t0 is not None and e["at"] < t0 or t1 is not None and e["at"] > t1:
                    continue
                if track is not None and (e.get("track") or tap.get("trackId")) != track:
                    continue
                out.append({**e, "tap": tap["id"], "part": tap["part"], "track": e.get("track") or tap.get("trackId")})
        return sorted(out, key=lambda e: e["at"])

    def stream_taps(self, part=None):
        return [t for t in self.taps if t["kind"] == "stream" and (part is None or t["part"] == part)]

    def music_stream(self, t0, t1):
        """Отвод живой дорожки бота: тот, где больше всего щелчков в окне."""
        best, count = None, 0
        for tap in self.stream_taps():
            n = sum(1 for e in tap["events"] if e["type"] == "c" and t0 <= e["at"] <= t1)
            if n > count:
                best, count = tap, n
        return best

    def mode_at(self, t):
        mode = None
        for m in self.modes:
            if m["at"] > t:
                break
            mode = m["mode"]
        return mode

    def modes_in(self, t0, t1):
        seen = {self.mode_at(t0)}
        seen.update(m["mode"] for m in self.modes if t0 <= m["at"] <= t1)
        return seen

    def element_media(self, track):
        out = []
        for tap in self.taps:
            if tap["kind"] == "element" and tap.get("trackId") == track:
                out.extend(dict(m, tap=tap["id"]) for m in tap.get("media", []))
        return sorted(out, key=lambda m: m["at"])

    def samples(self, t0, t1):
        return [
            s for tap in self.taps if tap["kind"] == "element" for s in tap.get("samples", []) if t0 <= s["at"] <= t1
        ]


BREAKS = {"seeking", "pause()", "play()", "load()", "emptied", "waiting"}


def infer_seconds(tap):
    """Щелчок без секунды файла (снимки места до и после разошлись) — от предыдущего щелчка того же элемента,
    если между ними не было ни перемотки, ни остановки."""
    prev = None
    breaks = sorted(m["at"] for m in tap.get("media", []) if m["type"] in BREAKS)
    for e in tap["events"]:
        if e["type"] != "c":
            continue
        if e.get("k") is None and prev is not None and not any(prev["at"] - 100 <= t <= e["at"] for t in breaks):
            gap = (e["at"] - prev["at"]) / 1000
            if abs(gap - round(gap)) < 0.1:
                e["k"] = prev["k"] + round(gap)
                e["inferred"] = True
        if e.get("k") is not None:
            prev = e


def first_clicks(li, t0, t1):
    """(трек, секунда файла) → момент; повтор той же секунды (остаток щелчка после паузы) — первый."""
    out = {}
    for e in li.element_events("c", t0, t1):
        if e.get("k") is not None:
            out.setdefault((e["track"], e["k"]), e["at"])
    return out


def pair_clicks(a, b, t0, t1):
    """Одни и те же щелчки файла у двух слушателей локального плеера: ключ — (трек, секунда файла)."""
    ca = first_clicks(a, t0, t1)
    cb = first_clicks(b, t0, t1)
    return [cb[key] - ca[key] for key in sorted(set(ca) & set(cb), key=lambda key: ca[key])]


def nearest_offsets(ref_clicks, other_clicks, limit=500):
    """Сдвиг каждого щелчка `other` от ближайшего щелчка `ref`, в пределах ±limit мс (по модулю секунды)."""
    out = []
    refs = sorted(ref_clicks)
    for t in other_clicks:
        if not refs:
            break
        near = min(refs, key=lambda r: abs(r - t))
        if abs(near - t) <= limit:
            out.append(t - near)
    return out


def click_stats(d):
    if not d:
        return None
    absd = [abs(x) for x in d]
    q = sorted(absd)
    return {
        "n": len(d),
        "median": round(st.median(d), 1),
        "medianAbs": round(st.median(absd), 1),
        "p95Abs": round(q[min(len(q) - 1, int(0.95 * len(q)))], 1),
        "maxAbs": round(max(absd), 1),
        "min": round(min(d), 1),
        "max": round(max(d), 1),
    }


def resolve(mod, target):
    """Сдвиг по модулю секунды → ближайший к `target` из mod + n·1000."""
    if mod is None or target is None:
        return mod
    return mod + round((target - mod) / 1000) * 1000


def side(x):
    """Сдвиг живой дорожки от файла словами: плюс — позади, минус — впереди."""
    if x is None:
        return "—"
    return f"позади на {x:.0f} мс" if x >= 0 else f"впереди на {-x:.0f} мс"


def first(events, after, before=None):
    for e in events:
        if e["at"] >= after and (before is None or e["at"] <= before):
            return e
    return None


def last(events, after, before):
    found = None
    for e in events:
        if after <= e["at"] <= before:
            found = e
    return found


def bot_packets(before, after):
    """Прирост принятых пакетов дорожки бота за фазу. Дорожка бота — та, где отвод слышал щелчки, или «тяжёлая»."""
    music = set(before.get("musicTracks", [])) | set(after.get("musicTracks", []))
    rows_before = {r["id"]: r for r in before.get("rows", [])}

    def is_bot(row):
        if row.get("track") in music:
            return True
        packets = row.get("packetsReceived") or 0
        return packets > 50 and (row.get("bytesReceived") or 0) / packets > 250

    grow = 0
    seen = False
    for row in after.get("rows", []):
        if not is_bot(row) and not is_bot(rows_before.get(row["id"], {})):
            continue
        seen = True
        grow += (row.get("packetsReceived") or 0) - (rows_before.get(row["id"], {}).get("packetsReceived") or 0)
    return grow if seen else 0


def analyze(path):
    data = json.load(open(path))
    label = data.get("label")
    listeners = [Listener(raw, i) for i, raw in enumerate(data.get("listeners") or [])]
    if len(listeners) < 2:
        print(f"{label}: нет данных слушателей — зонд упал до сбора ({data.get('debug')})")
        return None
    a, b = listeners
    phases = {p["name"]: p for p in data.get("phases", [])}
    commands = data.get("commands", [])
    tracks = data.get("tracks", [])
    offsets = data.get("offsets", [])
    server_offset = next((o["best"]["offset"] for o in offsets if o.get("best")), None)
    feed = [f for f in data.get("feed", []) if f.get("state")]

    def local_anchor(clock):
        if not clock or server_offset is None:
            return None
        return clock["anchor"] - server_offset

    def command_in(name, action, nth=0):
        p = phases.get(name)
        if not p:
            return None
        found = [c for c in commands if c["action"] == action and p["start"] - 50 <= c["sent"] <= p["end"]]
        return found[nth] if len(found) > nth else None

    summary = {
        "label": label,
        "node": data.get("node"),
        "mediaNode": data.get("mediaNode"),
        "criteria": [],
        "starts": [],
        "windows": {},
    }
    crit = summary["criteria"]

    def criterion(what, phase, value, ok, limit):
        crit.append({"what": what, "phase": phase, "value": value, "ok": ok, "limit": limit})

    print(
        f"\n=== {label}: узел встречи {data.get('mediaNode')} → {data.get('mediaNodeEnd')}, файл {data['file']['name']} "
        f"({data['file']['bytes'] / 1e6:.1f} МБ), треки A/B/C = {', '.join(t[:8] for t in tracks)}"
    )
    if server_offset is not None:
        print(
            "смещение часов службы: "
            + ", ".join(
                f"{o['tag']} {o['best']['offset']:+.1f} мс (оборот {o['best']['rtt']} мс)"
                for o in offsets
                if o.get("best")
            )
        )
    for li in listeners:
        meet = [c for c in li.contexts if (c.get("opts") or {}).get("sampleRate") == 48000]
        lat = ", ".join(
            f"outputLatency {c.get('outputLatency')} с, baseLatency {round(c.get('baseLatency') or 0, 4)} с"
            for c in meet[:1]
        )
        print(
            f"{li.name}: отводов {len(li.taps)} (элементов {sum(t['kind'] == 'element' for t in li.taps)}), контекст встречи: {lat or '—'}"
            + (f"; ошибки зонда: {li.errors[:3]}" if li.errors else "")
        )

    # ── Окна без действий: расхождение, провалы, режим, двойной звук ──
    starts = []  # (имя, команда/часы, трек, момент «после», якорь)
    a_first = a.element_events("s", track=tracks[0] if tracks else None)
    b_first = b.element_events("s", track=tracks[0] if tracks else None)
    clock0 = next(
        (
            f["state"]["clock"]
            for f in feed
            if f["state"].get("clock") and f["state"]["clock"]["trackId"] == (tracks[0] if tracks else None)
        ),
        None,
    )
    if a_first and b_first:
        starts.append(
            ("первый старт (бот вошёл)", clock0, tracks[0], min(a_first[0]["at"], b_first[0]["at"]) - 1, None)
        )
    for name, phase, action, nth, track in [
        ("seek на 30 с", "seek", "seek", 0, 0),
        ("seek на 15 с под потерями 5 %", "loss5", "seek", 0, 0),
        ("play после паузы", "pause", "play", 0, 0),
        ("skip A → B", "skip", "skip", 0, 1),
        ("seek B к концу", "end", "seek", 0, 1),
    ]:
        c = command_in(phase, action, nth)
        if c and len(tracks) > track:
            starts.append((name, c["clock"], tracks[track], c["sent"], c))
    # Естественный переход B → C: часы C пришли лентой, команды нет.
    end_phase = phases.get("end")
    if end_phase and len(tracks) > 2:
        clockC = next(
            (f for f in feed if f["state"].get("clock") and f["state"]["clock"]["trackId"] == tracks[2]), None
        )
        if clockC:
            starts.append(("естественный переход B → C", clockC["state"]["clock"], tracks[2], end_phase["start"], None))

    start_moments = []
    for name, clock, track, after, cmd in starts:
        sa = first(a.element_events("s", track=track), after)
        sb = first(b.element_events("s", track=track), after)
        anchor = local_anchor(clock)
        row = {"name": name, "track": track[:8], "anchor": anchor}
        if sa and sb:
            moment = max(sa["at"], sb["at"])
            start_moments.append(moment)
            row.update(
                diff=round(sb["at"] - sa["at"], 1),
                vsAnchor=[
                    round(sa["at"] - anchor, 1) if anchor else None,
                    round(sb["at"] - anchor, 1) if anchor else None,
                ],
            )
            if cmd:
                row["fromCommand"] = [round(sa["at"] - cmd["sent"]), round(sb["at"] - cmd["sent"])]
            after3 = click_stats(pair_clicks(a, b, moment + GUARD_MS, moment + GUARD_MS + 3000))
            row["after3s"] = after3
            ok = abs(row["diff"]) <= START_MS and (after3 is not None and after3["maxAbs"] <= CLICK_MAX_MS)
            criterion(
                "Старт: разница toneStart; через 3 с ≤ 40 мс",
                name,
                f"{row['diff']:+.1f} мс; через 3 с макс {after3['maxAbs'] if after3 else '—'} мс",
                ok,
                "≤ 100 мс; ≤ 40 мс",
            )
        else:
            criterion(
                "Старт: разница toneStart; через 3 с ≤ 40 мс",
                name,
                "нет старта у слушателя",
                False,
                "≤ 100 мс; ≤ 40 мс",
            )
        summary["starts"].append(row)

    print("\nСтарты (момент, когда тон появился у каждого; относительно якоря часов `anchor`):")
    for row in summary["starts"]:
        if "diff" in row:
            va = row["vsAnchor"]
            fc = f", от команды {row['fromCommand'][0]} / {row['fromCommand'][1]} мс" if row.get("fromCommand") else ""
            a3 = row["after3s"]
            print(
                f"  {row['name']}: разница {row['diff']:+.1f} мс; от якоря {fmt(va[0], '', 1)} / {fmt(va[1], '', 1)} мс{fc}; "
                f"через 3 с: {('макс ' + str(a3['maxAbs']) + ' мс, щелчков ' + str(a3['n'])) if a3 else 'щелчков нет'}"
            )
        else:
            print(f"  {row['name']}: старт не найден")

    for name in ["base", "loss2", "loss5"]:
        p = phases.get(name)
        if not p:
            continue
        t0, t1 = p["start"], p["end"]
        for m in start_moments:
            if t0 - 1000 <= m <= t1:
                t0 = max(t0, m + GUARD_MS)
        d = pair_clicks(a, b, t0, t1)
        s = click_stats(d)
        win = {"from": t0, "to": t1, "clicks": s}
        ok = s is not None and s["maxAbs"] <= CLICK_MAX_MS and s["medianAbs"] <= CLICK_MEDIAN_MS
        criterion(
            "Расхождение слушателей по щелчкам",
            name,
            f"макс {s['maxAbs']} мс, медиана модуля {s['medianAbs']} мс, n={s['n']}" if s else "щелчков нет",
            ok,
            "каждое ≤ 40, медиана ≤ 15 мс",
        )
        drops = []
        for li in (a, b):
            ends = li.element_events("e", t0, t1)
            starts_ = li.element_events("s", t0, t1 + 5000)
            lost = []
            for e in ends:
                back = first([s_ for s_ in starts_ if s_["tap"] == e["tap"]], e["at"])
                lost.append(round(back["at"] - e["at"], 1) if back else None)
            waiting = [
                m
                for t in li.taps
                if t["kind"] == "element"
                for m in t.get("media", [])
                if m["type"] == "waiting" and t0 <= m["at"] <= t1
            ]
            ahead = [s_["ahead"] for s_ in li.samples(t0, t1) if not s_["paused"]]
            drops.append(
                {
                    "count": len(ends),
                    "ms": lost,
                    "waiting": len(waiting),
                    "aheadMin": min(ahead) if ahead else None,
                    "aheadMed": st.median(ahead) if ahead else None,
                }
            )
        win["drops"] = drops
        criterion(
            "Провалы тона по отсчётам",
            name,
            f"{drops[0]['count']} / {drops[1]['count']}",
            drops[0]["count"] == 0 and drops[1]["count"] == 0,
            "0",
        )
        summary["windows"][name] = win
        print(f"\n{name}: окно {(t1 - t0) / 1000:.0f} с; щелчки: {s}")
        for li, dr in zip((a, b), drops):
            print(
                f"  {li.name}: провалов {dr['count']} {dr['ms'] if dr['ms'] else ''}, ожиданий данных {dr['waiting']}, запас загрузки мин {dr['aheadMin']} с, мед {dr['aheadMed']} с"
            )

    # ── Пауза ──
    pause = command_in("pause", "pause")
    if pause:
        ea = first(a.element_events("e"), pause["sent"])
        eb = first(b.element_events("e"), pause["sent"])
        anchor = local_anchor(pause["clock"])
        if ea and eb:
            diff = eb["at"] - ea["at"]
            summary["pause"] = {
                "diff": round(diff, 1),
                "vsAnchor": [round(ea["at"] - anchor, 1), round(eb["at"] - anchor, 1)] if anchor else None,
                "fromCommand": [round(ea["at"] - pause["sent"]), round(eb["at"] - pause["sent"])],
            }
            criterion(
                "Пауза: разница toneEnd",
                "pause",
                f"{diff:+.1f} мс (от якоря {summary['pause']['vsAnchor']}, от команды {summary['pause']['fromCommand']} мс)",
                abs(diff) <= PAUSE_MS,
                "≤ 100 мс",
            )
        else:
            criterion("Пауза: разница toneEnd", "pause", "нет toneEnd", False, "≤ 100 мс")

    # ── Двойной звук и режим ──
    local_phases = ["base", "seek", "loss2", "loss5", "pause", "skip", "end"]
    grow = {}
    for name in local_phases + ["mixed", "mixed-seek", "mixed-pause"]:
        p = phases.get(name)
        if not p:
            continue
        g = [bot_packets(p["before"][i], p["after"][i]) for i in (0, 1)]
        grow[name] = g
        if name in local_phases:
            criterion(
                "Двойной звук: пакеты дорожки бота у local",
                name,
                f"{g[0]} / {g[1]}",
                g[0] == 0 and g[1] == 0,
                "не растёт",
            )
        else:
            criterion(
                "Двойной звук: пакеты дорожки бота у local",
                name,
                f"{g[0]} (слушатель 1, local)",
                g[0] == 0,
                "не растёт",
            )
    summary["botPackets"] = grow
    modes = {}
    fallbacks = []
    for name in local_phases:
        p = phases.get(name)
        if not p:
            continue
        seen = [sorted(map(str, li.modes_in(p["start"], p["end"]))) for li in (a, b)]
        modes[name] = seen
        criterion(
            "Режим local у обоих, без откатов",
            name,
            f"{'/'.join(seen[0])} · {'/'.join(seen[1])}",
            all(s == ["local"] for s in seen),
            "local",
        )
    for name in ["mixed", "mixed-seek", "mixed-pause"]:
        p = phases.get(name)
        if p:
            seen = [sorted(map(str, li.modes_in(p["start"], p["end"]))) for li in (a, b)]
            modes[name] = seen
            criterion(
                "Режим: слушатель 1 local, слушатель 2 live",
                name,
                f"{'/'.join(seen[0])} · {'/'.join(seen[1])}",
                seen[0] == ["local"] and seen[1] == ["live"],
                "local · live",
            )
    local_since = next((m["at"] for m in a.modes if m["mode"] == "local"), None)
    end_local = phases.get("end", {}).get("end")
    for li in (a, b):
        if local_since and end_local:
            fallbacks.extend(
                (li.name, m["at"], m["mode"])
                for m in li.modes
                if local_since < m["at"] <= end_local and m["mode"] != "local"
            )
    summary["modes"] = modes
    summary["fallbacks"] = fallbacks

    # ── Хвост и стык ──
    seams = {}
    skip = command_in("skip", "skip")
    if skip and len(tracks) > 1:
        row = []
        for li in (a, b):
            eA = last(li.element_events("e", track=tracks[0]), skip["sent"], skip["sent"] + 10000)
            sB = first(li.element_events("s", track=tracks[1]), skip["sent"])
            row.append(
                {
                    "cutAfterCommand": round(eA["at"] - skip["sent"]) if eA else None,
                    "gap": round(sB["at"] - eA["at"], 1) if eA and sB else None,
                }
            )
        seams["skip"] = row
        overlap = [r["gap"] is not None and r["gap"] < -OVERLAP_SLACK_MS for r in row]
        criterion(
            "Стык на skip: тоны не накладываются",
            "skip",
            f"пауза между треками {row[0]['gap']} / {row[1]['gap']} мс",
            not any(overlap) and all(r["gap"] is not None for r in row),
            "без наложения",
        )
    seek_end = command_in("end", "seek")
    duration_b = next(
        (t["duration"] for f in feed for t in f["state"].get("queue", []) if len(tracks) > 1 and t["id"] == tracks[1]),
        150,
    )
    if seek_end and len(tracks) > 2:
        row = []
        for li in (a, b):
            clicks = {
                e.get("k"): e["at"]
                for e in li.element_events("c", seek_end["sent"], seek_end["sent"] + 40000, track=tracks[1])
            }
            ks = sorted(k for k in clicks if k is not None)
            eB = last(li.element_events("e", track=tracks[1]), seek_end["sent"] + GUARD_MS, seek_end["sent"] + 40000)
            sC = first(li.element_events("s", track=tracks[2]), seek_end["sent"] + GUARD_MS)
            expected = None
            if len(ks) >= 2:
                k1, k0 = ks[-1], ks[-2]
                per = (clicks[k1] - clicks[k0]) / (k1 - k0)
                expected = clicks[k1] + per * (duration_b - k1)
            media = li.element_media(tracks[1])
            ended = any(m["type"] == "ended" for m in media if m["at"] >= seek_end["sent"])
            stop = next(
                (m for m in media if m["type"] in ("pause()", "load()") and m["at"] >= seek_end["sent"] + GUARD_MS),
                None,
            )
            row.append(
                {
                    "lastClick": ks[-1] if ks else None,
                    "early": round(expected - eB["at"], 1) if expected and eB else None,
                    "gap": round(sC["at"] - eB["at"], 1) if sC and eB else None,
                    "ended": ended,
                    "stoppedLeft": round(stop["dur"] - stop["ct"], 3) if stop and stop.get("dur") else None,
                    "cVsEnd": round(sC["at"] - expected, 1) if sC and expected else None,
                }
            )
        seams["natural"] = row
        ok_tail = all(r["early"] is not None and r["early"] <= TAIL_EARLY_MS for r in row)
        criterion(
            "Хвост на естественном конце: обрыв раньше конца файла",
            "end",
            f"{row[0]['early']} / {row[1]['early']} мс (ended: {row[0]['ended']} / {row[1]['ended']})",
            ok_tail,
            "≤ 50 мс",
        )
        ok_seam = all(r["gap"] is not None and r["gap"] >= -OVERLAP_SLACK_MS for r in row)
        criterion(
            "Стык на естественном конце: тоны не накладываются",
            "end",
            f"пауза между треками {row[0]['gap']} / {row[1]['gap']} мс",
            ok_seam,
            "без наложения",
        )
    summary["seams"] = seams

    # ── Смешанная фаза: живая дорожка против файла ──
    mixed = phases.get("mixed")
    if mixed:
        live = b.music_stream(mixed["start"], mixed["end"])
        if live:
            # Дорожку могли переподключить к контексту заново (новый отвод той же дорожки) — события всех таких отводов.
            live = dict(
                live,
                events=sorted(
                    (e for t in b.stream_taps() if t["streamTrack"] == live["streamTrack"] for e in t["events"]),
                    key=lambda e: e["at"],
                ),
            )
            host_clicks = [e["at"] for e in a.element_events("c", mixed["start"], mixed["end"])]
            live_clicks = [
                e["at"] for e in live["events"] if e["type"] == "c" and mixed["start"] <= e["at"] <= mixed["end"]
            ]
            d_mixed = click_stats(nearest_offsets(host_clicks, live_clicks))
            out = {"tap": live["id"], "mixed": d_mixed}
            mp = phases.get("mixed-pause")
            pause_c = command_in("mixed-pause", "pause")
            play_c = command_in("mixed-pause", "play")
            if mp and pause_c and play_c:
                le = [e for e in live["events"] if e["type"] == "e"]
                ls = [e for e in live["events"] if e["type"] == "s"]
                eF = first(a.element_events("e"), pause_c["sent"])
                sF = first(a.element_events("s"), play_c["sent"])
                eL = first(le, pause_c["sent"])
                sL = first(ls, play_c["sent"])
                before = nearest_offsets(
                    [e["at"] for e in a.element_events("c", pause_c["sent"] - 8000, pause_c["sent"])],
                    [
                        e["at"]
                        for e in live["events"]
                        if e["type"] == "c" and pause_c["sent"] - 8000 <= e["at"] <= pause_c["sent"]
                    ],
                )
                after = nearest_offsets(
                    [
                        e["at"]
                        for e in a.element_events("c", (sF["at"] if sF else play_c["sent"]) + GUARD_MS, mp["end"])
                    ],
                    [
                        e["at"]
                        for e in live["events"]
                        if e["type"] == "c" and (sF["at"] if sF else play_c["sent"]) + GUARD_MS <= e["at"] <= mp["end"]
                    ],
                )
                d1 = st.median(before) if before else None
                d2 = st.median(after) if after else None
                res = {
                    "eF": eF and eF["at"],
                    "eL": eL and eL["at"],
                    "sF": sF and sF["at"],
                    "sL": sL and sL["at"],
                    "d1mod": d1,
                    "d2mod": d2,
                }
                if eF and eL and sF and sL and d1 is not None and d2 is not None:
                    d2a = resolve(d2, sL["at"] - sF["at"])
                    d1a = resolve(d1, d2a)
                    res.update(
                        stopVsFile=round(eL["at"] - eF["at"], 1),
                        startVsFile=round(sL["at"] - sF["at"], 1),
                        lagBefore=round(d1a, 1),
                        lagAfter=round(d2a, 1),
                        jump=round((sL["at"] - sF["at"] - d2a) - (eL["at"] - eF["at"] - d1a), 1),
                        liveSilence=round(sL["at"] - eL["at"], 1),
                        fileSilence=round(sF["at"] - eF["at"], 1),
                        liveStopFromCommand=round(eL["at"] - pause_c["sent"]),
                        fileStopFromCommand=round(eF["at"] - pause_c["sent"]),
                        liveStartFromCommand=round(sL["at"] - play_c["sent"]),
                        fileStartFromCommand=round(sF["at"] - play_c["sent"]),
                    )
                    if d_mixed:
                        out["lagMixed"] = round(resolve(d_mixed["median"], d1a), 1)
                out["pausePlay"] = res
            summary["mixed"] = out
            print("\nСмешанная фаза (слушатель 1 — файл, слушатель 2 — живая дорожка):")
            print(f"  сдвиг живой дорожки от файла по щелчкам (по модулю секунды): {d_mixed}")
            pp = out.get("pausePlay", {})
            if "jump" in pp:
                print(
                    f"  живая дорожка относительно файла: {side(out.get('lagMixed'))} (фаза mixed), {side(pp['lagBefore'])} перед паузой, {side(pp['lagAfter'])} после «играть»"
                    f" → PUBLISHER_LEAD_MS ≈ {900 + pp['lagAfter']:.0f} мс вместо 900 (900 + сдвиг: плюс — живая позади)"
                )
                print(
                    f"  пауза: живая встала через {pp['liveStopFromCommand']} мс после команды, файл — через {pp['fileStopFromCommand']} мс (разница {pp['stopVsFile']:+.1f});"
                    f" «играть»: живая через {pp['liveStartFromCommand']} мс, файл через {pp['fileStartFromCommand']} мс (разница {pp['startVsFile']:+.1f})"
                )
                print(
                    f"  пауза → играть у живой дорожки: скачок места {pp['jump']:+.1f} мс (минус — повтор, плюс — пропуск); тишина живой {pp['liveSilence']} мс, файла {pp['fileSilence']} мс"
                )
            else:
                print(f"  пауза → играть: не хватает событий {pp}")
        else:
            print("\nСмешанная фаза: отвод живой дорожки не слышал щелчков")

    # ── Выдача файла и лента ──
    srv = data.get("server") or {}
    print("\nВыдача файла:")
    print(f"  curl (Range 0-99): {srv.get('curl')}")
    print(f"  с Accept-Encoding: {srv.get('range')}; чужой пропуск → {srv.get('badGrant')}")
    rng = srv.get("range") or {}
    criterion(
        "Выдача файла: 206, Content-Range, Accept-Ranges, без сжатия",
        "server",
        f"{rng.get('status')}, {rng.get('contentRange')}, {rng.get('acceptRanges')}, сжатие {rng.get('encoding')}",
        rng.get("status") == 206
        and bool(rng.get("contentRange"))
        and rng.get("acceptRanges") == "bytes"
        and not rng.get("encoding"),
        "206 · bytes · без Content-Encoding",
    )
    held = [f["at"] - f["sent"] for f in data.get("feed", []) if f.get("same") and f.get("wait") == 20]
    errors = [f for f in data.get("feed", []) if f.get("error") or (f.get("status") and f["status"] != 200)]
    print(
        f"  лента: ответов {len(data.get('feed', []))}, без изменений по сроку {len(held)} (держались {fmt(min(held) / 1000 if held else None, 'с', 1)} … {fmt(max(held) / 1000 if held else None, 'с', 1)}), ошибок {len(errors)}"
    )
    resp = data.get("responses") or []
    enc = {r.get("encoding") for r in resp}
    print(f"  запросов файла браузерами: {len(resp)}, коды {sorted({r['status'] for r in resp})}, сжатие {enc}")

    # ── Итог ──
    print("\nКритерии:")
    for c in crit:
        print(f"  [{verdict(c['ok']):>10}] {c['what']} · {c['phase']}: {c['value']} (порог {c['limit']})")
    if fallbacks:
        print(f"  откаты: {fallbacks}")
    out_path = os.path.splitext(path)[0] + ".summary.json"
    json.dump(summary, open(out_path, "w"), ensure_ascii=False, indent=1)
    return summary


if __name__ == "__main__":
    for item in sys.argv[1:] or []:
        analyze(item)
