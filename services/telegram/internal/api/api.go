// Package api — API Mini App на сервере службы: `/api/v1/telegram/*`, куда шлюз ведёт браузер
// (`infra/Caddyfile`, `@telegram_api`). Маршрутизатор проверяет то, что общее у всех ручек: готова ли служба
// (TG_OFF), кто пришёл — initData Telegram или сессия службы — и адрес человека от шлюза; ответы по существу — у
// обработчиков.
//
// Отказ — `{code, detail}` с кодом TG_*: веб показывает по коду свой экран на языке человека. В журнал — только
// действие, код и причина отказа: ни initData, ни сессии, ни номера человека.
package api

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// Prefix — путь API за шлюзом.
const Prefix = "/api/v1/telegram/"

// MaxBody — больше тело запроса не читается: шлюз режет так же (`request_body max_size 64KiB`), а на петлю можно
// прийти и мимо него.
const MaxBody = 64 << 10

// Refusal — отказ API: статус HTTP, код TG_* и готовая фраза по-русски (для других языков веб берёт текст по коду).
type Refusal struct {
	Status int
	Code   string
	Detail string
}

// Отказы API — контракт с Mini App (план шага 3, задача 4).
var (
	refuseInitData     = Refusal{401, "TG_INIT_DATA", "Telegram не подтвердил вход. Откройте Cord из беседы ещё раз"}
	refuseSession      = Refusal{401, "TG_SESSION", "Сеанс Cord в Telegram закончился. Откройте Cord из беседы ещё раз"}
	refuseNotMember    = Refusal{403, "TG_NOT_MEMBER", "Встреча — только для участников этой беседы"}
	refuseNotAdmin     = Refusal{403, "TG_NOT_ADMIN", "Это может только администратор беседы"}
	refusePlaceUnknown = Refusal{404, "TG_PLACE_UNKNOWN", "Такой беседы в Cord нет. Откройте Cord кнопкой в беседе"}
	refusePlaceGone    = Refusal{410, "TG_PLACE_GONE", "Cord больше нет в этой беседе или теме"}
	refuseNoMeeting    = Refusal{404, "TG_NO_MEETING", "Встречи пока нет. Её создаёт администратор беседы"}
	refuseAlreadyBound = Refusal{409, "TG_ALREADY_BOUND", "У этой беседы уже есть встреча"}
	refuseMeetingGone  = Refusal{410, "TG_MEETING_GONE", "Встречи беседы больше нет"}
	refuseRateLimit    = Refusal{429, "TG_RATE_LIMIT", "Слишком часто. Попробуйте чуть позже"}
	refuseOff          = Refusal{503, "TG_OFF", "Cord в Telegram сейчас недоступен. Попробуйте позже"}
	refusals           = []Refusal{refuseInitData, refuseSession, refuseNotMember, refuseNotAdmin, refusePlaceUnknown,
		refusePlaceGone, refuseNoMeeting, refuseAlreadyBound, refuseMeetingGone, refuseRateLimit, refuseOff}
)

// Options — настройки API: токен бота (им подписан initData; пусто — бота нет, API отвечает TG_OFF), INTERNAL_SECRET
// (им шлюз доказывает X-Real-IP; из него же — ключ сессий), часы и журнал (nil — time.Now и slog.Default()).
type Options struct {
	BotToken       config.Secret
	InternalSecret config.Secret
	Now            func() time.Time
	Log            *slog.Logger
}

// Backend — то, без чего API по существу не отвечает: база службы, Bot API, ядро и членство в беседах. Его даёт
// опрос (Attach), когда у службы есть токен и база подключена; до тех пор API отвечает TG_OFF.
type Backend struct {
	Store   *store.Store
	Bot     *botapi.Client
	Core    *core.Client
	Members *webapp.Memberships
}

// API — маршрутизатор `/api/v1/telegram/*`. Безопасен для одновременных запросов.
type API struct {
	token      string
	gateway    [sha256.Size]byte
	sessionKey []byte
	now        func() time.Time
	log        *slog.Logger
	backend    atomic.Pointer[Backend]
	mux        *http.ServeMux
}

// New — API по настройкам. Пустой INTERNAL_SECRET — ошибка программы (keys.Derive): config.Load его не пропускает.
func New(o Options) *API {
	a := &API{
		token: o.BotToken.Reveal(),
		// Секрет шлюза сравнивается по SHA-256: за постоянное время и без утечки его длины.
		gateway:    sha256.Sum256([]byte(o.InternalSecret.Reveal())),
		sessionKey: keys.Derive(o.InternalSecret.Reveal(), keys.Session),
		now:        o.Now,
		log:        o.Log,
		mux:        http.NewServeMux(),
	}
	if a.now == nil {
		a.now = time.Now
	}
	if a.log == nil {
		a.log = slog.Default()
	}
	// Обработчики — задача 5 (вход во встречу беседы); пока они отвечают 501.
	a.mux.HandleFunc("POST "+Prefix+"app/session", a.withInitData("session", a.session))
	a.mux.HandleFunc("POST "+Prefix+"app/enter", a.withSession("enter", a.enter))
	a.mux.HandleFunc("POST "+Prefix+"app/places/current/meeting", a.withSession("create", a.createMeeting))
	return a
}

// Attach даёт API базу, Bot API, ядро и членство; nil — снова TG_OFF.
func (a *API) Attach(b *Backend) { a.backend.Store(b) }

// ServeHTTP — маршруты API; чужой путь — 404, чужой метод — 405.
func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) { a.mux.ServeHTTP(w, r) }

// Format — API, случайно напечатанный fmt или slog, не выдаёт ни токена, ни секрета, ни ключа сессий:
// неэкспортированные поля fmt печатает отражением, мимо их методов.
func (a *API) Format(f fmt.State, _ rune) { _, _ = fmt.Fprint(f, "api.API(", Prefix, ")") }

// ClientIP — адрес человека от шлюза: X-Real-IP, только если шлюз доказал себя секретом установки (X-Internal-Secret
// = INTERNAL_SECRET; сравнение за постоянное время), и только один настоящий адрес. Иначе — пусто: заголовок —
// то, что набрал присылающий. Ключу службы (X-Service-Secret) здесь не верят: это заявление службы ядру, а не
// шлюза службе. Адрес — в обычной записи (IPv4 из IPv6 — как IPv4).
func (a *API) ClientIP(r *http.Request) string {
	proof := r.Header.Values("X-Internal-Secret")
	if len(proof) != 1 {
		return ""
	}
	digest := sha256.Sum256([]byte(proof[0]))
	if subtle.ConstantTimeCompare(digest[:], a.gateway[:]) != 1 {
		return ""
	}
	forwarded := r.Header.Values("X-Real-IP")
	if len(forwarded) != 1 {
		return ""
	}
	address, err := netip.ParseAddr(strings.TrimSpace(forwarded[0]))
	if err != nil {
		return ""
	}
	return address.Unmap().String()
}

// initDataHandler — обработчик, которому пришёл проверенный initData (`Authorization: tma <initData>`).
type initDataHandler func(w http.ResponseWriter, r *http.Request, b *Backend, data webapp.InitData)

// sessionHandler — обработчик, которому пришла действующая сессия службы (`Authorization: Session <токен>`).
type sessionHandler func(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session)

// withInitData — ручка, куда Mini App приходит с initData: служба готова, тело не больше MaxBody, строка подписана
// ботом и свежа. Иначе — TG_OFF или TG_INIT_DATA; причина — в журнал (без самой строки).
func (a *API) withInitData(action string, h initDataHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		b, ok := a.ready(w, r, action)
		if !ok {
			return
		}
		raw, ok := credential(r, "tma")
		if !ok {
			a.refused(w, action, refuseInitData, "нет initData")
			return
		}
		data, err := webapp.VerifyInitData(raw, a.token, a.now())
		if err != nil {
			a.refused(w, action, refuseInitData, err.Error())
			return
		}
		h(w, r, b, data)
	}
}

// withSession — ручка, куда Mini App приходит с сессией службы: служба готова, тело не больше MaxBody, сессия
// подписана ключом службы и не истекла. Иначе — TG_OFF или TG_SESSION.
func (a *API) withSession(action string, h sessionHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		b, ok := a.ready(w, r, action)
		if !ok {
			return
		}
		token, ok := credential(r, "Session")
		if !ok {
			a.refused(w, action, refuseSession, "нет сессии")
			return
		}
		s, err := webapp.Verify(a.sessionKey, token, a.now())
		if err != nil {
			a.refused(w, action, refuseSession, err.Error())
			return
		}
		h(w, r, b, s)
	}
}

// ready — служба готова отвечать по существу: есть бот и подключена база. Заодно тело запроса ограничено MaxBody.
func (a *API) ready(w http.ResponseWriter, r *http.Request, action string) (*Backend, bool) {
	b := a.backend.Load()
	if a.token == "" || b == nil {
		a.refused(w, action, refuseOff, "бот не настроен или база не подключена")
		return nil, false
	}
	r.Body = http.MaxBytesReader(w, r.Body, MaxBody)
	return b, true
}

// credential — значение заголовка Authorization со схемой scheme (без учёта регистра, как у любой схемы HTTP).
func credential(r *http.Request, scheme string) (string, bool) {
	got, value, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	value = strings.TrimSpace(value)
	return value, ok && strings.EqualFold(got, scheme) && value != ""
}

// refused отвечает отказом и пишет в журнал действие, код и причину — без данных человека.
func (a *API) refused(w http.ResponseWriter, action string, refusal Refusal, reason string) {
	a.log.Info("Mini App: отказ", "action", action, "code", refusal.Code, "reason", reason)
	refuse(w, refusal, 0)
}

// refuse — ответ отказом: статус, `{code, detail}`; retryAfter > 0 — и Retry-After в целых секундах (вверх).
func refuse(w http.ResponseWriter, refusal Refusal, retryAfter time.Duration) {
	if retryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retryAfter.Seconds()))))
	}
	w.Header().Set("Content-Type", "application/problem+json")
	writeJSON(w, refusal.Status, struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	}{refusal.Code, refusal.Detail})
}

// writeJSON — ответ status с телом v в JSON. Тип содержимого, если его не поставили раньше, — application/json.
func writeJSON(w http.ResponseWriter, status int, v any) {
	if w.Header().Get("Content-Type") == "" {
		w.Header().Set("Content-Type", "application/json")
	}
	w.WriteHeader(status)
	// Ошибка записи — клиент ушёл: статус уже отправлен, сказать ему больше нечего.
	_ = json.NewEncoder(w).Encode(v)
}

// notReady — заглушка обработчика задачи 5.
func notReady(w http.ResponseWriter) {
	writeJSON(w, http.StatusNotImplemented, struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	}{"NOT_IMPLEMENTED", "Ещё не готово"})
}

// session — `POST app/session`: человек, роль, место, встреча и сессия (задача 5).
func (a *API) session(w http.ResponseWriter, _ *http.Request, _ *Backend, _ webapp.InitData) {
	notReady(w)
}

// enter — `POST app/enter`: вход во встречу места (задача 5).
func (a *API) enter(w http.ResponseWriter, _ *http.Request, _ *Backend, _ webapp.Session) {
	notReady(w)
}

// createMeeting — `POST app/places/current/meeting`: админ создаёт встречу места (задача 5).
func (a *API) createMeeting(w http.ResponseWriter, _ *http.Request, _ *Backend, _ webapp.Session) {
	notReady(w)
}
