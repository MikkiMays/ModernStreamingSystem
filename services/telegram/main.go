// Command cord-telegram — служба Cord в Telegram: бот `@cord_online_bot`, своя схема `telegram` в общей
// Postgres, пересылка обращений поддержки, API Mini App. Слушает только петлю: `/health` и `/metrics`, а
// `/api/v1/telegram/*` к ней ведёт шлюз.
//
//   - `cord-telegram` (или `cord-telegram serve`) — служба: слушает TELEGRAM_LISTEN (по умолчанию 127.0.0.1:18400);
//   - `cord-telegram healthcheck` — проверка здоровья для compose (в образе нет ни оболочки, ни wget).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	httpapi "github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/api"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/cards"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/emoji"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/gate"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/oidc"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/pictures"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/poller"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/profile"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/router"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/support"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// stopGrace — сколько при остановке ждать идущие запросы: compose даёт службе 20 с до SIGKILL, остаток —
// на чистый выход.
const stopGrace = 15 * time.Second

// reconnectEvery — как часто служба снова ищет базу, пока та не ответила и схема не размечена.
const reconnectEvery = 5 * time.Second

// healthPing — сколько `/health` ждёт ответа базы: healthcheck compose ждёт всю службу 2 с.
const healthPing = time.Second

// profileRetry — через сколько повторить оформление бота после отказа: Telegram ограничивает смену имени и описаний
// жёстко (после нескольких подряд — 429 на часы), а оформление — вежливость, не условие работы бота.
const profileRetry = time.Hour

// nameRetry, nameRetryCeiling — пауза перед повтором getMe и её потолок: с каждым отказом подряд пауза вдвое, как у
// опроса. Без имени бота нет ни ссылок дверей, ни набора эмодзи, а отозванный токен не должен засыпать журнал.
const (
	nameRetry        = 5 * time.Second
	nameRetryCeiling = time.Minute
)

// nameWait — срок одного getMe.
const nameWait = 10 * time.Second

// connectWait — сколько попытка подключения ждёт ответа базы. Свой срок pgx (connect_timeout, 5 с) — только у нового
// соединения: уже открытое соединение пула к замолчавшей базе ждало бы ответа без конца, и повтора бы не было.
const connectWait = 5 * time.Second

func main() {
	command := "serve"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	switch command {
	case "serve":
		os.Exit(run())
	case "healthcheck":
		listen := strings.TrimSpace(os.Getenv("TELEGRAM_LISTEN"))
		if listen == "" {
			listen = config.DefaultListen
		}
		os.Exit(healthcheck(loopback(listen)))
	default:
		fmt.Fprintf(os.Stderr, "неизвестная команда «%s»: есть serve, healthcheck\n", command)
		os.Exit(2)
	}
}

// run — служба до SIGTERM. Журнал — JSON; токен, INTERNAL_SECRET и пароль базы в него не пишутся (в ошибках
// pgx — только узел, имя и база).
func run() int {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		slog.Error("настройки не прочитаны", "error", err.Error())
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()

	listener, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		slog.Error("не слушается адрес /health", "listen", cfg.Listen, "error", err.Error())
		return 1
	}
	if cfg.Token == "" {
		slog.Warn("токена бота нет: служба отвечает на /health, опроса Telegram и пересылки обращений нет")
	}
	announce(slog.Default(), cfg, listener.Addr().String())
	// Базы может не быть при старте (Postgres поднимается рядом): служба не падает, а ищет её, пока не найдёт;
	// до тех пор `/health` отвечает 503 «база». Опрос Telegram — когда база есть: смещение и отметки живут в ней.
	db := &database{}
	defer db.close()
	registry := newRegistry()
	// API Mini App отвечает с первой секунды — TG_OFF, пока опрос не дал ему базу и бота.
	app := miniApp(cfg)
	polled := make(chan struct{})
	go func() {
		defer close(polled)
		poll(ctx, cfg, db, registry, app)
	}()
	if err := serve(ctx, listener, handler(registry, db.down, app)); err != nil {
		slog.Error("HTTP службы остановился с ошибкой", "error", err.Error())
		return 1
	}
	// Начатую обработку обновления опрос доводит до конца (не дольше 10 с): оно уже отмечено и иначе потерялось бы.
	// Так же пересылка — начатую отметку обращения в ядре (не дольше 5 с).
	<-polled
	slog.Info("служба остановлена")
	return 0
}

// announce — строка журнала о запуске: где слушает, есть ли бот и кому он открыт — сколько проверяющих и включён ли
// TELEGRAM_PUBLIC. Так по журналу видно, что `.local/telegram-online.env` дошёл до службы. Самих id проверяющих в
// журнале нет: это люди.
//
// Вход на сайте (шаг 6): ступень (`web_login`), дошла ли пара клиента (`oidc`) и совпал ли Client ID с номером бота
// (`oidc_client_is_bot` — документация Telegram называет получателем токена «Bot ID»). Пара так проверяется без
// чтения файла; ни Client ID, ни секрета, ни номера бота в строке нет. Шаг 6.1 — ступень входа в приложениях по коду
// (`device_login`).
func announce(log *slog.Logger, cfg config.Config, listen string) {
	webLogin, deviceLogin := cfg.WebLogin, cfg.DeviceLogin
	if webLogin == "" {
		webLogin = config.WebLoginOff
	}
	if deviceLogin == "" {
		deviceLogin = config.WebLoginOff
	}
	log.Info("служба запущена", "listen", listen, "bot", cfg.Token != "", "testers", len(cfg.Testers),
		"public", cfg.Public, "web_login", webLogin, "device_login", deviceLogin, "oidc", cfg.OIDCReady(),
		"oidc_client_is_bot", cfg.OIDCClientIsBot())
}

// poll — бот до остановки службы, если у службы есть токен: пересылка обращений поддержки — сразу, а API Mini App,
// картинки из Telegram, оформление бота, имя и номер бота (getMe), набор эмодзи, служба мест (и её сверка флагов
// встреч) и опрос — когда база подключена; метрики опроса — в registry. Без токена poll только подключает базу и
// выходит (API так и отвечает TG_OFF). Выход — только когда закончились и пересылка, и оформление, и набор эмодзи, и
// добычи картинок, и сверка: начатая отметка не теряется при остановке.
func poll(ctx context.Context, cfg config.Config, db *database, registry *prometheus.Registry, app *httpapi.API) {
	var api *botapi.Client
	var kernel *core.Client
	var background sync.WaitGroup
	defer background.Wait()
	if cfg.Token != "" {
		api = botapi.New(cfg.APIURL, cfg.Token.Reveal(), nil)
		kernel = core.New(cfg.CoreURL, cfg.InternalSecret.Reveal(), nil)
		// Пересылке база не нужна — очередь и отметки живут в ядре: обращения идут владельцу, даже пока базы нет.
		background.Go(func() { support.NewRelay(kernel, api, nil).Run(ctx) })
	}
	db.connect(ctx, cfg.DB.ConnString(store.Schema), reconnectEvery, connectWait)
	s := db.ready.Load()
	if s == nil || cfg.Token == "" {
		return
	}
	// Mini App — сразу с базой: членство спрашивает getChatMember, имя бота ему не нужно. Двери мест — ниже, с именем.
	// Спросы getChatMember — в бюджете на беседу и на службу (SEC-007): поток не-участников не доводит бота до 429.
	members := webapp.NewMemberships(api, time.Now)
	members.Limit(httpapi.AskBudget())
	// Картинки из Telegram — тоже сразу с базой: аватарки в ответах Mini App и во встрече, фото бесед и эмодзи тем.
	// Run чистит заменённые и держит фоновые добычи до остановки службы.
	pics := pictures.New(api, s, time.Now, slog.Default())
	background.Go(func() { pics.Run(ctx) })
	// Кто сидит во встречах мест — снимок ядра с короткой памятью: хаб, вход (друзья) и гость по пропуску. Он же у API
	// с дверями ниже и у уборки гостевых пропусков.
	seats := presence.New(kernel, time.Now)
	// Bot — сообщение человеку о новом входе по коду (шаг 6.1).
	backend := httpapi.Backend{Store: s, Core: kernel, Members: members, Pictures: pics, Presence: seats, Bot: api}
	app.Attach(&backend)
	// Оформление — рядом с опросом, а не перед ним: отказ Telegram (429 на имя — на часы) не оставляет бота глухим.
	background.Go(func() { decorate(ctx, api, s, profile.Desired(cfg.MiniAppURL), profileRetry) })
	// Имя и номер бота — из getMe, до опроса: на имени ссылки дверей и имя набора эмодзи, по номеру служба мест
	// спрашивает права бота в беседе (getChatMember). Спрашивается после базы, а не до неё: молчащий Telegram не держит
	// `/health` в 503 «база».
	me, ok := whoami(ctx, api, nameRetry, nameRetryCeiling)
	if !ok {
		return
	}
	slog.Info("бот на связи", "bot_username", me.Username)
	// Набор эмодзи — тоже рядом с опросом: без него кнопки просто без иконки.
	background.Go(func() { stock(ctx, api, s, cfg.OwnerID, me.Username, profileRetry) })
	placeService := places.New(api, s, me, slog.Default())
	// Учёт мест спрашивает картинку беседы (сменилось фото) и эмодзи темы — их добыча идёт в фоне той же службой.
	placeService.Show(pics)
	// Карточки: приветствие в личке и «Пригласить друзей» в беседе.
	pictureCards := cards.New(api, s)
	placeService.Cards(pictureCards)
	// Встреча беседы называется как беседа или тема: служба переименовывает её в ядре за Telegram и ставит ей флаги
	// встречи беседы. Сверка флагов с учётом, чистка кодов привязки и уборка гостевых пропусков (снимки встреч и
	// «забыть личность гостя» — у ядра) — при запуске и раз в час (шаг 4б).
	placeService.Rooms(kernel)
	placeService.Guests(seats, kernel)
	background.Go(func() { placeService.Run(ctx) })
	// API Mini App правит дверь места, когда встречу создали или её больше нет, и переименовывает встречу при открытии
	// места; на имени бота — ссылки кода привязки и каталог (шаг 4б); членство (и его кэш) — прежнее.
	withDoors := backend
	withDoors.Doors = placeService
	app.Attach(&withDoors)
	bot := router.New(api, cfg, support.Callback(kernel, api), placeService, slog.Default())
	// Привязка встречи по ссылке startgroup (`/start@бот <код>` в беседе) и выбор беседы из лички (chat_shared) — тем же
	// путём, что у Mini App (шаг 4б): Redeem и учёт выбора API.
	bot.Binds(app)
	bot.Cards(pictureCards)
	p := poller.New(api, s, bot.Handle, slog.Default())
	registry.MustRegister(p)
	_ = p.Run(ctx)
}

// decorate сверяет оформление бота с Telegram (profile.Apply), пока не сверит или службу не остановят. После отказа
// повтор — через every, а если Telegram велел ждать дольше (429, retry_after), — через столько.
func decorate(ctx context.Context, api *botapi.Client, s *store.Store, reqs []profile.Request, every time.Duration) {
	for {
		err := profile.Apply(ctx, api, s, reqs)
		if err == nil {
			slog.Info("оформление бота сверено")
			return
		}
		// Отказ из-за остановки службы — не сбой Telegram: в журнал не идёт.
		if ctx.Err() != nil {
			return
		}
		wait := retryWait(err, every)
		slog.Warn("оформление бота не применено, повтор", "after", wait.String(), "error", err.Error())
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// whoami — сам бот из getMe: имя (`username`) и номер. Отказ Telegram, сбой сети и ответ без имени или номера службу
// не роняют: повтор через first, с каждым отказом подряд — вдвое, не больше ceiling, а если Telegram велел ждать
// дольше (429), — через столько. false — службу остановили раньше, чем бот назвался.
func whoami(ctx context.Context, api *botapi.Client, first, ceiling time.Duration) (botapi.User, bool) {
	pause := first
	for {
		var me botapi.User
		call, cancel := context.WithTimeout(ctx, nameWait)
		err := api.Call(call, "getMe", nil, &me)
		cancel()
		switch {
		case err != nil:
		case me.Username == "":
			err = errors.New("telegram: getMe — у бота нет имени")
		case me.ID == 0:
			err = errors.New("telegram: getMe — у бота нет номера")
		default:
			return me, true
		}
		// Отказ из-за остановки службы — не сбой Telegram: в журнал не идёт.
		if ctx.Err() != nil {
			return botapi.User{}, false
		}
		wait := retryWait(err, pause)
		slog.Warn("имя бота не получено, повтор", "after", wait.String(), "error", err.Error())
		select {
		case <-ctx.Done():
			return botapi.User{}, false
		case <-time.After(wait):
		}
		pause = min(2*pause, ceiling)
	}
}

// stock держит набор эмодзи Cord (emoji.Ensure), пока не сверит или службу не остановят. После отказа повтор — через
// every, а если Telegram велел ждать дольше (429, retry_after), — через столько. Без владельца набора (ownerID 0,
// TELEGRAM_OWNER_ID пуст) набора нет: запись в журнал и выход — кнопки без иконки.
func stock(ctx context.Context, api *botapi.Client, s *store.Store, ownerID int64, botUsername string,
	every time.Duration) {
	if ownerID == 0 {
		slog.Info("набор эмодзи не настроен", "reason", "нет TELEGRAM_OWNER_ID: кнопки без иконки")
		return
	}
	for {
		ids, err := emoji.Ensure(ctx, api, s, ownerID, botUsername)
		if err == nil {
			slog.Info("набор эмодзи готов", "set", "cord_by_"+botUsername, "emoji", len(ids))
			return
		}
		// Отказ из-за остановки службы — не сбой Telegram: в журнал не идёт.
		if ctx.Err() != nil {
			return
		}
		wait := retryWait(err, every)
		slog.Warn("набор эмодзи не готов, повтор", "after", wait.String(), "error", err.Error())
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// retryWait — когда повторить запрос к Telegram (оформление, имя бота, набор эмодзи) после отказа err: через every или
// через retry_after, если Telegram велел ждать дольше.
func retryWait(err error, every time.Duration) time.Duration {
	var refusal *botapi.Error
	if errors.As(err, &refusal) && refusal.RetryAfter > every {
		return refusal.RetryAfter
	}
	return every
}

// database — база службы. ready пуст, пока база не ответила и миграции не применены.
type database struct {
	ready atomic.Pointer[store.Store]
}

// fillIdentityHashes дозаполняет хэши личностей тем, кого завела служба до шага 5 (во время выкатки, после отката):
// без хэша человека не узнать среди сидящих во встрече. Сбой службу не держит — в журнал: такой человек получит хэш
// сам, открыв Mini App (store.EnsureIdentity), а остальные — при следующем запуске.
func fillIdentityHashes(ctx context.Context, s *store.Store) {
	filled, err := s.FillIdentityHashes(ctx)
	switch {
	case err != nil && ctx.Err() == nil:
		slog.Error("хэши личностей не дозаполнены", "error", err.Error())
	case err == nil && filled > 0:
		slog.Info("хэши личностей дозаполнены", "people", filled)
	}
}

// connect подключается к базе и применяет миграции, повторяя раз в every, пока не выйдет или службу не остановят.
// Ни отказ базы, ни ошибка миграции, ни неразобранный адрес службу не роняют и не оставляют молча с вечным 503: они
// в журнале, а следующая попытка — через every. Ответа базы попытка ждёт не дольше wait. У миграций такого срока нет:
// долгая миграция, прерванная сроком, повторялась бы без конца; застрявший запрос в них снимает statement_timeout.
func (d *database) connect(ctx context.Context, dsn string, every, wait time.Duration) {
	var s *store.Store
	for {
		var err error
		level, what := slog.LevelError, "база: адрес не разобран, повтор"
		if s == nil {
			// Адрес собран из настроек, уже проверенных config.Load: отказ здесь — ошибка в самой службе.
			s, err = store.Open(ctx, dsn)
		}
		if err == nil {
			level, what = slog.LevelWarn, "база не отвечает, повтор"
			check, cancel := context.WithTimeout(ctx, wait)
			err = s.Ready(check)
			cancel()
		}
		if err == nil {
			if err = s.Migrate(ctx); err == nil {
				fillIdentityHashes(ctx, s)
				d.ready.Store(s)
				slog.Info("база подключена, схема размечена", "schema", store.Schema)
				return
			}
			level, what = slog.LevelError, "миграции базы не применены, повтор"
		}
		// Отказ из-за остановки службы — не сбой базы: в журнал не идёт.
		if ctx.Err() == nil {
			slog.Log(ctx, level, what, "after", every.String(), "error", err.Error())
		}
		select {
		case <-ctx.Done():
			if s != nil {
				s.Close()
			}
			return
		case <-time.After(every):
		}
	}
}

// down — причина неготовности для `/health`: «база», пока подключения нет или база не отвечает.
func (d *database) down() string {
	s := d.ready.Load()
	if s == nil {
		return "база"
	}
	ctx, cancel := context.WithTimeout(context.Background(), healthPing)
	defer cancel()
	if s.Ready(ctx) != nil {
		return "база"
	}
	return ""
}

// close закрывает соединения с базой, если они есть.
func (d *database) close() {
	if s := d.ready.Load(); s != nil {
		s.Close()
	}
}

// newRegistry — свой реестр метрик службы. Память и потоки процесса — рядом с метриками бота: лимит памяти у
// контейнера малый, и рост виден раньше, чем его убьёт OOM.
func newRegistry() *prometheus.Registry {
	registry := prometheus.NewRegistry()
	registry.MustRegister(
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
	)
	return registry
}

// health — ответ `/health`: `{"status":"UP"}` или `{"status":"DOWN","reason":"база"}`.
type health struct {
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// miniApp — API Mini App службы (`internal/api`): токен бота проверяет initData, INTERNAL_SECRET — адрес от шлюза,
// подпись сессий, ключи их отзыва и кодов привязки. Хаб по настройкам открыт тем же, кому открыт бот (gate.Allowed):
// до запуска — проверяющим, после — всем. TELEGRAM_BIND_OFF гасит выдачу кодов и привязку по коду, TELEGRAM_GUESTS_OFF
// — выдачу гостевых пропусков и вход гостя (шаг 4б); ссылка пропуска строится от адреса Mini App
// (TELEGRAM_MINIAPP_URL).
//
// Вход на сайте (шаг 6): клиент входа через Telegram (signIn), ступень TELEGRAM_WEB_LOGIN и источник сайта. На
// ступени `testers` вход открыт только TELEGRAM_TESTERS — не тем, кому открыт бот: TELEGRAM_PUBLIC ступень не снимает.
func miniApp(cfg config.Config) *httpapi.API {
	return httpapi.New(httpapi.Options{BotToken: cfg.Token, InternalSecret: cfg.InternalSecret, Log: slog.Default(),
		Hub: func(userID int64) bool { return gate.Allowed(cfg, userID) }, BindOff: cfg.BindOff,
		GuestsOff: cfg.GuestsOff, MiniAppURL: cfg.MiniAppURL,
		OIDC: signIn(cfg), WebLogin: cfg.WebLogin, WebOrigin: cfg.WebOrigin, DeviceLogin: cfg.DeviceLogin,
		Tester: func(userID int64) bool { return cfg.Testers[userID] }})
}

// signIn — клиент входа через Telegram на сайте (`internal/oidc`): издатель и пара клиента — из настроек, номер бота —
// из токена бота (Telegram называет получателем токена входа «Bot ID»). Адрес возврата — постоянная службы: источник
// сайта, путь API и `web/callback`; из запроса он не берётся никогда и должен точно совпасть с внесённым в BotFather.
// Источника сайта нет — нет и адреса возврата: клиент не готов, входа нет. Пары клиента нет — так же.
func signIn(cfg config.Config) *oidc.Client {
	redirect := ""
	if cfg.WebOrigin != "" {
		redirect = cfg.WebOrigin + httpapi.Prefix + "web/callback"
	}
	return oidc.New(oidc.Config{Issuer: cfg.OIDCIssuer, ClientID: cfg.OIDCClientID,
		ClientSecret: cfg.OIDCClientSecret, BotID: cfg.BotID(), RedirectURI: redirect})
}

// handler — `/health`, `/metrics` и API Mini App app (`/api/v1/telegram/*`). down называет, почему служба не готова;
// пустая строка — готова.
func handler(registry *prometheus.Registry, down func() string, app http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		answer, code := health{Status: "UP"}, http.StatusOK
		if reason := down(); reason != "" {
			answer, code = health{Status: "DOWN", Reason: reason}, http.StatusServiceUnavailable
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(answer)
	})
	mux.Handle("GET /metrics", promhttp.HandlerFor(registry, promhttp.HandlerOpts{}))
	mux.Handle(httpapi.Prefix, app)
	return mux
}

// newServer — HTTP службы со сроками (аудит SEC-004): без них тело, что идёт по байту, держало бы соединение и память
// без конца, а у службы 128 МиБ. Заголовки — 5 с и не больше 32 КиБ (initData — до 16 КиБ); весь запрос с телом
// (64 КиБ) — 10 с. Срок тела — только здесь, не у шлюза (Ruling 10): срок чтения Caddy ставит на всё соединение
// клиента и рвал бы POST без тела с долгим ответом, а Go снимает свой, как только тело прочитано, — долгий обработчик
// он не обрывает. Тело не дошло к сроку — чтение в обработчике кончается ошибкой (вход и создание отвечают
// `400 INVALID_REQUEST`), Go закрывает соединение. Ответ — 45 с: создание встречи работает с ядром до 30 с (coreWork)
// и правит дверь. Простой соединения — 3 минуты: дольше, чем шлюз держит соединение к службе без дела
// (2 минуты), — иначе служба закрывала бы соединение, которое шлюз как раз берёт под POST, и тот изредка получал 502.
func newServer(h http.Handler) *http.Server {
	return &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      45 * time.Second,
		IdleTimeout:       3 * time.Minute,
		MaxHeaderBytes:    32 << 10,
	}
}

// serve отвечает на listener до отмены ctx, затем даёт идущим запросам до stopGrace на завершение.
func serve(ctx context.Context, listener net.Listener, h http.Handler) error {
	server := newServer(h)
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), stopGrace)
	defer cancel()
	return server.Shutdown(shutdown)
}

// healthcheck спрашивает у работающей службы `/health`: 0 — ответила 200, 1 — иначе или не ответила за 2 с.
func healthcheck(address string) int {
	// Без прокси из окружения: спрашивать нужно саму службу на этой машине.
	client := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{Proxy: nil}}
	response, err := client.Get("http://" + address + "/health")
	if err != nil {
		return 1
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

// loopback — куда стучаться healthcheck: служба, что слушает все адреса (`:18400`, `0.0.0.0:18400`),
// отвечает и на петле.
func loopback(listen string) string {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return listen
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, port)
}
