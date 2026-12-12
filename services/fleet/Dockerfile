# Служба `fleet` — пульт флота на A (R207, Р-112). Лёгкий образ: python-slim + клиент SSH; ни ffmpeg, ни
# yt-dlp, ни кода продукта. Та же база и тот же пользователь 10001, что у `services/Dockerfile`.
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS base
# `apt-get upgrade` — исправления Debian на день первой сборки слоя (кэш), а не на день сборки базы; свежие — со
# сменой digest или `--no-cache --pull`.
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
    && apt-get install -y --no-install-recommends openssh-client ca-certificates && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 cord && useradd --uid 10001 --gid cord --no-create-home cord
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY services/fleet/requirements.lock ./requirements.lock
# pip в работе не нужен: он и его колесо ensurepip убираются, чтобы их находки не приходили с каждой новой базой.
RUN pip install --no-cache-dir --require-hashes -r requirements.lock \
    && pip uninstall -y pip && rm -f /usr/local/lib/python3.12/ensurepip/_bundled/pip-*.whl
COPY services/fleet/fleet ./fleet
RUN chmod -R u=rwX,go=rX fleet

# Тесты службы — тем же образом, что идёт на сервер: `docker build --target test` + `docker run --network none`.
FROM base AS test
COPY services/fleet/tests ./tests
RUN chmod -R u=rwX,go=rX tests
USER 10001:10001
ENV FLEET_DATA=/tmp/fleet
CMD ["python", "-m", "unittest", "discover", "-s", "tests", "-t", ".", "-v"]

FROM base AS fleet
# Каталог тома — пользователя службы: пустой именованный том при первом подключении берёт владельца из образа, а без
# каталога в образе он root:root 755, и SQLite не открывает базу («unable to open database file»).
RUN install -d -o 10001 -g 10001 -m 0700 /data
USER 10001:10001
# Состояние — том `fleet-data` (/data); ключи SSH — том `/keys` только для чтения (Р-120).
CMD ["python", "-m", "fleet.app"]
