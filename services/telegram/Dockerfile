# Служба `telegram` (docs/superpowers/specs/2026-12-08-telegram-online-design.md §8): один статический файл
# `cord-telegram` в образе без оболочки и пакетов. Go — тот же образ по digest, что у проверки службы в CI
# (`.github/workflows/verify.yml`) и в README, поэтому версия в сборке и в тестах не расходится. Версия — 1.26.12
# (шаг 3.1: в 1.26.8 у стандартной библиотеки 19 известных уязвимостей); издатель музыки (services/Dockerfile) пока на
# прежнем digest — до потока освежения зависимостей.
FROM golang:1.26.12-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff AS build
WORKDIR /src
# Зависимости — отдельным слоем: правка кода службы их не скачивает заново.
COPY services/telegram/go.mod services/telegram/go.sum ./
RUN go mod download
COPY services/telegram/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags '-s -w' -o /cord-telegram .

# Без оболочки и пакетного менеджера; корневые сертификаты (HTTPS к Bot API) в образе уже есть. Проверку здоровья
# делает сам файл (`cord-telegram healthcheck`), wget в образе не нужен.
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /cord-telegram /cord-telegram
USER 10001:10001
ENTRYPOINT ["/cord-telegram"]
