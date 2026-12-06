#!/usr/bin/env python3
"""Сводка слоя D (настоящие браузеры): results/q-*.json → таблица «что видит человек»."""
import glob, json, os, statistics as st, sys


def phase(before, after):
    """before/after — списки снимков по страницам. Возвращает показатели по всем принятым видеопотокам."""
    rows, audio, out, rtt = [], [], [], []
    for b, a in zip(before, after):
        dt = (a['at'] - b['at']) / 1000 or 1
        bi = {x['id']: x for x in b['inVideo']}
        for x in a['inVideo']:
            p = bi.get(x['id'])
            if not p or x['framesDecoded'] - p['framesDecoded'] <= 0:
                continue
            recv = x['packetsReceived'] - p['packetsReceived']
            lost = x['packetsLost'] - p['packetsLost']
            emitted = x['jitterBufferEmittedCount'] - p['jitterBufferEmittedCount']
            rows.append({
                'fps': (x['framesDecoded'] - p['framesDecoded']) / dt,
                'freezes': x['freezeCount'] - p['freezeCount'],
                'freeze_s': x['totalFreezesDuration'] - p['totalFreezesDuration'],
                'dropped': x['framesDropped'] - p['framesDropped'],
                'loss_pct': 100 * lost / max(1, recv + lost),
                'nack': x['nackCount'] - p['nackCount'], 'pli': x['pliCount'] - p['pliCount'],
                'jb_ms': 1000 * (x['jitterBufferDelay'] - p['jitterBufferDelay']) / emitted if emitted > 0 else 0,
                'mbps': (x['bytesReceived'] - p['bytesReceived']) * 8 / dt / 1e6,
                'h': x['height'], 'codec': x['codec'].replace('video/', ''), 'dt': dt,
            })
        ba = {x['id']: x for x in b['inAudio']}
        for x in a['inAudio']:
            p = ba.get(x['id'])
            if not p:
                continue
            total = x['totalSamplesReceived'] - p['totalSamplesReceived']
            if total > 0:
                audio.append(100 * (x['concealedSamples'] - p['concealedSamples']) / total)
        bo = {x['id']: x for x in b['outVideo']}
        for x in a['outVideo']:
            p = bo.get(x['id'])
            if not p or x['framesEncoded'] - p['framesEncoded'] <= 0:
                continue
            out.append({'fps': (x['framesEncoded'] - p['framesEncoded']) / dt, 'mbps': (x['bytesSent'] - p['bytesSent']) * 8 / dt / 1e6,
                        'h': x['height'], 'codec': x['codec'].replace('video/', ''), 'enc': x['encoder'], 'limit': x['limitation'],
                        'mode': x.get('scalabilityMode', ''),
                        'rtx_pct': 100 * (x['retransmittedPacketsSent'] - p['retransmittedPacketsSent']) / max(1, x['packetsSent'] - p['packetsSent'])})
        if a.get('pair'):
            rtt.append(a['pair']['rtt'] * 1000)
    return rows, audio, out, rtt


def line(tag, rows, audio, out, rtt):
    if not rows:
        return f'  {tag}: принятых видеопотоков нет'
    med = lambda k: st.median(r[k] for r in rows)
    mn = lambda k: min(r[k] for r in rows)
    mx = lambda k: max(r[k] for r in rows)
    dur = st.mean(r['dt'] for r in rows)
    codecs = sorted({r['codec'] for r in rows})
    s = (f"  {tag}: потоков {len(rows)}, кодек {'/'.join(codecs)}, высота {int(mn('h'))}–{int(mx('h'))}, "
         f"fps мед {med('fps'):.1f} (мин {mn('fps'):.1f}), замираний {sum(r['freezes'] for r in rows)} "
         f"(сумм. {sum(r['freeze_s'] for r in rows):.1f} с, {100 * sum(r['freeze_s'] for r in rows) / (dur * len(rows)):.2f}% времени), "
         f"потери макс {mx('loss_pct'):.2f}%, NACK {sum(r['nack'] for r in rows)}, PLI {sum(r['pli'] for r in rows)}, "
         f"буфер мед {med('jb_ms'):.0f} мс (макс {mx('jb_ms'):.0f}), {med('mbps'):.2f} Мбит/с на поток")
    if audio:
        s += f"; звук: скрыто {st.mean(audio):.2f}% (макс {max(audio):.2f}%)"
    if out:
        lim = sorted({o['limit'] for o in out})
        s += (f"\n     отправка: {'/'.join(sorted({o['codec'] for o in out}))} {'/'.join(sorted({o['enc'] for o in out}))} "
              f"{'/'.join(sorted({o['mode'] for o in out if o['mode']}))}, высота {int(min(o['h'] for o in out))}–{int(max(o['h'] for o in out))}, "
              f"fps мед {st.median(o['fps'] for o in out):.1f}, {st.median(o['mbps'] for o in out):.2f} Мбит/с, "
              f"ограничение {'/'.join(lim)}, RTX макс {max(o['rtx_pct'] for o in out):.2f}%")
    if rtt:
        s += f"; RTT мед {st.median(rtt):.0f} мс"
    return s


for f in sorted(glob.glob((sys.argv[1] if len(sys.argv) > 1 else '/opt/cord-ops/nt/results') + '/q-*.json'), key=os.path.getmtime):
    d = json.load(open(f))
    joins = [t['joinMs'] for t in d['timing']]
    first = [t['firstFrameMs'] for t in d['timing'] if t['firstFrameMs']]
    print(f"{d['label']}: {d['n']} чел.; вход мед {st.median(joins):.0f} мс (макс {max(joins)}); "
          + (f"первый кадр мед {st.median(first):.0f} мс (макс {max(first)})" if first else 'первый кадр —'))
    print(line(f"камеры {d['seconds']} с", *phase(d['camerasBefore'], d['camerasAfter'])))
    if d.get('screenAfter'):
        print(line(f"с показом экрана {d['screenSeconds']} с" + ('' if d.get('screenOk') else ' (ЭКРАН НЕ ПОЯВИЛСЯ)'), *phase(d['screenBefore'], d['screenAfter'])))
