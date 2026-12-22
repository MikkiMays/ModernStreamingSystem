// Package core — клиент ядра для службы: внутренние запросы `/internal/…` с ключом службы, JSON туда и обратно,
// отказ ядра — типом Error.
//
// К ядру уходит не INTERNAL_SECRET, а ключ службы из него (`keys.Text(секрет, keys.Service)`): заголовок может
// осесть в чьём-то журнале, а секретом подписано и другое. X-Internal-Secret — заявление шлюза «пришло через нашу
// дверь»; служба его не шлёт.
package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
)

const (
	// timeout — как у службы Python (`core.py`): ядро на этой же машине, дольше 8 с ждать нечего.
	timeout = 8 * time.Second
	// maxAnswer — больше ответ ядра не читается: у контейнера малый лимит памяти.
	maxAnswer = 4 << 20
	// maxRefusal — из тела отказа нужны только code, detail и встреча.
	maxRefusal = 64 << 10
	// shelfBatch — больше встреч полки за раз ядро не принимает (`ShelfAsk`, @Size 100).
	shelfBatch = 100
	// shelfTimeout — срок одного запроса о полке аккаунта: главная вошедшего опрашивает службу раз в 15 с и ядро
	// дольше не ждёт — без него она отвечает из учёта.
	shelfTimeout = 2 * time.Second
)

// ErrRoomGone — ядро не знает встречи (`404 ROOM_NOT_FOUND`): её удалили в Cord.
var ErrRoomGone = errors.New("ядро: встречи нет")

// Client — запросы к ядру от имени службы.
type Client struct {
	base string
	// key — ключ службы, а не сам секрет: секрет клиенту после New не нужен и в нём не хранится.
	key  string
	http *http.Client
	// shelfWait — срок одного запроса о полке (shelfTimeout; тесты — короче).
	shelfWait time.Duration
}

// New — клиент ядра по адресу baseURL (CORE_URL). hc — свой http.Client (тесты) или nil — тогда с тайм-аутом 8 с.
// Переадресации клиент не выполняет и со своим hc: Go перенёс бы X-Service-Secret и на чужой узел.
// Пустой internalSecret — ошибка программы (см. keys.Derive).
func New(baseURL, internalSecret string, hc *http.Client) *Client {
	client := http.Client{Timeout: timeout}
	if hc != nil {
		client = *hc
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &Client{
		base:      strings.TrimRight(baseURL, "/"),
		key:       keys.Text(internalSecret, keys.Service),
		http:      &client,
		shelfWait: shelfTimeout,
	}
}

// Error — отказ ядра: ответ не 2xx. Code и Detail — из ProblemDetail ядра (`{"code": …, "detail": …}`,
// `ApiErrors.java`); пустые, если тело не оно (страница прокси, обрыв). RoomID и Title — встреча, о которой отказ
// (`409 ALREADY_IN_MEETING {roomId, title}`: человек уже в ней); без roomId поле title — заголовок RFC 7807 («Not
// Found»), а не встреча, и Title пуст. RetryAfter — заголовок Retry-After в секундах (отказ «подождите»).
type Error struct {
	Status     int
	Code       string
	Detail     string
	RoomID     string
	Title      string
	RetryAfter time.Duration
}

func (e *Error) Error() string {
	text := fmt.Sprintf("ядро ответило %d", e.Status)
	if e.Code != "" {
		text += " " + e.Code
	}
	if e.Detail != "" {
		text += ": " + e.Detail
	}
	return text
}

// Do шлёт method path с телом body (JSON; nil — без тела) и разбирает ответ в out (nil — ответ не нужен).
// Пустой ответ (204) — не ошибка, out не трогается. Не 2xx — *Error; ядро недоступно — обычная ошибка с причиной
// (её текст — без ключа: заголовки в него не попадают).
func (c *Client) Do(ctx context.Context, method, path string, body, out any) error {
	return c.DoWith(ctx, method, path, nil, body, out)
}

// DoWith — Do со своими заголовками headers (nil — без них): двери личности (`/internal/telegram/*`) называют ядру
// адрес человека (`X-Real-IP`, ему ядро верит только с ключом службы) и клиент (`X-Cord-Client: telegram`). Ключ
// службы ставится всегда свой, поверх заголовков вызова, а заголовок шлюза X-Internal-Secret не уходит никогда.
// headers не меняются.
func (c *Client) DoWith(ctx context.Context, method, path string, headers http.Header, body, out any) error {
	_, err := c.send(ctx, method, path, headers, body, out)
	return err
}

// send — DoWith, что называет и статус ответа 2xx (при ошибке — 0): кому важно, какой именно это успех (Forget).
func (c *Client) send(ctx context.Context, method, path string, headers http.Header, body, out any) (int, error) {
	var payload io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return 0, fmt.Errorf("ядро: тело %s %s не собрано: %w", method, path, err)
		}
		payload = bytes.NewReader(encoded)
	}
	request, err := http.NewRequestWithContext(ctx, method, c.base+path, payload)
	if err != nil {
		return 0, fmt.Errorf("ядро: запрос %s %s не собран: %w", method, path, err)
	}
	for name, values := range headers {
		for _, value := range values {
			request.Header.Add(name, value)
		}
	}
	request.Header.Del("X-Internal-Secret")
	request.Header.Set("X-Service-Secret", c.key)
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := c.http.Do(request)
	if err != nil {
		return 0, fmt.Errorf("ядро недоступно: %w", err)
	}
	defer func() {
		// Дочитать остаток — соединение вернётся в пул, а не закроется.
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxAnswer))
		_ = response.Body.Close()
	}()

	if response.StatusCode < 200 || response.StatusCode > 299 {
		refusal := &Error{Status: response.StatusCode}
		if seconds, err := strconv.Atoi(response.Header.Get("Retry-After")); err == nil && seconds > 0 {
			refusal.RetryAfter = time.Duration(seconds) * time.Second
		}
		var problem struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
			RoomID string `json:"roomId"`
			Title  string `json:"title"`
		}
		if json.NewDecoder(io.LimitReader(response.Body, maxRefusal)).Decode(&problem) == nil {
			refusal.Code, refusal.Detail = problem.Code, problem.Detail
			if problem.RoomID != "" {
				refusal.RoomID, refusal.Title = problem.RoomID, problem.Title
			}
		}
		return 0, refusal
	}
	if out == nil {
		return response.StatusCode, nil
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, maxAnswer)).Decode(out); err != nil &&
		!errors.Is(err, io.EOF) {
		return 0, fmt.Errorf("ядро: ответ на %s %s не разобран: %w", method, path, err)
	}
	return response.StatusCode, nil
}

// Rename называет встречу roomID названием title (`PUT /internal/telegram/rooms/{id}/title`, ключом службы): встреча
// беседы называется как беседа или тема. Ядро отвечает 204 и на то же название (без записи); завершённая встреча от
// нового названия не открывается. ErrRoomGone — только `404 ROOM_NOT_FOUND`: 404 без кода — ядро без этой двери
// (откат образа), и это обычный отказ. Прочий отказ — *Error без фразы ядра и встречи; ядро недоступно — ошибка с
// причиной без адреса запроса: в адресе номер встречи, а ошибка уходит в журнал.
func (c *Client) Rename(ctx context.Context, roomID, title string) error {
	body := struct {
		Title string `json:"title"`
	}{title}
	err := c.Do(ctx, http.MethodPut, roomPath(roomID, "title"), body, nil)
	return gone(bare(err, "названия встречи"))
}

// Owner — ответ ядра «кто создатель» (`PlaceOwner`): название встречи сейчас, закрыта ли она местом, создана ли местом
// (личностью — тогда «Это я» недоступно) и связана ли личность привязавшего с её создателем (Hosted).
type Owner struct {
	Title        string `json:"title"`
	PlaceLocked  bool   `json:"placeLocked"`
	PlaceFounded bool   `json:"placeFounded"`
	Hosted       bool   `json:"hosted"`
}

// Owner спрашивает ядро о встрече roomID пропуском комнаты credential (`POST /internal/telegram/rooms/{id}/owner`,
// ключом службы; шаг 4б): пропуск — создателя, что сидит во встрече, право `telegram.link`, встреча открыта. identity
// — личность привязавшего (base64url; пусто — поля нет): ответ скажет, входит ли она организатором. Решение — ядра:
// отказ (`403`, `404 ROOM_NOT_FOUND`, `410`; и 404 без кода — ядро без этой двери) — *Error со статусом и кодом, без
// фразы ядра. Пропуск и личность — только в теле: ни в текст ошибки, ни в журнал они не идут.
func (c *Client) Owner(ctx context.Context, roomID, credential, identity string) (Owner, error) {
	body := struct {
		Credential string `json:"credential"`
		Identity   string `json:"identity,omitempty"`
	}{credential, identity}
	var owner Owner
	if err := c.Do(ctx, http.MethodPost, roomPath(roomID, "owner"), body, &owner); err != nil {
		return Owner{}, bare(err, "о создателе встречи")
	}
	return owner, nil
}

// Seat — ответ ядра «кто во встрече предъявил пропуск» (`PlaceSeat`): имя, гость ли по пропуску и сколько людей на связи.
type Seat struct {
	Name   string `json:"name"`
	Guest  bool   `json:"guest"`
	People int    `json:"people"`
}

// Seat спрашивает ядро, сидит ли во встрече roomID предъявитель пропуска credential (`POST
// /internal/telegram/rooms/{id}/seat`, ключом службы): годится любой участник, не только создатель. Отказ — *Error без
// фразы ядра; пропуск — только в теле.
func (c *Client) Seat(ctx context.Context, roomID, credential string) (Seat, error) {
	body := struct {
		Credential string `json:"credential"`
	}{credential}
	var seat Seat
	if err := c.Do(ctx, http.MethodPost, roomPath(roomID, "seat"), body, &seat); err != nil {
		return Seat{}, bare(err, "об участнике встречи")
	}
	return seat, nil
}

// Flags ставит встрече roomID флаги встречи беседы (`PUT /internal/telegram/rooms/{id}/flags`, ключом службы):
// «закрыта местом» (locked: по коду и ссылке в неё не войти) и «закреплена» (pinned: уборка её не удаляет). Ядро
// отвечает 204 и на те же флаги. ErrRoomGone — только `404 ROOM_NOT_FOUND`; прочее — как у Rename.
func (c *Client) Flags(ctx context.Context, roomID string, locked, pinned bool) error {
	body := struct {
		PlaceLocked bool `json:"placeLocked"`
		Pinned      bool `json:"pinned"`
	}{locked, pinned}
	return gone(bare(c.Do(ctx, http.MethodPut, roomPath(roomID, "flags"), body, nil), "флагов встречи"))
}

// Host — «Это я» (`POST /internal/telegram/rooms/{id}/host`, ключом службы; шаг 4б, Р10): создатель встречи (пропуск
// комнаты credential) связывает с собой личность привязавшего identity. Успех — 204; у встречи без места и у созданной
// личностью — отказ `409 HOST_UNAVAILABLE`. Отказ — *Error без фразы ядра; пропуск и личность — только в теле.
func (c *Client) Host(ctx context.Context, roomID, credential, identity string) error {
	body := struct {
		Credential string `json:"credential"`
		Identity   string `json:"identity"`
	}{credential, identity}
	return bare(c.Do(ctx, http.MethodPost, roomPath(roomID, "host"), body, nil), "«Это я»")
}

// Unhost — обратное «Это я» (`POST /internal/telegram/rooms/{id}/unhost`, ключом службы): из Telegram организатором
// больше не входят. Снимать нечего — тоже 204. Отказы — как у Host.
func (c *Client) Unhost(ctx context.Context, roomID, credential string) error {
	body := struct {
		Credential string `json:"credential"`
	}{credential}
	return bare(c.Do(ctx, http.MethodPost, roomPath(roomID, "unhost"), body, nil), "«больше не я»")
}

// roomPath — путь двери встречи roomID службы Telegram: `/internal/telegram/rooms/{id}/door`.
func roomPath(roomID, door string) string {
	return "/internal/telegram/rooms/" + url.PathEscape(roomID) + "/" + door
}

// bare — ошибка запроса к двери встречи без того, что уходить в журнал не должно: отказ — *Error только со статусом,
// кодом и Retry-After (фраза ядра бывает с названием встречи); ядро недоступно — причина без адреса запроса (в нём
// номер встречи); прочее (тело не собрано, ответ не разобран) — словами what. nil — nil.
func bare(err error, what string) error {
	if err == nil {
		return nil
	}
	var refusal *Error
	if errors.As(err, &refusal) {
		return &Error{Status: refusal.Status, Code: refusal.Code, RetryAfter: refusal.RetryAfter}
	}
	var broken *url.Error
	if errors.As(err, &broken) {
		return fmt.Errorf("ядро недоступно: %w", broken.Err)
	}
	return errors.New("ядро: запрос " + what + " не собран или ответ не разобран")
}

// gone — отказ `404 ROOM_NOT_FOUND` (после bare) — ErrRoomGone: встречи в ядре нет. 404 без кода — ядро без этой двери
// (откат образа), и это обычный отказ.
func gone(err error) error {
	var refusal *Error
	if errors.As(err, &refusal) && refusal.Status == http.StatusNotFound && refusal.Code == "ROOM_NOT_FOUND" {
		return ErrRoomGone
	}
	return err
}

// Forget — «забыть личность» identity (`POST /internal/telegram/identities/forget`, ключом службы; шаг 5, «Удалить
// мои данные»): ядро выводит человека из встреч, где он сидит, и больше ни в одной не связывает его с прежним
// участником. Успех — только 204, и когда забывать нечего. Всё прочее — отказ *Error со статусом и кодом, без фразы
// ядра: и 404 без кода — ядро до шага 5 этой двери не знает, и «забыто» ему приписывать нельзя, — и другой 2xx —
// ответил не тот, кого спрашивали. Ядро недоступно — ошибка с причиной без адреса запроса. Личность — только в теле:
// ни в текст ошибки, ни в журнал она не идёт.
func (c *Client) Forget(ctx context.Context, identity string) error {
	body := struct {
		Identity string `json:"identity"`
	}{identity}
	status, err := c.send(ctx, http.MethodPost, "/internal/telegram/identities/forget", nil, body, nil)
	if err == nil {
		if status == http.StatusNoContent {
			return nil
		}
		return &Error{Status: status}
	}
	var refusal *Error
	if errors.As(err, &refusal) {
		return &Error{Status: refusal.Status, Code: refusal.Code, RetryAfter: refusal.RetryAfter}
	}
	var broken *url.Error
	if errors.As(err, &broken) {
		return fmt.Errorf("ядро недоступно: %w", broken.Err)
	}
	return errors.New("ядро: запрос «забыть личность» не собран")
}

// ShelfRoom — встреча полки аккаунта, как её называет ядро (`Contracts.ShelfRoom`, шаг 6): состояние (`live` — на
// связи есть люди, `open` — открыта и пуста, `closed` — завершена, `gone` — встречи нет или личность в ней не связана
// с участником: прочие поля тогда пусты), название и код сейчас, сколько людей на связи, создатель ли связанный с
// личностью участник и закрыта ли встреча местом (привязана к беседе: без ручательства службы личность в неё не
// входит). Created — строку «встреча + личность» завёл именно этот вызов (звезда, перенос; волна правок А): только её
// служба снимает, когда не запишет свою строку полки. Повтор, связь, что была раньше (дверью беседы, за другим
// участником), ответ полки и ответ ядра без поля — false.
type ShelfRoom struct {
	RoomID  string `json:"roomId"`
	State   string `json:"state"`
	Title   string `json:"title"`
	Code    string `json:"code"`
	People  int    `json:"people"`
	Owner   bool   `json:"owner"`
	Bound   bool   `json:"bound"`
	Created bool   `json:"created"`
}

// ShelfGone — состояние встречи полки, которой нет или в которой личность не связана с участником.
const ShelfGone = "gone"

// entrant — заголовки двери, что считает пределы по адресу человека address (`X-Real-IP`: ему ядро верит только с
// ключом службы); адреса нет — без заголовка.
func entrant(address string) http.Header {
	if address == "" {
		return nil
	}
	return http.Header{"X-Real-IP": {address}}
}

// Link — звезда вошедшего в аккаунт (`POST /internal/telegram/rooms/{id}/link`, ключом службы; шаг 6): ядро связывает
// личность identity (base64url) с участником, чей пропуск комнаты credential человек предъявил, и отвечает встречей
// для полки. address — адрес человека от шлюза: по нему и по личности ядро считает пределы звезды. avatar — путь фото
// человека; пусто — поля нет. Решение — ядра: отказ (`403` — чужой пропуск, гость, ждущий; `403 LINKED_ELSEWHERE`;
// `403 TELEGRAM_ONLY` — встреча беседы; `404 ROOM_NOT_FOUND`; 404 без кода — ядро без этой двери; `429`) — *Error со
// статусом, кодом и Retry-After, без фразы ядра. Ответ без встречи — ошибка. Пропуск и личность — только в теле: ни в
// текст ошибки, ни в журнал они не идут, как и номер встречи.
func (c *Client) Link(ctx context.Context, address, roomID, identity, credential, avatar string) (ShelfRoom, error) {
	body := struct {
		Identity   string `json:"identity"`
		Credential string `json:"credential"`
		Avatar     string `json:"avatar,omitempty"`
	}{identity, credential, avatar}
	var room ShelfRoom
	err := c.DoWith(ctx, http.MethodPost, roomPath(roomID, "link"), entrant(address), body, &room)
	if err != nil {
		return ShelfRoom{}, bare(err, "звезды аккаунта")
	}
	if room.RoomID == "" {
		return ShelfRoom{}, errors.New("ядро: в ответе на звезду аккаунта нет встречи")
	}
	return room, nil
}

// Unlink — «Убрать из аккаунта» (`POST /internal/telegram/rooms/{id}/unlink`, ключом службы): связи личности identity
// с участником встречи roomID больше нет. Успех — только 204 — и когда снимать нечего (связи или встречи нет, встреча
// закрыта местом). Прочее — *Error со статусом и кодом, без фразы ядра: и 404 без кода — ядро без этой двери, — и
// другой 2xx — ответил не тот, кого спрашивали. Личность — только в теле.
func (c *Client) Unlink(ctx context.Context, roomID, identity string) error {
	body := struct {
		Identity string `json:"identity"`
	}{identity}
	status, err := c.send(ctx, http.MethodPost, roomPath(roomID, "unlink"), nil, body, nil)
	if err != nil {
		return bare(err, "«убрать из аккаунта»")
	}
	if status != http.StatusNoContent {
		return &Error{Status: status}
	}
	return nil
}

// Import — перенос полки устройства в аккаунт (`POST /internal/telegram/identities/import`, ключом службы): ядро
// связывает личность identity с участником каждой записи избранного профиля устройства (profile — его секрет, как в
// `X-Cord-Profile`; служба передаёт и не хранит) и отвечает встречами, в которых личность теперь связана; что звезда
// не приняла бы, пропущено. address и avatar — как у Link. Отказ — *Error со статусом, кодом и Retry-After, без фразы
// ядра. Секрет профиля и личность — только в теле: ни в текст ошибки, ни в журнал они не идут.
func (c *Client) Import(ctx context.Context, address, identity, profile, avatar string) ([]ShelfRoom, error) {
	body := struct {
		Identity string `json:"identity"`
		Profile  string `json:"profile"`
		Avatar   string `json:"avatar,omitempty"`
	}{identity, profile, avatar}
	var rooms []ShelfRoom
	err := c.DoWith(ctx, http.MethodPost, "/internal/telegram/identities/import", entrant(address), body, &rooms)
	if err != nil {
		return nil, bare(err, "переноса полки")
	}
	return rooms, nil
}

// Shelf — что с встречами rooms полки аккаунта личности identity (`POST /internal/telegram/shelf`, ключом службы): по
// строке на встречу, в порядке запроса; встречи нет или личность в ней не связана — ShelfGone. Пачками по shelfBatch
// (больше ядро не принимает), у каждой — срок shelfTimeout; повтора нет — главная спросит следующим опросом. Пустой
// список — без запроса. Отказ или молчание любой пачки — ошибка целиком («ядро молчит» — не «встреч нет»): отказ —
// *Error со статусом и кодом, без фразы ядра; личность и номера встреч — только в теле.
func (c *Client) Shelf(ctx context.Context, identity string, rooms []string) ([]ShelfRoom, error) {
	answers := make([]ShelfRoom, 0, len(rooms))
	for chunk := range slices.Chunk(rooms, shelfBatch) {
		body := struct {
			Identity string   `json:"identity"`
			Rooms    []string `json:"rooms"`
		}{identity, chunk}
		var answered []ShelfRoom
		asked, cancel := context.WithTimeout(ctx, c.shelfWait)
		err := c.Do(asked, http.MethodPost, "/internal/telegram/shelf", body, &answered)
		cancel()
		if err != nil {
			return nil, bare(err, "о полке аккаунта")
		}
		answers = append(answers, answered...)
	}
	return answers, nil
}
