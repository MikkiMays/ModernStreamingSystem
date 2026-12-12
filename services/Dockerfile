# The music publisher is a separate program because the Python client cannot ask for a
# stereo track: `TrackPublishOptions` has no such field there, the server negotiates one
# channel, and the room hears every record folded into mono. Go's SDK has it.
FROM golang:1.26.12-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff AS publisher
WORKDIR /src
COPY services/publisher/go.mod services/publisher/go.sum ./
RUN go mod download
COPY services/publisher/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags '-s -w' -o /cord-publisher .

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
# `apt-get upgrade` — исправления Debian на день первой сборки слоя (кэш), а не на день сборки базы; свежие — со
# сменой digest или `--no-cache --pull`.
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 cord && useradd --uid 10001 --gid cord --no-create-home cord
# DENO_DIR — свой кэш deno вместо домашнего каталога, которого у пользователя без домашнего
# каталога и на read-only корне нет: без него deno (решает EJS-проверку YouTube за yt-dlp) не
# запускается. DENO_NO_UPDATE_CHECK — не спрашивать новую версию себя у сети на каждый запуск.
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 XDG_CONFIG_HOME=/tmp/cord-config \
    DENO_DIR=/tmp/deno DENO_NO_UPDATE_CHECK=1
WORKDIR /app
COPY services/requirements.lock ./requirements.lock
# pip в работе не нужен: он и его колесо ensurepip убираются, чтобы их находки не приходили с каждой новой базой.
RUN pip install --no-cache-dir --require-hashes -r requirements.lock \
    && pip uninstall -y pip && rm -f /usr/local/lib/python3.12/ensurepip/_bundled/pip-*.whl
COPY --from=publisher /cord-publisher /usr/local/bin/cord-publisher
# Modes are set here, not inherited from the checkout: a clone made under `umask 077` gives
# 0600 files, and user 10001 then cannot import its own code. BuildKit's layer cache ignores
# mode-only changes, so fixing the checkout afterwards would not rebuild the layer. `chmod -R`
# rather than `COPY --chmod=…X`: on the CI runner's BuildKit that `X` left nested directories
# without `x` (the page player's `/tests/pages`), and `cinema/providers/` is nested too.
COPY services/cord_services ./cord_services
RUN chmod -R u=rwX,go=rX cord_services
USER 10001:10001
# `--timeout-graceful-shutdown`: при остановке uvicorn ждёт идущие запросы и только потом завершает службу
# (`lifespan`: бот музыки выходит из комнат). Долгий опрос состояния музыки висит до 20 с и съел бы весь
# `stop_grace_period` — через 5 с ждущие снимаются, и на чистый выход остаётся время.
CMD ["uvicorn", "cord_services.app:create_app", "--factory", "--host", "127.0.0.1", "--port", "18100", "--no-access-log", "--log-level", "warning", "--timeout-graceful-shutdown", "5"]
