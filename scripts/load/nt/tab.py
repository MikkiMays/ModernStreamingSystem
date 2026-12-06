#!/usr/bin/env python3
import json,glob,os,sys
d0=sys.argv[1] if len(sys.argv)>1 else 'results'
rows=[json.load(open(f)) for f in sorted(glob.glob(d0+'/*.json'), key=os.path.getmtime) if not os.path.basename(f).startswith('q-')]
print(f"{'имя':6} {'комн':>4} {'SFU ядер':>8} {'нач→кон':>9} {'макс':>5} {'пам МиБ':>7} {'Мбит lo':>8} {'тестер':>6} {'хост%':>5} {'sirq%':>5} {'подписки':>13} {'потери%':>7} {'udpErr':>6} {'ядро':>5} {'OOM':>3}")
for d in rows:
    if 'sfu_cores_avg' not in d: continue
    fl=f"{d.get('sfu_cores_first','')}→{d.get('sfu_cores_last','')}"
    print(f"{d['name']:6} {d['rooms']:>4} {d['sfu_cores_avg']:>8.2f} {fl:>9} {d['sfu_cores_max']:>5.2f} {d['sfu_mem_peak_mib']:>7.0f} {d['lo_mbps_avg']:>8.0f} {d['tester_cores_avg']:>6.2f} {d['host_busy_avg']:>5.1f} {d['host_softirq_avg']:>5.1f} {str(d['tracks'])+'/'+str(d['tracks_expected']):>13} {d['loss_pct_max_room']:>7.2f} {d['udp_rcvbuf_err']+d['udp_sndbuf_err']:>6} {d['core_cores_avg']:>5.2f} {d['sfu_oom_kills']:>3}")
