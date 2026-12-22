// Package cards — картинки сообщений бота: приветствие в личке и приглашения в беседу. Рисунки собирает
// `web/scripts/brand/invite-cards.mjs`; здесь они вшиты в файл службы, как знаки набора эмодзи.
//
// Картинка уходит в Telegram файлом один раз: дальше — номером файла (`file_id`) из bot_state. Номер помнит и отпечаток
// картинки: новый рисунок загрузится заново сам.
package cards

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

//go:embed assets/*.jpg
var pictures embed.FS

// Welcome — карточка приветствия в личке с ботом.
const Welcome = "welcome"

// Kinds — виды приглашений: просто разговор и по одному на интеграцию встречи.
var Kinds = []string{"talk", "cinema", "music", "chess", "durak", "poker", "gartic", "board"}

// sendWait — срок одной отправки: первая несёт сам файл (до 130 КиБ).
const sendWait = 15 * time.Second

// Card — картинка kind на языке человека: файл и его короткое имя (`<вид>-<язык>`).
type Card struct {
	Name string
	Data []byte
}

// For — карточка вида kind на языке Telegram language; unset — что считать языком, когда его нет (как lang.Russian).
func For(kind, language string, unset bool) (Card, error) {
	name := kind + "-en"
	if lang.Russian(language, unset) {
		name = kind + "-ru"
	}
	data, err := pictures.ReadFile("assets/" + name + ".jpg")
	if err != nil {
		return Card{}, fmt.Errorf("карточка %s: %w", name, err)
	}
	return Card{Name: name, Data: data}, nil
}

// Photo — сообщение с карточкой: куда (ThreadID 0 — без темы), подпись и кнопки.
type Photo struct {
	ChatID, ThreadID int64
	Caption          string
	Markup           botapi.InlineKeyboardMarkup
}

// Sender отправляет карточки. Безопасен для одновременных вызовов: две первые отправки разом загрузят файл дважды.
type Sender struct {
	api *botapi.Client
	st  *store.Store
}

// New — отправка карточек через api; номера файлов — в учёте st.
func New(api *botapi.Client, st *store.Store) *Sender { return &Sender{api: api, st: st} }

// known — загруженная карточка в bot_state.
type known struct {
	Sum    string `json:"sum"`
	FileID string `json:"file_id"`
}

// Send отправляет карточку card сообщением p: номером файла, если Telegram его уже знает, иначе самим файлом. Номер
// Telegram больше не принимает (400) — файл загружается заново. Учёт не ответил — не помеха: уйдёт файл.
func (s *Sender) Send(ctx context.Context, card Card, p Photo) (botapi.Message, error) {
	key := "card:" + card.Name
	sum := sha256.Sum256(card.Data)
	want := hex.EncodeToString(sum[:8])
	var have known
	if found, err := s.st.State(ctx, key, &have); err == nil && found && have.Sum == want && have.FileID != "" {
		sent, err := s.byID(ctx, have.FileID, p)
		var refusal *botapi.Error
		if err == nil || !errors.As(err, &refusal) || refusal.Code != 400 {
			return sent, err
		}
	}
	sent, id, err := s.upload(ctx, card, p)
	if err != nil {
		return botapi.Message{}, err
	}
	if id != "" {
		// Не записалось — следующая отправка загрузит файл ещё раз.
		_ = s.st.SetState(ctx, key, known{Sum: want, FileID: id})
	}
	return sent, nil
}

func (s *Sender) byID(ctx context.Context, fileID string, p Photo) (sent botapi.Message, err error) {
	call, cancel := context.WithTimeout(ctx, sendWait)
	defer cancel()
	err = s.api.Call(call, "sendPhoto", struct {
		ChatID   int64                       `json:"chat_id"`
		ThreadID int64                       `json:"message_thread_id,omitempty"`
		Photo    string                      `json:"photo"`
		Caption  string                      `json:"caption"`
		Markup   botapi.InlineKeyboardMarkup `json:"reply_markup"`
	}{p.ChatID, p.ThreadID, fileID, p.Caption, p.Markup}, &sent)
	return sent, err
}

func (s *Sender) upload(ctx context.Context, card Card, p Photo) (botapi.Message, string, error) {
	markup, err := json.Marshal(p.Markup)
	if err != nil {
		return botapi.Message{}, "", fmt.Errorf("карточка %s: кнопки: %w", card.Name, err)
	}
	fields := map[string]string{"chat_id": strconv.FormatInt(p.ChatID, 10), "caption": p.Caption,
		"reply_markup": string(markup)}
	if p.ThreadID != 0 {
		fields["message_thread_id"] = strconv.FormatInt(p.ThreadID, 10)
	}
	call, cancel := context.WithTimeout(ctx, sendWait)
	defer cancel()
	var sent struct {
		botapi.Message
		Photo []struct {
			FileID string `json:"file_id"`
		} `json:"photo"`
	}
	err = s.api.Upload(call, "sendPhoto", fields,
		map[string]botapi.File{"photo": {Name: card.Name + ".jpg", Data: card.Data}}, &sent)
	if err != nil || len(sent.Photo) == 0 {
		return sent.Message, "", err
	}
	// Размеры — от меньшего к большему: номер последнего и есть исходная картинка.
	return sent.Message, sent.Photo[len(sent.Photo)-1].FileID, nil
}
