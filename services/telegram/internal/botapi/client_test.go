package botapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// token — в виде настоящего токена бота: число, двоеточие, секретная часть. Её не должно быть ни в одной ошибке.
const (
	token  = "123:SECRET-token"
	secret = "SECRET-token"
)

// fakeAPI — фальшивый Bot API: answer отвечает на каждый запрос, адрес клиента — srv.URL.
func fakeAPI(t *testing.T, answer http.HandlerFunc) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(answer)
	t.Cleanup(srv.Close)
	return srv
}

func TestCallDecodesResult(t *testing.T) {
	var method, path, contentType string
	var params map[string]any
	srv := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		method, path, contentType = r.Method, r.URL.Path, r.Header.Get("Content-Type")
		_ = json.NewDecoder(r.Body).Decode(&params)
		_, _ = io.WriteString(w, `{"ok":true,"result":{"message_id":77,"chat":{"id":-1001234567890,`+
			`"type":"supergroup","title":"Друзья","is_forum":true},"from":{"id":42,"is_bot":true,`+
			`"first_name":"Cord","username":"cord_online_bot"},"text":"Привет","message_thread_id":9}}`)
	})

	var sent Message
	// Косая черта в конце TELEGRAM_API_URL не удваивается в пути.
	err := New(srv.URL+"/", token, srv.Client()).Call(context.Background(), "sendMessage",
		map[string]any{"chat_id": -1001234567890, "text": "Привет"}, &sent)
	if err != nil {
		t.Fatalf("Call: %v", err)
	}

	if method != http.MethodPost || path != "/bot"+token+"/sendMessage" {
		t.Errorf("запрос = %s %s, ждали POST /bot<токен>/sendMessage", method, path)
	}
	if contentType != "application/json" {
		t.Errorf("Content-Type = %q, ждали application/json", contentType)
	}
	if params["text"] != "Привет" || params["chat_id"] != float64(-1001234567890) {
		t.Errorf("параметры = %v", params)
	}
	want := Message{
		MessageID:       77,
		Chat:            Chat{ID: -1001234567890, Type: "supergroup", Title: "Друзья", IsForum: true},
		From:            &User{ID: 42, IsBot: true, FirstName: "Cord", Username: "cord_online_bot"},
		Text:            "Привет",
		MessageThreadID: 9,
	}
	if sent.From == nil || *sent.From != *want.From {
		t.Fatalf("From = %+v, ждали %+v", sent.From, want.From)
	}
	// Message несравним (в нём срезы — фото беседы): сверка по полям.
	sent.From, want.From = nil, nil
	if !reflect.DeepEqual(sent, want) {
		t.Fatalf("сообщение = %+v, ждали %+v", sent, want)
	}
}

func TestCallWithoutParamsAndResult(t *testing.T) {
	var body string
	srv := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
	})

	// Без параметров уходит пустой объект (Telegram ждёт JSON), ответ не нужен — out nil.
	if err := New(srv.URL, token, srv.Client()).Call(context.Background(), "deleteWebhook", nil, nil); err != nil {
		t.Fatalf("Call: %v", err)
	}
	if body != "{}" {
		t.Fatalf("тело = %q, ждали {}", body)
	}
}

func TestUpdateDecodesAllKinds(t *testing.T) {
	srv := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"ok":true,"result":[
			{"update_id":5,"message":{"message_id":1,"chat":{"id":42,"type":"private"},
				"from":{"id":42,"is_bot":false,"first_name":"Ника","last_name":"Г","language_code":"ru"},"text":"/start"}},
			{"update_id":6,"my_chat_member":{"chat":{"id":-100,"type":"group","title":"Г"},
				"from":{"id":42,"is_bot":false,"first_name":"Ника"},
				"old_chat_member":{"status":"left","user":{"id":7,"is_bot":true,"first_name":"Cord"}},
				"new_chat_member":{"status":"member","user":{"id":7,"is_bot":true,"first_name":"Cord"}}}},
			{"update_id":7,"callback_query":{"id":"cb-1","from":{"id":42,"is_bot":false,"first_name":"Ника"},
				"message":{"message_id":3,"chat":{"id":42,"type":"private"}},"data":"support:1"}}]}`)
	})

	var updates []Update
	err := New(srv.URL, token, srv.Client()).Call(context.Background(), "getUpdates",
		map[string]any{"offset": 5, "timeout": 50}, &updates)
	if err != nil {
		t.Fatalf("Call: %v", err)
	}
	if len(updates) != 3 {
		t.Fatalf("обновлений = %d, ждали 3", len(updates))
	}
	if u := updates[0]; u.UpdateID != 5 || u.Message == nil || u.Message.Text != "/start" ||
		u.Message.From == nil || u.Message.From.LanguageCode != "ru" || u.Message.From.LastName != "Г" {
		t.Errorf("сообщение = %+v", u.Message)
	}
	if m := updates[1].MyChatMember; m == nil || m.Chat.ID != -100 || m.From.ID != 42 ||
		m.OldChatMember.Status != "left" || m.NewChatMember.Status != "member" {
		t.Errorf("my_chat_member = %+v", m)
	}
	if q := updates[2].CallbackQuery; q == nil || q.ID != "cb-1" || q.From.ID != 42 || q.Data != "support:1" ||
		q.Message == nil || q.Message.MessageID != 3 {
		t.Errorf("callback_query = %+v", q)
	}
}

func TestOkFalseBecomesError(t *testing.T) {
	srv := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}`)
	})

	err := New(srv.URL, token, srv.Client()).Call(context.Background(), "sendMessage",
		map[string]any{"chat_id": 1, "text": "x"}, nil)

	var refusal *Error
	if !errors.As(err, &refusal) {
		t.Fatalf("ошибка = %v, ждали *botapi.Error", err)
	}
	want := Error{Method: "sendMessage", Code: 400, Description: "Bad Request: chat not found"}
	if *refusal != want {
		t.Fatalf("отказ = %+v, ждали %+v", *refusal, want)
	}
	if text := err.Error(); !strings.Contains(text, "sendMessage") || !strings.Contains(text, "chat not found") {
		t.Fatalf("текст ошибки без метода или описания: %s", text)
	}
}

func TestRetryAfterIsParsed(t *testing.T) {
	srv := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 7",`+
			`"parameters":{"retry_after":7}}`)
	})

	err := New(srv.URL, token, srv.Client()).Call(context.Background(), "setMyName", map[string]any{"name": "Cord"}, nil)

	var refusal *Error
	if !errors.As(err, &refusal) {
		t.Fatalf("ошибка = %v, ждали *botapi.Error", err)
	}
	if refusal.Code != 429 || refusal.RetryAfter != 7*time.Second || refusal.Method != "setMyName" {
		t.Fatalf("отказ = %+v, ждали 429 и повтор через 7s", *refusal)
	}
}

func TestTokenNeverInErrors(t *testing.T) {
	// Адрес закрытого сервера: соединение отвергнуто — net/http вернул бы *url.Error с полным адресом.
	closed := httptest.NewServer(http.NotFoundHandler())
	closedURL := closed.URL
	closed.Close()

	// echo — ответ 500 не от Telegram (прокси, балансировщик): страница с адресом запроса внутри.
	echo := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = fmt.Fprintf(w, "<html>500 Internal Server Error at %s</html>", r.URL.Path)
	})
	// redirect — Telegram не переадресует; переадресация с адресом-токеном в Location не исполняется и не печатается.
	redirect := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://elsewhere.invalid"+r.URL.Path, http.StatusFound)
	})
	// cut — обрыв посреди ответа: заголовки ушли, тело оборвано.
	cut := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "1000")
		_, _ = io.WriteString(w, `{"ok":true,"result":`)
		conn, _, err := http.NewResponseController(w).Hijack()
		if err == nil {
			_ = conn.Close()
		}
	})
	// slow — отвечает позже срока вызова.
	slow := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		// Тело дочитано — сервер следит за соединением и отменяет r.Context(), когда клиент уходит.
		_, _ = io.Copy(io.Discard, r.Body)
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	})
	canceled, cancel := context.WithCancel(context.Background())
	cancel()

	cases := []struct {
		name string
		call func() error
	}{
		{"сервер закрыт", func() error {
			return New(closedURL, token, nil).Call(context.Background(), "getMe", nil, nil)
		}},
		{"сервер закрыт, выгрузка", func() error {
			return New(closedURL, token, nil).Upload(context.Background(), "setMyProfilePhoto",
				map[string]string{"photo": "attach://avatar"}, map[string]File{"avatar": {Name: "a.jpg", Data: []byte{1}}}, nil)
		}},
		{"ответ 500 с адресом", func() error {
			return New(echo.URL, token, echo.Client()).Call(context.Background(), "getMe", nil, nil)
		}},
		{"переадресация", func() error {
			return New(redirect.URL, token, redirect.Client()).Call(context.Background(), "getMe", nil, nil)
		}},
		{"обрыв ответа", func() error {
			return New(cut.URL, token, cut.Client()).Call(context.Background(), "getMe", nil, nil)
		}},
		{"срок вызова вышел", func() error {
			ctx, stop := context.WithTimeout(context.Background(), 50*time.Millisecond)
			defer stop()
			return New(slow.URL, token, slow.Client()).Call(ctx, "getUpdates", nil, nil)
		}},
		{"вызов отменён", func() error {
			return New(echo.URL, token, echo.Client()).Call(canceled, "getMe", nil, nil)
		}},
		{"битый адрес Bot API", func() error {
			// url.Parse вернул бы ошибку с адресом целиком.
			return New("http://bad host", token, nil).Call(context.Background(), "getMe", nil, nil)
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.call()
			if err == nil {
				t.Fatal("ждали ошибку")
			}
			for _, text := range []string{err.Error(), fmt.Sprintf("%+v", err), fmt.Sprintf("%#v", err)} {
				for _, leak := range []string{secret, "/bot"} {
					if strings.Contains(text, leak) {
						t.Fatalf("в ошибке %q: %s", leak, text)
					}
				}
			}
			// *url.Error в цепочке — тот же адрес с токеном для любого, кто его достанет errors.As.
			var withURL *url.Error
			if errors.As(err, &withURL) {
				t.Fatalf("в цепочке ошибки остался *url.Error: %v", err)
			}
			if !strings.Contains(err.Error(), "getMe") && !strings.Contains(err.Error(), "getUpdates") &&
				!strings.Contains(err.Error(), "setMyProfilePhoto") {
				t.Fatalf("в ошибке нет метода: %s", err)
			}
		})
	}
}

func TestCanceledCallKeepsContextError(t *testing.T) {
	srv := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"ok":true,"result":[]}`)
	})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	// Опрос по отмене выходит молча — ему нужно отличить отмену от сбоя сети.
	err := New(srv.URL, token, srv.Client()).Call(ctx, "getUpdates", nil, nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("ошибка = %v, ждали context.Canceled в цепочке", err)
	}
}

func TestNonJSONAnswerIsError(t *testing.T) {
	srv := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, "<html>502 Bad Gateway</html>")
	})

	err := New(srv.URL, token, srv.Client()).Call(context.Background(), "getMe", nil, nil)

	// Не Telegram, а прокси перед ним: код ответа HTTP — в Code, чтобы опрос отличил отказ от сети.
	var refusal *Error
	if !errors.As(err, &refusal) || refusal.Code != http.StatusBadGateway || refusal.Method != "getMe" {
		t.Fatalf("ошибка = %#v, ждали *botapi.Error с кодом 502", err)
	}
	if strings.Contains(err.Error(), "<html>") {
		t.Fatalf("тело чужой страницы попало в текст ошибки: %s", err)
	}
}

func TestOversizedAnswerIsError(t *testing.T) {
	srv := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"ok":true,"result":"`)
		_, _ = w.Write(bytes.Repeat([]byte("a"), maxAnswer))
		_, _ = io.WriteString(w, `"}`)
	})

	var out string
	err := New(srv.URL, token, srv.Client()).Call(context.Background(), "getUpdates", nil, &out)
	if err == nil || !strings.Contains(err.Error(), "getUpdates") {
		t.Fatalf("ошибка = %v, ждали отказ по размеру ответа", err)
	}
	if out != "" {
		t.Fatal("ответ сверх предела всё равно разобран")
	}
}

func TestUploadIsMultipart(t *testing.T) {
	avatar := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01}
	var path, contentType, photo, fileName string
	var got []byte
	srv := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		path, contentType = r.URL.Path, r.Header.Get("Content-Type")
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Errorf("тело не multipart: %v", err)
			return
		}
		photo = r.FormValue("photo")
		file, header, err := r.FormFile("avatar")
		if err != nil {
			t.Errorf("файла avatar нет: %v", err)
			return
		}
		defer func() { _ = file.Close() }()
		fileName = header.Filename
		got, _ = io.ReadAll(file)
		_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
	})

	var done bool
	err := New(srv.URL, token, srv.Client()).Upload(context.Background(), "setMyProfilePhoto",
		map[string]string{"photo": "attach://avatar"},
		map[string]File{"avatar": {Name: "avatar.jpg", Data: avatar}}, &done)
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}

	if path != "/bot"+token+"/setMyProfilePhoto" {
		t.Errorf("путь = %s", path)
	}
	if !strings.HasPrefix(contentType, "multipart/form-data; boundary=") {
		t.Errorf("Content-Type = %q, ждали multipart/form-data", contentType)
	}
	if photo != "attach://avatar" {
		t.Errorf("поле photo = %q, ждали attach://avatar", photo)
	}
	if fileName != "avatar.jpg" || !bytes.Equal(got, avatar) {
		t.Errorf("файл avatar = %q %x, ждали avatar.jpg %x", fileName, got, avatar)
	}
	if !done {
		t.Error("result не разобран")
	}
}

func TestUploadRefusalIsError(t *testing.T) {
	srv := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: PHOTO_INVALID_DIMENSIONS"}`)
	})

	err := New(srv.URL, token, srv.Client()).Upload(context.Background(), "setMyProfilePhoto",
		map[string]string{"photo": "attach://avatar"}, map[string]File{"avatar": {Name: "a.jpg", Data: []byte{1}}}, nil)

	var refusal *Error
	if !errors.As(err, &refusal) || refusal.Code != 400 || refusal.Method != "setMyProfilePhoto" {
		t.Fatalf("ошибка = %v, ждали *botapi.Error 400 setMyProfilePhoto", err)
	}
}

func TestClientDoesNotPrintToken(t *testing.T) {
	client := New("https://api.telegram.org", token, nil)
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x", "%d"} {
		for _, value := range []any{client, *client} {
			if text := fmt.Sprintf(verb, value); strings.Contains(text, secret) {
				t.Fatalf("клиент напечатал токен глаголом %s: %s", verb, text)
			}
		}
	}
	var journal bytes.Buffer
	slog.New(slog.NewTextHandler(&journal, nil)).Info("клиент", "api", client)
	slog.New(slog.NewJSONHandler(&journal, nil)).Info("клиент", "api", client)
	if strings.Contains(journal.String(), secret) {
		t.Fatalf("клиент выдал токен в журнал: %s", journal.String())
	}
}

func TestClientOutlivesLongPoll(t *testing.T) {
	// getUpdates держит запрос до 50 с: общий тайм-аут клиента должен быть с запасом больше, и свой hc с малым
	// тайм-аутом его не урезает.
	for _, hc := range []*http.Client{nil, {Timeout: 5 * time.Second}} {
		client := New("https://api.telegram.org", token, hc)
		if client.http.Timeout < 60*time.Second {
			t.Fatalf("тайм-аут клиента = %s, длинный опрос (50 с) не уложится", client.http.Timeout)
		}
	}
	// Чужой hc не меняется: клиент работает с копией.
	own := &http.Client{Timeout: 5 * time.Second}
	New("https://api.telegram.org", token, own)
	if own.Timeout != 5*time.Second || own.CheckRedirect != nil {
		t.Fatal("New поменял переданный http.Client")
	}
}

// filePath — путь файла из getFile: в ошибки и журнал он не попадает, как и токен.
const filePath = "profile_photos/file_17.jpg"

func TestDownload(t *testing.T) {
	picture := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01}
	var method, path, query string
	srv := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		method, path, query = r.Method, r.URL.Path, r.URL.RawQuery
		_, _ = w.Write(picture)
	})

	// Косая черта в конце TELEGRAM_API_URL не удваивается в пути.
	got, err := New(srv.URL+"/", token, srv.Client()).Download(context.Background(), filePath, 1024)
	if err != nil {
		t.Fatalf("Download: %v", err)
	}
	if method != http.MethodGet || path != "/file/bot"+token+"/"+filePath || query != "" {
		t.Errorf("запрос = %s %s?%s, ждали GET /file/bot<токен>/<путь>", method, path, query)
	}
	if !bytes.Equal(got, picture) {
		t.Fatalf("файл = %x, ждали %x", got, picture)
	}
}

func TestDownloadRefusesOddPath(t *testing.T) {
	// Путь приходит из ответа getFile и идёт в адрес запроса с токеном: всё, что не похоже на путь файла Telegram,
	// отвергается до сети — ни выхода из каталога файлов бота, ни своих параметров запроса.
	var asked atomic.Int32
	srv := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		asked.Add(1)
		_, _ = io.WriteString(w, "x")
	})
	client := New(srv.URL, token, srv.Client())
	for _, odd := range []string{"../x", "/abs", "a b", "x?y", "", "..", "photos/../../x", "photos/..", "x#y",
		"photos/%2e%2e/x", "photos\\x", "фото/1.jpg", "a\nb", strings.Repeat("a", 257)} {
		got, err := client.Download(context.Background(), odd, 1024)
		if err == nil || got != nil {
			t.Errorf("%q: Download = %q, %v; ждали отказ", odd, got, err)
			continue
		}
		if odd != "" && odd != ".." && strings.Contains(err.Error(), odd) {
			t.Errorf("%q: путь попал в текст ошибки: %s", odd, err)
		}
	}
	if n := asked.Load(); n != 0 {
		t.Fatalf("с негодным путём ушло запросов: %d, ждали 0", n)
	}
	// Точки внутри имён и вложенные каталоги — обычный путь; 256 знаков — предел.
	for _, fine := range []string{"photos/file_1.jpg", "a..b/c", "stickers/file-2.webp", "thumbnails/a/b/file_3.jpg",
		strings.Repeat("a", 256)} {
		if _, err := client.Download(context.Background(), fine, 1024); err != nil {
			t.Errorf("%q: %v; ждали файл", fine, err)
		}
	}
	// Предел размера — обязателен: без него чужой ответ читался бы в память целиком.
	before := asked.Load()
	for _, limit := range []int64{0, -1} {
		if got, err := client.Download(context.Background(), filePath, limit); err == nil || got != nil {
			t.Errorf("предел %d: Download = %q, %v; ждали отказ", limit, got, err)
		}
	}
	if asked.Load() != before {
		t.Fatal("без предела размера запрос всё равно ушёл")
	}
}

func TestDownloadTooBig(t *testing.T) {
	const limit = 4096
	// release отпускает обработчик, что ждёт после заголовков; отмена — раньше закрытия сервера (Cleanup идёт с конца).
	release := make(chan struct{})
	srv := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		size := limit
		if strings.Contains(r.URL.Path, "big") {
			size = limit + 1
		}
		switch {
		case strings.Contains(r.URL.Path, "chunked"):
			// Без Content-Length: размер виден только по ходу чтения.
			_, _ = w.Write([]byte{0xFF})
			_ = http.NewResponseController(w).Flush()
			_, _ = w.Write(bytes.Repeat([]byte{0xFF}, size-1))
		case strings.Contains(r.URL.Path, "stalled"):
			// Размер назван, заголовки ушли, а тело не идёт: ждать его незачем.
			w.Header().Set("Content-Length", strconv.Itoa(size))
			w.WriteHeader(http.StatusOK)
			_ = http.NewResponseController(w).Flush()
			select {
			case <-r.Context().Done():
			case <-release:
			}
		default:
			// Как у Telegram: размер назван в Content-Length. Без явного заголовка сервер Go шлёт тело больше 2 КиБ
			// кусками, и ветка названного размера не проверялась бы.
			w.Header().Set("Content-Length", strconv.Itoa(size))
			_, _ = w.Write(bytes.Repeat([]byte{0xFF}, size))
		}
	})
	t.Cleanup(func() { close(release) })
	client := New(srv.URL, token, srv.Client())

	// Тест проверяет сам себя: какой размер сервер называет на каждом пути (-1 — не называет).
	for path, declared := range map[string]int64{"fits.jpg": limit, "big.jpg": limit + 1, "fits-chunked.jpg": -1,
		"big-chunked.jpg": -1, "big-stalled.jpg": limit + 1} {
		response, err := srv.Client().Get(srv.URL + "/file/bot" + token + "/" + path)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		_ = response.Body.Close()
		if response.ContentLength != declared {
			t.Fatalf("%s: сервер назвал размер %d, тест ждёт %d", path, response.ContentLength, declared)
		}
	}

	for _, path := range []string{"fits.jpg", "fits-chunked.jpg"} {
		got, err := client.Download(context.Background(), path, limit)
		if err != nil || len(got) != limit {
			t.Errorf("%s: %d байт, %v; ждали ровно %d", path, len(got), err, limit)
		}
	}
	for _, path := range []string{"big.jpg", "big-chunked.jpg", "big-stalled.jpg"} {
		// Срок — страховка теста: отказ по названному размеру приходит сразу, тела не дожидаясь.
		ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
		started := time.Now()
		got, err := client.Download(ctx, path, limit)
		elapsed := time.Since(started)
		stop()
		if err == nil || got != nil {
			t.Errorf("%s: %d байт, %v; ждали отказ по размеру", path, len(got), err)
			continue
		}
		var refusal *Error
		if errors.As(err, &refusal) {
			t.Errorf("%s: слишком большой файл — не отказ Telegram: %v", path, err)
		}
		if errors.Is(err, context.DeadlineExceeded) || elapsed > 2*time.Second {
			t.Errorf("%s: отказ через %s (%v) — ждали сразу, по размеру, а не по сроку", path, elapsed, err)
		}
		if !strings.Contains(err.Error(), "file") || !strings.Contains(err.Error(), "больше") ||
			strings.Contains(err.Error(), path) {
			t.Errorf("%s: текст ошибки %q — ждали метод file, отказ по размеру и без пути", path, err)
		}
	}
}

func TestDownloadErrorHidesToken(t *testing.T) {
	closed := httptest.NewServer(http.NotFoundHandler())
	closedURL := closed.URL
	closed.Close()

	// echo — отказ с адресом запроса в теле: у Telegram это JSON, у прокси перед ним — страница.
	echo := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = fmt.Fprintf(w, `{"ok":false,"error_code":404,"description":"Not Found: %s"}`, r.URL.Path)
	})
	redirect := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://elsewhere.invalid"+r.URL.Path, http.StatusFound)
	})
	// cut — обрыв посреди файла: заголовки ушли, тело оборвано.
	cut := fakeAPI(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "1000")
		_, _ = w.Write([]byte{0xFF, 0xD8})
		conn, _, err := http.NewResponseController(w).Hijack()
		if err == nil {
			_ = conn.Close()
		}
	})
	slow := fakeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	})
	canceled, cancel := context.WithCancel(context.Background())
	cancel()

	cases := []struct {
		name string
		call func() ([]byte, error)
		code int
		stop error
	}{
		{"сервер закрыт", func() ([]byte, error) {
			return New(closedURL, token, nil).Download(context.Background(), filePath, 1024)
		}, 0, nil},
		{"отказ 404 с адресом", func() ([]byte, error) {
			return New(echo.URL, token, echo.Client()).Download(context.Background(), filePath, 1024)
		}, http.StatusNotFound, nil},
		{"переадресация", func() ([]byte, error) {
			return New(redirect.URL, token, redirect.Client()).Download(context.Background(), filePath, 1024)
		}, http.StatusFound, nil},
		{"обрыв файла", func() ([]byte, error) {
			return New(cut.URL, token, cut.Client()).Download(context.Background(), filePath, 1024)
		}, 0, nil},
		{"срок вызова вышел", func() ([]byte, error) {
			ctx, stop := context.WithTimeout(context.Background(), 50*time.Millisecond)
			defer stop()
			return New(slow.URL, token, slow.Client()).Download(ctx, filePath, 1024)
		}, 0, context.DeadlineExceeded},
		{"вызов отменён", func() ([]byte, error) {
			return New(echo.URL, token, echo.Client()).Download(canceled, filePath, 1024)
		}, 0, context.Canceled},
		{"битый адрес Bot API", func() ([]byte, error) {
			return New("http://bad host", token, nil).Download(context.Background(), filePath, 1024)
		}, 0, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := tc.call()
			if err == nil || got != nil {
				t.Fatalf("Download = %q, %v; ждали ошибку без файла", got, err)
			}
			for _, text := range []string{err.Error(), fmt.Sprintf("%+v", err), fmt.Sprintf("%#v", err)} {
				for _, leak := range []string{secret, "/bot", filePath, "file_17", "127.0.0.1", "elsewhere"} {
					if strings.Contains(text, leak) {
						t.Fatalf("в ошибке %q: %s", leak, text)
					}
				}
			}
			var withURL *url.Error
			if errors.As(err, &withURL) {
				t.Fatalf("в цепочке ошибки остался *url.Error: %v", err)
			}
			if !strings.Contains(err.Error(), "file") {
				t.Fatalf("в ошибке нет метода: %s", err)
			}
			var refusal *Error
			if tc.code != 0 && (!errors.As(err, &refusal) || refusal.Code != tc.code || refusal.Method != "file") {
				t.Fatalf("ошибка = %#v, ждали *botapi.Error{Method: file, Code: %d}", err, tc.code)
			}
			if tc.code == 0 && errors.As(err, &refusal) {
				t.Fatalf("сбой сети выдан за отказ Telegram: %#v", err)
			}
			if tc.stop != nil && !errors.Is(err, tc.stop) {
				t.Fatalf("ошибка = %v, ждали %v в цепочке", err, tc.stop)
			}
		})
	}
}
