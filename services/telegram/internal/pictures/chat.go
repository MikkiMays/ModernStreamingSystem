package pictures

// Фото беседы: кружок места в Mini App и карточки хаба («эмодзи темы поверх аватарки беседы», шаг 5).

import (
	"context"
	"strconv"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// chatInfo — из ответа `getChat` (ChatFullInfo) только фото (ChatPhoto): малый размер, 160×160 — кружок места и
// карточки хаба не больше 56 точек. Его file_id годится, пока фото не сменили; фото нет — поля нет.
type chatInfo struct {
	Photo *struct {
		SmallFileID string `json:"small_file_id"`
	} `json:"photo"`
}

// chatItem — предмет добычи фото беседы: беседа и отпечаток фото из учёта мест. Пауза после неудачи — у этого фото:
// новое фото беседы (другой отпечаток) добывается сразу.
func chatItem(chatID int64, stamp string) string {
	return store.MediaChat + ":" + strconv.FormatInt(chatID, 10) + ":" + stamp
}

// Chat — ключ действующей картинки беседы chat или пусто. Не ждёт Telegram никогда: его зовут учёт мест (событие
// беседы) и ответ Mini App. Ошибок не возвращает: картинка — украшение; сбой учёта — в журнал.
//
// Отпечаток фото — из учёта мест (chat.PhotoFileUniqueID: `new_chat_photo`, `getChat`). Пуст — фото сняли:
// действующая снимается (по своему ключу она ещё отдаётся store.MediaKeep), ответ пуст, Telegram не зовётся. Равен
// отпечатку действующей — её ключ. Иначе — ключ действующей (прежнее фото) или пусто сразу, а добыча нового — в фоне
// (fetchChat): со следующего спроса — новый ключ.
func (s *Service) Chat(ctx context.Context, chat store.Chat) string {
	ref := strconv.FormatInt(chat.ID, 10)
	marks, err := s.st.CurrentMedia(ctx, store.MediaChat, []string{ref})
	if err != nil {
		s.unanswered(ctx, store.MediaChat, err)
		return ""
	}
	mark := marks[ref]
	if chat.PhotoFileUniqueID == "" {
		if mark.Key != "" {
			if err := s.st.DropMedia(ctx, store.MediaChat, ref); err != nil {
				s.unanswered(ctx, store.MediaChat, err)
			}
		}
		return ""
	}
	if mark.Stamp == chat.PhotoFileUniqueID {
		return mark.Key
	}
	item := chatItem(chat.ID, chat.PhotoFileUniqueID)
	s.start(item, store.MediaChat, func(ctx context.Context) (string, error) {
		return s.fetchChat(ctx, chat.ID, chat.PhotoFileUniqueID, item)
	})
	return mark.Key
}

// fetchChat — добыча фото беседы chatID с отпечатком stamp: `getChat` — малый размер фото, его файл (`getFile` и
// скачивание) — только JPEG (фото беседы Telegram отдаёт в JPEG; прочее — не то, что ждали) — в учёт с отпечатком из
// учёта мест: по нему Chat видит, что фото то же. Telegram фото не показывает (сняли, а учёт мест не знает) —
// действующая снимается, и этот отпечаток не добывается chatFailPause: иначе каждый спрос звал бы getChat.
func (s *Service) fetchChat(ctx context.Context, chatID int64, stamp, item string) (string, error) {
	var info chatInfo
	if err := s.call(ctx, "getChat", map[string]int64{"chat_id": chatID}, &info); err != nil {
		return "", err
	}
	ref := strconv.FormatInt(chatID, 10)
	if info.Photo == nil {
		if err := s.st.DropMedia(ctx, store.MediaChat, ref); err != nil {
			return "", err
		}
		s.rest(item, chatFailPause)
		return "", nil
	}
	if info.Photo.SmallFileID == "" {
		return "", failure{"getChat", "фото без файла"}
	}
	data, err := s.file(ctx, info.Photo.SmallFileID, MaxPicture)
	if err != nil {
		return "", err
	}
	if contentType, _ := Sniff(data); contentType != "image/jpeg" {
		return "", failure{"file", "не JPEG"}
	}
	return s.st.PutMedia(ctx, store.Media{Kind: store.MediaChat, Ref: ref, Stamp: stamp, ContentType: "image/jpeg",
		Bytes: data})
}

// unanswered — учёт картинок не ответил спросу вида kind: в журнал, если спрос ещё ждёт ответа (иначе это уход
// спросившего, а не сбой).
func (s *Service) unanswered(ctx context.Context, kind string, err error) {
	if ctx.Err() == nil {
		s.log.Warn("картинка: учёт не ответил", "kind", kind, "error", err.Error())
	}
}
