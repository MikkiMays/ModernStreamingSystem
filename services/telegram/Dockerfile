# Служба `telegram` (docs/superpowers/specs/2026-12-08-telegram-online-design.md §8): один статический файл
# `cord-telegram` в образе без оболочки и пакетов. Go — тот же образ по digest, что у проверки службы в CI
# (`.github/workflows/verify.yml`) и в README, поэтому версия в сборке и в тестах не расходится. Версия — 1.26.12
# (шаг 3.1: в 1.26.8 у стандартной библиотеки 19 известных уязвимостей); тем же образом собирается издатель музыки
# (services/Dockerfile).
FROM golang:1.26.12-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff AS build
WORKDIR /src
# Зависимости — отдельным слоем: правка кода службы их не скачивает заново.
COPY services/telegram/go.mod services/telegram/go.sum ./
RUN go mod download
COPY services/telegram/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags '-s -w' -o /cord-telegram .

# Без оболочки и пакетного менеджера; корневые сертификаты (HTTPS к Bot API) в образе уже есть. Проверку здоровья
# делает сам файл (`cord-telegram healthcheck`), wget в образе не нужен. База — Debian 13: образы distroless на
# Debian 12 больше не обновляются, и исправления tzdata и ca-certificates в них не попадают (так же у `insight`,
# infra/Dockerfile.insight). Файл службы статический (CGO выключен), от библиотек базы он не зависит.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /cord-telegram /cord-telegram
USER 10001:10001
ENTRYPOINT ["/cord-telegram"]
