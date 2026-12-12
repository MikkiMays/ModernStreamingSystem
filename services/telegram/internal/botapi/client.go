// Package botapi — тонкий клиент Bot API Telegram: метод и параметры JSON (Call) или multipart с файлами (Upload),
// ответ `{"ok":true,"result":…}` — в out, отказ `{"ok":false,…}` — типом Error. Библиотеки Go отстают от Bot API
// 10.5, а службе нужен десяток методов — свой клиент проще чужого.
//
// Токен живёт в адресе запроса (`<base>/bot<token>/<method>`), а net/http кладёт этот адрес в текст своих ошибок
// (`Post "https://…/bot123:ABC…/getUpdates": …`). Поэтому ошибки net/http клиент не оборачивает, а заменяет своими:
// метод и тип сбоя, без адреса. Отказ Telegram (description) токена не содержит и идёт в ошибку как есть.
//
// Сроки: общий тайм-аут http.Client — 75 с, с запасом над длинным опросом (`getUpdates` с `timeout: 50` держит
// запрос до 50 с); короче — срок контекста вызова. Так один клиент годится и опросу, и коротким вызовам.
//
// Файлы (Download) — другим адресом: `<base>/file/bot<token>/<file_path>`, путь — из ответа `getFile`. Токен там же,
// поэтому правило то же: ошибки — без адреса, а с ним и без пути файла.
package botapi

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"mime/multipart"
	"net"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
)

const (
	// requestTimeout — общий срок запроса: 50 с длинного опроса и запас на сеть. Меньше и у своего hc не бывает —
	// иначе каждый пустой getUpdates рвался бы на середине.
	requestTimeout = 75 * time.Second
	// maxAnswer — больше ответ не читается: getUpdates отдаёт до 100 обновлений, это сотни КиБ; 8 МиБ — с запасом,
	// а память контейнера мала.
	maxAnswer = 8 << 20
)

// Client — вызовы Bot API от имени бота. Безопасен для одновременных вызовов: после New не меняется.
type Client struct {
	base  string
	token string
	http  *http.Client
}

// Format — клиент, случайно напечатанный fmt или slog (любым глаголом), показывает только адрес Bot API.
// Без него `%v` вывел бы поле token как есть: неэкспортированные поля fmt печатает отражением, мимо их методов, —
// config.Secret в поле не помог бы.
func (c Client) Format(f fmt.State, _ rune) { _, _ = fmt.Fprintf(f, "botapi.Client(%s)", c.base) }

// New — клиент Bot API по адресу baseURL (TELEGRAM_API_URL) с токеном бота. hc — свой http.Client (тесты) или
// nil. Переданный hc не меняется: клиент берёт копию, запрещает в ней переадресации (Telegram их не шлёт, а чужой
// узел получил бы адрес с токеном) и поднимает тайм-аут меньше 75 с до 75 с (нулевой — без общего срока — остаётся:
// срок тогда только у контекста вызова).
func New(baseURL, token string, hc *http.Client) *Client {
	client := http.Client{Timeout: requestTimeout}
	if hc != nil {
		client = *hc
		if client.Timeout != 0 && client.Timeout < requestTimeout {
			client.Timeout = requestTimeout
		}
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &Client{base: strings.TrimRight(baseURL, "/"), token: token, http: &client}
}

// File — файл для Upload: имя (Telegram видит его как имя файла) и содержимое.
type File struct {
	Name string
	Data []byte
}

// Error — отказ Bot API: `ok: false` или ответ не 2xx. Code — error_code Telegram (или код HTTP, если ответил не
// Telegram, а прокси перед ним); RetryAfter — `parameters.retry_after` при 429 «Too Many Requests».
type Error struct {
	Method      string
	Code        int
	Description string
	RetryAfter  time.Duration
}

func (e *Error) Error() string {
	text := fmt.Sprintf("telegram: %s — отказ %d", e.Method, e.Code)
	if e.Description != "" {
		text += ": " + e.Description
	}
	if e.RetryAfter > 0 {
		text += fmt.Sprintf(", повтор через %s", e.RetryAfter)
	}
	return text
}

// Call вызывает method с параметрами params (JSON; nil — без параметров) и разбирает result в out (nil — не нужен).
func (c *Client) Call(ctx context.Context, method string, params, out any) error {
	body := []byte("{}")
	if params != nil {
		encoded, err := json.Marshal(params)
		if err != nil {
			return fmt.Errorf("telegram: %s — параметры не собраны: %w", method, err)
		}
		body = encoded
	}
	return c.do(ctx, method, "application/json", body, out)
}

// Upload вызывает method с полями fields и файлами files в multipart/form-data: так Bot API принимает файлы.
// Ключ files — имя части; поле ссылается на неё как `attach://<ключ>`.
func (c *Client) Upload(ctx context.Context, method string, fields map[string]string, files map[string]File, out any) error {
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	// Порядок частей — по именам: одно и то же тело при одних и тех же данных.
	for _, name := range slices.Sorted(maps.Keys(fields)) {
		if err := form.WriteField(name, fields[name]); err != nil {
			return fmt.Errorf("telegram: %s — поле %s не собрано: %w", method, name, err)
		}
	}
	for _, name := range slices.Sorted(maps.Keys(files)) {
		file := files[name]
		if file.Name == "" {
			file.Name = name
		}
		part, err := form.CreateFormFile(name, file.Name)
		if err == nil {
			_, err = part.Write(file.Data)
		}
		if err != nil {
			return fmt.Errorf("telegram: %s — файл %s не собран: %w", method, name, err)
		}
	}
	if err := form.Close(); err != nil {
		return fmt.Errorf("telegram: %s — тело не собрано: %w", method, err)
	}
	return c.do(ctx, method, form.FormDataContentType(), body.Bytes(), out)
}

// answer — общий вид ответа Bot API.
type answer struct {
	OK          bool            `json:"ok"`
	Result      json.RawMessage `json:"result"`
	ErrorCode   int             `json:"error_code"`
	Description string          `json:"description"`
	Parameters  struct {
		RetryAfter int `json:"retry_after"`
	} `json:"parameters"`
}

func (c *Client) do(ctx context.Context, method, contentType string, body []byte, out any) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/bot"+c.token+"/"+method,
		bytes.NewReader(body))
	if err != nil {
		// Текст ошибки разбора адреса — сам адрес с токеном.
		return fmt.Errorf("telegram: %s — запрос не собран: неверный адрес Bot API", method)
	}
	request.Header.Set("Content-Type", contentType)
	response, err := c.http.Do(request)
	if err != nil {
		return failure(ctx, method, err)
	}
	defer func() { _ = response.Body.Close() }()

	// Ответ читается целиком, но не больше предела: остаток сверх него не нужен, соединение просто закроется.
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxAnswer+1))
	if err != nil {
		return failure(ctx, method, err)
	}
	if len(raw) > maxAnswer {
		return fmt.Errorf("telegram: %s — ответ больше %d МиБ", method, maxAnswer>>20)
	}

	success := response.StatusCode >= 200 && response.StatusCode <= 299
	var got answer
	if err := json.Unmarshal(raw, &got); err != nil {
		if success {
			return fmt.Errorf("telegram: %s — ответ не разобран: %w", method, err)
		}
		// Не Telegram, а прокси или балансировщик перед ним: тело — чужая страница, в ошибку идёт только код.
		return &Error{Method: method, Code: response.StatusCode,
			Description: http.StatusText(response.StatusCode) + ", ответ не от Bot API"}
	}
	if !got.OK || !success {
		refusal := &Error{
			Method:      method,
			Code:        got.ErrorCode,
			Description: got.Description,
			RetryAfter:  time.Duration(got.Parameters.RetryAfter) * time.Second,
		}
		if refusal.Code == 0 {
			refusal.Code = response.StatusCode
		}
		return refusal
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(got.Result, out); err != nil {
		return fmt.Errorf("telegram: %s — result не разобран: %w", method, err)
	}
	return nil
}

// fileMethod — имя, под которым скачивание файла видно в ошибках и журнале: метода Bot API у него нет.
const fileMethod = "file"

// filePathShape — вид пути файла из `getFile` (`photos/file_1.jpg`): путь идёт в адрес запроса как есть, и всё
// остальное — пробел, `?`, `#`, `%`, не-ASCII — в нём не нужно.
var filePathShape = regexp.MustCompile(`^[A-Za-z0-9_./-]{1,256}$`)

// Download скачивает файл Bot API по пути filePath из ответа `getFile` (`GET <base>/file/bot<токен>/<путь>`) —
// не больше limit байт. Путь не по образцу, с сегментом `..` или с `/` в начале, как и limit меньше 1, — ошибка без
// запроса: путь пришёл из сети, а адрес с ним несёт токен. Ответ не 200 — *Error с Method `file` и кодом HTTP (тело
// отказа не читается); файл длиннее limit — ошибка. Тексты ошибок — без адреса, токена и пути.
func (c *Client) Download(ctx context.Context, filePath string, limit int64) ([]byte, error) {
	if limit < 1 || !filePathShape.MatchString(filePath) || strings.HasPrefix(filePath, "/") ||
		slices.Contains(strings.Split(filePath, "/"), "..") {
		return nil, fmt.Errorf("telegram: %s — запрос не собран: путь файла или предел размера не годятся", fileMethod)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+"/file/bot"+c.token+"/"+filePath, nil)
	if err != nil {
		// Текст ошибки разбора адреса — сам адрес с токеном.
		return nil, fmt.Errorf("telegram: %s — запрос не собран: неверный адрес Bot API", fileMethod)
	}
	response, err := c.http.Do(request)
	if err != nil {
		return nil, failure(ctx, fileMethod, err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return nil, &Error{Method: fileMethod, Code: response.StatusCode}
	}
	// Размер, который сервер назвал сам, — отказ сразу; не назвал или солгал — предел держит чтение.
	if response.ContentLength > limit {
		return nil, fmt.Errorf("telegram: %s — файл больше %d байт", fileMethod, limit)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return nil, failure(ctx, fileMethod, err)
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("telegram: %s — файл больше %d байт", fileMethod, limit)
	}
	return data, nil
}

// failure — ошибка вместо ошибки net/http: метод и тип сбоя, без адреса. Отмена и срок вызова сохраняются в
// цепочке (errors.Is(err, context.Canceled)) — опрос по отмене выходит молча, а не считает это сбоем сети.
func failure(ctx context.Context, method string, err error) error {
	if stop := ctx.Err(); stop != nil {
		return fmt.Errorf("telegram: %s прерван: %w", method, stop)
	}
	return fmt.Errorf("telegram: %s — %s", method, cause(err))
}

// cause — тип сетевого сбоя словами: для журнала этого хватает, а подробности несут адрес с токеном.
func cause(err error) string {
	var dns *net.DNSError
	var certificate *tls.CertificateVerificationError
	var network net.Error
	switch {
	case errors.As(err, &dns):
		return "имя узла не найдено"
	case errors.As(err, &network) && network.Timeout():
		return "тайм-аут"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "соединение отвергнуто"
	case errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.EOF), errors.Is(err, syscall.ECONNRESET):
		return "соединение оборвано"
	case errors.As(err, &certificate):
		return "сертификат Bot API не принят"
	default:
		return "сбой сети"
	}
}
