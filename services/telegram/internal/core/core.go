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
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
)

const (
	// timeout — как у службы Python (`core.py`): ядро на этой же машине, дольше 8 с ждать нечего.
	timeout = 8 * time.Second
	// maxAnswer — больше ответ ядра не читается: у контейнера малый лимит памяти.
	maxAnswer = 4 << 20
	// maxRefusal — из тела отказа нужны только code и detail.
	maxRefusal = 64 << 10
)

// Client — запросы к ядру от имени службы.
type Client struct {
	base string
	// key — ключ службы, а не сам секрет: секрет клиенту после New не нужен и в нём не хранится.
	key  string
	http *http.Client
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
		base: strings.TrimRight(baseURL, "/"),
		key:  keys.Text(internalSecret, keys.Service),
		http: &client,
	}
}

// Error — отказ ядра: ответ не 2xx. Code и Detail — из ProblemDetail ядра (`{"code": …, "detail": …}`,
// `ApiErrors.java`); пустые, если тело не оно (страница прокси, обрыв).
type Error struct {
	Status int
	Code   string
	Detail string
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
	var payload io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("ядро: тело %s %s не собрано: %w", method, path, err)
		}
		payload = bytes.NewReader(encoded)
	}
	request, err := http.NewRequestWithContext(ctx, method, c.base+path, payload)
	if err != nil {
		return fmt.Errorf("ядро: запрос %s %s не собран: %w", method, path, err)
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
		return fmt.Errorf("ядро недоступно: %w", err)
	}
	defer func() {
		// Дочитать остаток — соединение вернётся в пул, а не закроется.
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxAnswer))
		_ = response.Body.Close()
	}()

	if response.StatusCode < 200 || response.StatusCode > 299 {
		refusal := &Error{Status: response.StatusCode}
		var problem struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		}
		if json.NewDecoder(io.LimitReader(response.Body, maxRefusal)).Decode(&problem) == nil {
			refusal.Code, refusal.Detail = problem.Code, problem.Detail
		}
		return refusal
	}
	if out == nil {
		return nil
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, maxAnswer)).Decode(out); err != nil &&
		!errors.Is(err, io.EOF) {
		return fmt.Errorf("ядро: ответ на %s %s не разобран: %w", method, path, err)
	}
	return nil
}
