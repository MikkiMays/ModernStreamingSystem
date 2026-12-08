// Package profile — оформление бота в Telegram: имя, описания, команды, кнопка меню лички, права по умолчанию,
// настройки и фото профиля. Служба сверяет его сама при каждом запуске, но в Telegram шлёт только изменившееся.
//
// Зачем отметки. Telegram ограничивает смену имени и описаний жёстко: после нескольких вызовов подряд `setMyName`
// отвечает 429 с ожиданием в часы, а каждое `setMyProfilePhoto` добавляет фото в историю профиля бота. Поэтому у
// каждого запроса своя отметка в `bot_state['profile']` — ключ запроса (метод и язык) → SHA-256 канонического JSON
// его параметров и SHA-256 его файлов: правка описания не перезаливает фото, а перезапуск службы не шлёт ничего.
// Отказ одного запроса (4xx, кроме 429: повтор ответит так же) пропускает только его — запросы после него уходят;
// 429, 5xx и сбой сети обрывают круг. Отметки прошедших запросов сохранены, отказанный уйдёт в следующем круге.
package profile

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// stateKey — ключ отметок оформления в bot_state.
const stateKey = "profile"

const (
	// callWait — срок одного запроса оформления: все они короткие, фото — десятки КиБ.
	callWait = 30 * time.Second
	// stampWait — срок записи отметки.
	stampWait = 5 * time.Second
)

// Тексты бота. Пределы Bot API: описание — до 512 символов, короткое — до 120 (проверяет тест).
const (
	descriptionRU = "Cord — видеовстречи, игры и кино прямо в Telegram. Добавьте бота в беседу — у неё появится " +
		"своя встреча, а в группе с темами своя встреча будет у каждой темы. Кнопка «Открыть Cord» открывает её на " +
		"весь экран, без регистрации."
	descriptionEN = "Cord — video meetings, games and movies right in Telegram. Add the bot to a group and it gets " +
		"its own meeting; in a group with topics, every topic gets one. The “Open Cord” button opens it full " +
		"screen, no sign-up."
	shortRU = "Видеовстречи, игры и кино прямо в беседах Telegram."
	shortEN = "Video meetings, games and movies right in Telegram chats."
)

// avatar — фото профиля: знак Cord на чёрном, JPG 640×640 (из `/opt/assets/cord-bot-avatar.svg`). Telegram
// принимает статичное фото профиля только в JPG (InputProfilePhotoStatic).
//
//go:embed assets/avatar.jpg
var avatar []byte

// Request — запрос оформления: метод Bot API и параметры. Без файлов он уходит JSON-телом; с файлами — multipart:
// параметры полями (строка — как есть, объект — JSON), файлы — частями по ключам Files, на которые параметры
// ссылаются как `attach://<ключ>`.
type Request struct {
	Method string
	Params any
	Files  map[string]botapi.File
}

// staticPhoto — InputProfilePhotoStatic: фото уже загружено частью multipart.
type staticPhoto struct {
	Type  string `json:"type"`
	Photo string `json:"photo"`
}

// Desired — оформление бота, по порядку; miniAppURL — адрес Mini App для кнопки меню лички (TELEGRAM_MINIAPP_URL).
func Desired(miniAppURL string) []Request {
	return []Request{
		{Method: "setMyName", Params: map[string]any{"name": "Cord"}},
		{Method: "setMyDescription", Params: map[string]any{"description": descriptionRU, "language_code": "ru"}},
		{Method: "setMyDescription", Params: map[string]any{"description": descriptionEN}},
		{Method: "setMyShortDescription", Params: map[string]any{"short_description": shortRU, "language_code": "ru"}},
		{Method: "setMyShortDescription", Params: map[string]any{"short_description": shortEN}},
		// Команда одна — `/cord`, эфемерная: её и ответ на неё видят только отправивший и бот, беседа не засоряется.
		// Прежние команды setMyCommands заменяет целиком; отметки deleteMyCommands шага 1 Apply забудет сам.
		{Method: "setMyCommands", Params: map[string]any{"commands": []map[string]any{
			{"command": "cord", "description": "Open Cord for this chat", "is_ephemeral": true}}}},
		{Method: "setMyCommands", Params: map[string]any{"commands": []map[string]any{
			{"command": "cord", "description": "Открыть Cord этой беседы", "is_ephemeral": true}},
			"language_code": "ru"}},
		// Кнопка меню лички — та же, что владелец задал в BotFather: служба держит её такой.
		{Method: "setChatMenuButton", Params: map[string]any{"menu_button": map[string]any{
			"type": "web_app", "text": "Cord", "web_app": botapi.WebAppInfo{URL: miniAppURL}}}},
		// Права, что Telegram предложит, когда бота делают админом беседы: закреп кнопки, темы, служебный доступ.
		// Прочие права группы — явно false, как в прежнем боте (`services/cord_services/telegram.py`).
		{Method: "setMyDefaultAdministratorRights", Params: map[string]any{"for_channels": false, "rights": map[string]any{
			"is_anonymous":              false,
			"can_manage_chat":           true,
			"can_delete_messages":       false,
			"can_manage_video_chats":    false,
			"can_restrict_members":      false,
			"can_promote_members":       false,
			"can_change_info":           false,
			"can_invite_users":          false,
			"can_post_stories":          false,
			"can_edit_stories":          false,
			"can_delete_stories":        false,
			"can_pin_messages":          true,
			"can_manage_topics":         true,
			"can_manage_tags":           false,
			"can_send_welcome_messages": false,
		}}},
		// Группы — можно; режим приватности включён: бот видит только команды и ответы ему.
		{Method: "setMySettings", Params: map[string]any{
			"can_join_groups":             true,
			"can_read_all_group_messages": false,
			"supports_inline_queries":     false,
			"supports_guest_queries":      false,
		}},
		{Method: "setMyProfilePhoto",
			Params: map[string]any{"photo": staticPhoto{Type: "static", Photo: "attach://avatar"}},
			Files:  map[string]botapi.File{"avatar": {Name: "avatar.jpg", Data: avatar}}},
	}
}

// Apply шлёт в Telegram запросы reqs, отметки которых в базе нет или устарели, по порядку, и отмечает каждый удачный
// сразу. Отказ 4xx, кроме 429, — дело одного запроса: он без отметки, в журнале, круг идёт дальше, а в конце Apply
// возвращает ошибку «часть оформления не принята». 429 (*botapi.Error в цепочке ошибки с RetryAfter), 5xx, сбой сети
// и отмена обрывают круг. Отметки запросов, которых в reqs больше нет, забываются: вернись такой запрос — он уйдёт
// снова, а не будет пропущен по старой отметке.
func Apply(ctx context.Context, api *botapi.Client, st *store.Store, reqs []Request) error {
	type planned struct {
		Request
		key, stamp string
	}
	plan := make([]planned, 0, len(reqs))
	for _, r := range reqs {
		key, stamp, err := r.mark()
		if err != nil {
			return fmt.Errorf("оформление: %s: %w", r.Method, err)
		}
		if slices.ContainsFunc(plan, func(p planned) bool { return p.key == key }) {
			// Два запроса с одним ключом делили бы одну отметку и сбивали её друг другу каждый круг.
			return fmt.Errorf("оформление: запрос %s повторён", key)
		}
		plan = append(plan, planned{r, key, stamp})
	}

	var stored map[string]string
	if _, err := st.State(ctx, stateKey, &stored); err != nil {
		return fmt.Errorf("оформление: %w", err)
	}
	applied := make(map[string]string, len(plan))
	for _, p := range plan {
		if stamp, ok := stored[p.key]; ok {
			applied[p.key] = stamp
		}
	}
	if len(applied) != len(stored) {
		if err := save(ctx, st, applied); err != nil {
			return err
		}
	}
	var refused []string
	for _, p := range plan {
		if applied[p.key] == p.stamp {
			continue
		}
		if err := send(ctx, api, p.Request); err != nil {
			refusal, rejected := permanent(err)
			if !rejected {
				return fmt.Errorf("оформление: %w", err)
			}
			// Параметры запроса в журнал не идут: метода, ключа и отказа хватает, чтобы найти, что поправить.
			slog.WarnContext(ctx, "оформление бота: Telegram не принял запрос, он пропущен до следующего круга",
				"method", p.Method, "key", p.key, "code", refusal.Code, "description", refusal.Description)
			refused = append(refused, p.key)
			continue
		}
		applied[p.key] = p.stamp
		if err := save(ctx, st, applied); err != nil {
			return err
		}
	}
	if len(refused) > 0 {
		return fmt.Errorf("оформление: часть оформления не принята: %s", strings.Join(refused, ", "))
	}
	return nil
}

// permanent — отказ ли это одного запроса: Bot API ответил 4xx, кроме 429. Повтор тех же параметров ответит так же,
// и обрыв круга на нём не дал бы уйти запросам после него никогда. 429, 5xx, сеть и отмена — общие для всего круга.
func permanent(err error) (*botapi.Error, bool) {
	var refusal *botapi.Error
	if !errors.As(err, &refusal) {
		return nil, false
	}
	code := refusal.Code
	return refusal, code >= 400 && code <= 499 && code != http.StatusTooManyRequests
}

// save записывает отметки. Отметка удачного запроса пишется и при остановке службы (свой срок, без отмены): иначе
// после перезапуска запрос ушёл бы второй раз — а фото легло бы в историю профиля ещё одним.
func save(ctx context.Context, st *store.Store, applied map[string]string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), stampWait)
	defer cancel()
	if err := st.SetState(ctx, stateKey, applied); err != nil {
		return fmt.Errorf("оформление: отметка: %w", err)
	}
	return nil
}

// send — запрос в Telegram: JSON-телом или, если есть файлы, multipart.
func send(ctx context.Context, api *botapi.Client, r Request) error {
	ctx, cancel := context.WithTimeout(ctx, callWait)
	defer cancel()
	if len(r.Files) == 0 {
		return api.Call(ctx, r.Method, r.Params, nil)
	}
	fields, err := fields(r.Params)
	if err != nil {
		return fmt.Errorf("%s: %w", r.Method, err)
	}
	return api.Upload(ctx, r.Method, fields, r.Files, nil)
}

// fields — параметры полями multipart: строка — как есть, прочее (объект, число, логическое) — его JSON, как Bot API
// и читает поля-объекты в multipart.
func fields(params any) (map[string]string, error) {
	raw, err := json.Marshal(params)
	if err != nil {
		return nil, fmt.Errorf("параметры не собраны: %w", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil, fmt.Errorf("параметры multipart — не объект: %w", err)
	}
	out := make(map[string]string, len(top))
	for name, value := range top {
		var text string
		if json.Unmarshal(value, &text) == nil {
			out[name] = text
			continue
		}
		out[name] = string(value)
	}
	return out, nil
}

// mark — ключ отметки запроса (метод и, если есть, `:язык`) и сама отметка: SHA-256 канонического JSON параметров,
// а у запроса с файлами — SHA-256 канонического JSON из параметров и SHA-256 содержимого каждого файла.
func (r Request) mark() (key, stamp string, err error) {
	params, err := canonical(r.Params)
	if err != nil {
		return "", "", err
	}
	key = r.Method
	var named struct {
		LanguageCode string `json:"language_code"`
	}
	// Параметры не объект (nil — `null`) — языка нет, ключ — метод.
	if json.Unmarshal(params, &named) == nil && named.LanguageCode != "" {
		key += ":" + named.LanguageCode
	}
	marked := params
	if len(r.Files) > 0 {
		files := make(map[string]string, len(r.Files))
		for _, name := range slices.Sorted(maps.Keys(r.Files)) {
			sum := sha256.Sum256(r.Files[name].Data)
			files[name] = hex.EncodeToString(sum[:])
		}
		marked, err = json.Marshal(struct {
			Params json.RawMessage   `json:"params"`
			Files  map[string]string `json:"files"`
		}{params, files})
		if err != nil {
			return "", "", err
		}
	}
	sum := sha256.Sum256(marked)
	return key, hex.EncodeToString(sum[:]), nil
}

// canonical — JSON параметров в одном виде, как бы они ни были заданы (карта, структура): ключи объектов по
// алфавиту, числа — как записаны. Отметка зависит от содержания запроса, а не от того, как его собрали в коде.
func canonical(params any) ([]byte, error) {
	raw, err := json.Marshal(params)
	if err != nil {
		return nil, fmt.Errorf("параметры не собраны: %w", err)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var tree any
	if err := decoder.Decode(&tree); err != nil {
		return nil, fmt.Errorf("параметры не разобраны: %w", err)
	}
	return json.Marshal(tree)
}
