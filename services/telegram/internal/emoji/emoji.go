// Package emoji — набор кастомных эмодзи Cord в Telegram: `cord_by_<имя бота>`, восемь знаков (`assets/`, PNG 100×100
// из `/opt/assets/emoji/`). Иконка кнопки (`icon_custom_emoji_id`) — номер эмодзи из такого набора, а набор Telegram
// даёт создать только боту и только на имя человека — владельца набора (TELEGRAM_OWNER_ID).
//
// Служба держит набор сама: при запуске спрашивает его у Telegram, нет — создаёт, неполный — дополняет; номера
// эмодзи по именам — в `bot_state['emoji']`, откуда их берут кнопки (IDs). Имена номерам даются по порядку знаков в
// наборе, а не по сопоставленному им обычному эмодзи: его Telegram возвращает в своём написании (с селектором
// варианта или без), а порядок — тот, в котором служба знаки добавила.
package emoji

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Names — эмодзи набора по порядку: в этом порядке они добавляются в набор и по нему получают имена их номера.
// Новое — только в конец: эмодзи уже созданного набора служба не переставляет.
var Names = []string{"cord", "live", "new", "game", "cinema", "guest", "music", "topic"}

// emojiList — обычный эмодзи, который Telegram сопоставляет каждому знаку (поиск, подсказки, замена у получателя без
// Premium). Только полностью квалифицированные: знак с текстовым начертанием по умолчанию без FE0F (🎟 U+1F39F)
// Telegram может счесть не эмодзи и отвергнуть весь набор — поэтому у гостя 🎫, а у темы полная форма #️⃣.
var emojiList = map[string][]string{
	"cord":   {"🎥"},
	"live":   {"🔴"},
	"new":    {"➕"},
	"game":   {"🎲"},
	"cinema": {"🎬"},
	"guest":  {"🎫"},
	"music":  {"🎵"},
	"topic":  {"#️⃣"},
}

// pictures — картинки знаков: `assets/<имя>.png`.
//
//go:embed assets/*.png
var pictures embed.FS

// stateKey — ключ номеров эмодзи в bot_state.
const stateKey = "emoji"

// title — название набора, которое видят люди.
const title = "Cord"

// callWait — срок одного запроса к Telegram: создание набора несёт восемь картинок по 3 КиБ.
const callWait = 30 * time.Second

// stickerSet — StickerSet: только то, что служба читает.
type stickerSet struct {
	Stickers []struct {
		CustomEmojiID string `json:"custom_emoji_id"`
	} `json:"stickers"`
}

// inputSticker — InputSticker: картинка — частью multipart, на неё — ссылка `attach://<имя>`.
type inputSticker struct {
	Sticker   string   `json:"sticker"`
	Format    string   `json:"format"`
	EmojiList []string `json:"emoji_list"`
}

// Ensure сверяет набор `cord_by_<botUsername>` с Telegram: getStickerSet — набор есть; недостающие по порядку Names —
// addStickerToSet по одному; набора нет (getStickerSet отказал 400) — createNewStickerSet со всеми восемью на имя
// ownerID. Номера эмодзи по именам Names — в bot_state['emoji'] и в ответе. Отказ Telegram (кроме 400 на
// getStickerSet: так он говорит, что набора нет), отказ базы и набор, где после всего меньше восьми эмодзи, —
// ошибка: номера не пишутся, повтор — дело вызывающего. Повтор безопасен: созданное в прошлый раз набор уже держит.
func Ensure(ctx context.Context, api *botapi.Client, st *store.Store, ownerID int64,
	botUsername string) (map[string]string, error) {
	if ownerID <= 0 {
		return nil, errors.New("набор эмодзи: нет владельца набора (TELEGRAM_OWNER_ID)")
	}
	if botUsername == "" {
		return nil, errors.New("набор эмодзи: нет имени бота")
	}
	name := "cord_by_" + botUsername
	set, found, err := read(ctx, api, name)
	if err != nil {
		return nil, err
	}
	switch {
	case !found:
		if err := create(ctx, api, ownerID, name); err != nil {
			return nil, err
		}
		slog.InfoContext(ctx, "набор эмодзи создан", "set", name, "emoji", len(Names))
	case len(set.Stickers) < len(Names):
		missing := Names[len(set.Stickers):]
		for _, emoji := range missing {
			if err := add(ctx, api, ownerID, name, emoji); err != nil {
				return nil, err
			}
		}
		slog.InfoContext(ctx, "набор эмодзи дополнен", "set", name, "added", len(missing))
	}
	if !found || len(set.Stickers) < len(Names) {
		if set, found, err = read(ctx, api, name); err != nil {
			return nil, err
		}
		if !found {
			return nil, fmt.Errorf("набор эмодзи: %s не найден сразу после создания", name)
		}
	}
	ids, err := numbers(set)
	if err != nil {
		return nil, fmt.Errorf("набор эмодзи: %s: %w", name, err)
	}
	if err := st.SetState(ctx, stateKey, ids); err != nil {
		return nil, fmt.Errorf("набор эмодзи: %w", err)
	}
	return ids, nil
}

// IDs — номера эмодзи по именам из bot_state['emoji']; набора ещё нет — пустой словарь: кнопки тогда без иконки.
func IDs(ctx context.Context, st *store.Store) (map[string]string, error) {
	var ids map[string]string
	if _, err := st.State(ctx, stateKey, &ids); err != nil {
		return nil, fmt.Errorf("набор эмодзи: %w", err)
	}
	if ids == nil {
		ids = map[string]string{}
	}
	return ids, nil
}

// read — набор name; false — набора нет: getStickerSet отказал 400 (`STICKERSET_INVALID`). Прочие отказы — ошибка:
// набор, может, и есть, а второй с тем же именем Telegram не создаст.
func read(ctx context.Context, api *botapi.Client, name string) (stickerSet, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, callWait)
	defer cancel()
	var set stickerSet
	err := api.Call(ctx, "getStickerSet", map[string]string{"name": name}, &set)
	var refusal *botapi.Error
	if errors.As(err, &refusal) && refusal.Code == http.StatusBadRequest {
		return stickerSet{}, false, nil
	}
	if err != nil {
		return stickerSet{}, false, fmt.Errorf("набор эмодзи: %w", err)
	}
	return set, true, nil
}

// create — createNewStickerSet: набор эмодзи (`custom_emoji`) из всех знаков Names, без перекраски в цвет текста —
// знак Cord цветной.
func create(ctx context.Context, api *botapi.Client, ownerID int64, name string) error {
	stickers := make([]inputSticker, 0, len(Names))
	files := make(map[string]botapi.File, len(Names))
	for _, emoji := range Names {
		sticker, file, err := prepare(emoji)
		if err != nil {
			return err
		}
		stickers = append(stickers, sticker)
		files[emoji] = file
	}
	encoded, err := json.Marshal(stickers)
	if err != nil {
		return fmt.Errorf("набор эмодзи: эмодзи не собраны: %w", err)
	}
	fields := map[string]string{
		"user_id":          strconv.FormatInt(ownerID, 10),
		"name":             name,
		"title":            title,
		"stickers":         string(encoded),
		"sticker_type":     "custom_emoji",
		"needs_repainting": "false",
	}
	return upload(ctx, api, "createNewStickerSet", fields, files)
}

// add — addStickerToSet: один знак в конец набора.
func add(ctx context.Context, api *botapi.Client, ownerID int64, name, emoji string) error {
	sticker, file, err := prepare(emoji)
	if err != nil {
		return err
	}
	encoded, err := json.Marshal(sticker)
	if err != nil {
		return fmt.Errorf("набор эмодзи: %s не собран: %w", emoji, err)
	}
	fields := map[string]string{
		"user_id": strconv.FormatInt(ownerID, 10),
		"name":    name,
		"sticker": string(encoded),
	}
	return upload(ctx, api, "addStickerToSet", fields, map[string]botapi.File{emoji: file})
}

// prepare — InputSticker знака emoji и его картинка частью `<имя>` (файл `<имя>.png`).
func prepare(emoji string) (inputSticker, botapi.File, error) {
	data, err := pictures.ReadFile("assets/" + emoji + ".png")
	if err != nil {
		return inputSticker{}, botapi.File{}, fmt.Errorf("набор эмодзи: нет картинки %s: %w", emoji, err)
	}
	sticker := inputSticker{Sticker: "attach://" + emoji, Format: "static", EmojiList: emojiList[emoji]}
	return sticker, botapi.File{Name: emoji + ".png", Data: data}, nil
}

// upload — запрос с картинками multipart в свой срок.
func upload(ctx context.Context, api *botapi.Client, method string, fields map[string]string,
	files map[string]botapi.File) error {
	ctx, cancel := context.WithTimeout(ctx, callWait)
	defer cancel()
	if err := api.Upload(ctx, method, fields, files, nil); err != nil {
		return fmt.Errorf("набор эмодзи: %w", err)
	}
	return nil
}

// numbers — номера эмодзи по именам: первые len(Names) эмодзи набора по порядку. Меньше — ошибка: неполный словарь
// дал бы кнопкам не те иконки.
func numbers(set stickerSet) (map[string]string, error) {
	if len(set.Stickers) < len(Names) {
		return nil, fmt.Errorf("в наборе %d эмодзи, ждали %d", len(set.Stickers), len(Names))
	}
	ids := make(map[string]string, len(Names))
	for i, emoji := range Names {
		id := set.Stickers[i].CustomEmojiID
		if id == "" {
			return nil, fmt.Errorf("у эмодзи %s (№%d набора) нет custom_emoji_id — набор не из эмодзи", emoji, i+1)
		}
		ids[emoji] = id
	}
	return ids, nil
}
