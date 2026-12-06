#!/usr/bin/env bash
# Туннели пульта к рабочим машинам флота (R208). Запускать на машине пульта от root. Порт = <префикс><цель>:
#   цели: 0 — node-exporter (19100), 1 — cAdvisor (19101), 2 — ядро Cord (8080), 4 — метрики шлюза (2019),
#   3 — метрики SFU (6789, пароль метрик LiveKit продукта), 5 — службы Cord (кинозал, музыка; 18100) — у машины с ядром.
#
# Список машин — вне git, в `.local/fleet-tunnels.json` (адреса машин в публичной репе не живут):
#   [{"id": "msk", "host": "<IP>", "key": "/root/.ssh/cord_core", "prefix": 1912, "title": "msk · Москва",
#     "role": "media"}]
# `"core": true` — у машины есть своё ядро (проброс 8080 и 18100). Машине, на которой стоит сам пульт, туннель не
# нужен: её ядро и метрики и так на 127.0.0.1. Машины, которых в списке больше нет, — туннель останавливается,
# цели метрик удаляются.
set -euo pipefail
ROOT=${CORD_DIR:-/opt/ModernStreamingSystem}
LIST=${FLEET_TUNNELS:-$ROOT/.local/fleet-tunnels.json}
[ -s "$LIST" ] || { echo "нет списка машин $LIST — туннели не нужны или не описаны" >&2; exit 2; }
SCRAPE=$ROOT/infra/generated/scrape-nodes
SFU=$ROOT/infra/generated/scrape-sfu
install -d -m 700 /etc/cord-fleet
install -d "$SCRAPE" "$SFU"
# Файлы окружения туннелей и цели VictoriaMetrics (задание `nodes`, file_sd): метки machine/kind/role, у ядра — свой
# путь метрик. Печатает id машин списка.
ids=$(python3 -I - "$LIST" "$SCRAPE" "$SFU" <<'PY'
import json, re, sys
from pathlib import Path
machines = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
out, sfu, conf = Path(sys.argv[2]), Path(sys.argv[3]), Path("/etc/cord-fleet")
keep = set()
for m in machines:
    mid, host, key, p = m["id"], m["host"], m["key"], str(m["prefix"])
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,15}", mid) or not re.fullmatch(r"\d{4}", p):
        sys.exit(f"машина {mid!r}: имя — [a-z][a-z0-9-], префикс — четыре цифры")
    if not re.fullmatch(r"[0-9a-fA-F.:]+|[a-z0-9.-]+", host) or not re.fullmatch(r"/[A-Za-z0-9._/-]+", key):
        sys.exit(f"машина {mid}: адрес или путь ключа")
    title, role, core = m.get("title", mid), m.get("role", "media"), bool(m.get("core"))
    keep.add(mid)
    # Ядро (цель 2) и службы (5) — только у машины с ядром: у медиаузла ядра нет, и проброс в пустой порт был бы
    # вечной целью `down`.
    forwards = [f"-L 127.0.0.1:{p}{n}:127.0.0.1:{port}" for n, port in (("0", 19100), ("1", 19101), ("3", 6789), ("4", 2019))]
    if core:
        forwards += [f"-L 127.0.0.1:{p}2:127.0.0.1:8080", f"-L 127.0.0.1:{p}5:127.0.0.1:18100"]
    env = conf / f"{mid}.env"
    env.write_text(f"HOST={host}\nKEY={key}\nFORWARDS={' '.join(forwards)}\n")
    env.chmod(0o600)
    labels = {"machine": mid, "title": title, "role": role}
    groups = [{"targets": [f"127.0.0.1:{p}{n}"], "labels": {**labels, "kind": kind}}
              for n, kind in (("0", "node"), ("1", "containers"), ("4", "gateway"))]
    if core:
        groups.append({"targets": [f"127.0.0.1:{p}2"], "labels": {**labels, "kind": "core", "__metrics_path__": "/actuator/prometheus"}})
        groups.append({"targets": [f"127.0.0.1:{p}5"], "labels": {**labels, "kind": "services"}})
    (out / f"fleet-{mid}.json").write_text(json.dumps(groups, ensure_ascii=False, indent=1))
    # SFU — отдельным заданием со своим паролем (scrape.yml, nodes-sfu).
    (sfu / f"fleet-{mid}.json").write_text(json.dumps([{"targets": [f"127.0.0.1:{p}3"], "labels": {**labels, "kind": "livekit"}}],
                                                      ensure_ascii=False, indent=1))
# Машины, выведенные из списка: их цели метрик больше не нужны.
for d in (out, sfu):
    for f in d.glob("fleet-*.json"):
        if f.stem.removeprefix("fleet-") not in keep:
            f.unlink()
print(" ".join(sorted(keep)))
PY
)
install -m 644 "$(dirname "$0")/cord-fleet-tunnel@.service" /etc/systemd/system/cord-fleet-tunnel@.service
systemctl daemon-reload
# Туннели к машинам, которых в списке нет (выведенные), — остановить и забыть.
for unit in $(systemctl list-units --all --plain --no-legend 'cord-fleet-tunnel@*' | awk '{print $1}'); do
  id=${unit#cord-fleet-tunnel@}; id=${id%.service}
  case " $ids " in *" $id "*) ;; *) systemctl disable --now "$unit" >/dev/null 2>&1 || true; rm -f "/etc/cord-fleet/$id.env";; esac
done
for id in $ids; do systemctl enable --now cord-fleet-tunnel@$id >/dev/null 2>&1; systemctl restart cord-fleet-tunnel@$id; done
sleep 4
for id in $ids; do printf '%-4s %s\n' $id "$(systemctl is-active cord-fleet-tunnel@$id)"; done
