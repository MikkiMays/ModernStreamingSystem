package pictures

// Фото беседы: кружок места в Mini App и карточки хаба («эмодзи темы поверх аватарки беседы», шаг 5).

import (
	"context"
	"strconv"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// chatInfo — из ответа `getChat` (ChatFullInfo) только фото (ChatPhoto): малый размер, 160×160 — кружок места и
// карточки хаба не больше 56 точек (его file_id годится, пока фото не сменили), и постоянный номер большого — тот
// отпечаток, что учёт мест берёт из getChat. Фото нет — поля нет.
type chatInfo struct {
	Photo *struct {
		SmallFileID     string `json:"small_file_id"`
		BigFileUniqueID string `json:"big_file_unique_id"`
	} `json:"photo"`
}

// chatItem — предмет добычи фото беседы: беседа и отпечаток фото из учёта мест. Пауза после неудачи — у этого фото:
// новое фото беседы (другой отпечаток) добывается сразу. С пустым отпечатком — сверка беседы (ChatOpened).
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

// ChatOpened — картинка беседы chat при открытии места в Mini App (ответ сессии, вход): то же, что Chat, а беседу без
// отпечатка фото ещё и сверяет с Telegram в фоне (checkChat) — один раз за жизнь процесса. Такую беседу учёл
// my_chat_member до шага 4а (фото он не несёт), а пустой отпечаток Chat читает как «фото сняли» и Telegram не зовёт.
// Не ждёт никогда: сверка — добыча, как прочие (не больше fetchesAtOnce разом, пауза chatFailPause после неудачи), и
// найденное фото отдаётся со следующего открытия.
func (s *Service) ChatOpened(ctx context.Context, chat store.Chat) string {
	key := s.Chat(ctx, chat)
	if chat.PhotoFileUniqueID == "" && !s.isChecked(chat.ID) {
		s.start(chatItem(chat.ID, ""), store.MediaChat, func(ctx context.Context) (string, error) {
			return s.checkChat(ctx, chat.ID)
		})
	}
	return key
}

// checkChat — сверка фото беседы chatID без отпечатка: `getChat`. Фото нет — беседа сверена, больше её не спрашивают
// до перезапуска. Есть — его отпечаток (big_file_unique_id, как у учёта мест) ложится в учёт мест, если там его всё
// ещё нет (store.LearnChatPhoto: отпечаток события тем временем свежее, и тогда картинку добудет спрос с ним), и сразу
// — картинка малого размера с этим отпечатком (keepChat).
func (s *Service) checkChat(ctx context.Context, chatID int64) (string, error) {
	var info chatInfo
	if err := s.call(ctx, "getChat", map[string]int64{"chat_id": chatID}, &info); err != nil {
		return "", err
	}
	if info.Photo == nil {
		s.checked(chatID)
		return "", nil
	}
	stamp := info.Photo.BigFileUniqueID
	if stamp == "" {
		return "", failure{"getChat", "фото без отпечатка"}
	}
	learned, err := s.st.LearnChatPhoto(ctx, chatID, stamp)
	if err != nil {
		return "", err
	}
	s.checked(chatID)
	if !learned {
		return "", nil
	}
	return s.keepChat(ctx, chatID, stamp, info.Photo.SmallFileID)
}

// isChecked — беседа chatID без отпечатка уже сверена в этой жизни процесса.
func (s *Service) isChecked(chatID int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.checkedChats.active(chatItem(chatID, ""), s.now())
}

// checked — беседа chatID сверена: до перезапуска её не сверяют. Память — как у пауз (pausesMax): полная — уходит
// сверенная раньше всех, и её сверят ещё раз.
func (s *Service) checked(chatID int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.checkedChats.set(chatItem(chatID, ""), now.Add(checkedFor), now)
}

// fetchChat — добыча фото беседы chatID с отпечатком stamp: `getChat` — малый размер фото — keepChat. Telegram фото
// не показывает (сняли, а учёт мест не знает) — действующая снимается, и этот отпечаток не добывается chatFailPause:
// иначе каждый спрос звал бы getChat.
func (s *Service) fetchChat(ctx context.Context, chatID int64, stamp, item string) (string, error) {
	var info chatInfo
	if err := s.call(ctx, "getChat", map[string]int64{"chat_id": chatID}, &info); err != nil {
		return "", err
	}
	if info.Photo == nil {
		if err := s.st.DropMedia(ctx, store.MediaChat, strconv.FormatInt(chatID, 10)); err != nil {
			return "", err
		}
		s.rest(item, chatFailPause)
		return "", nil
	}
	return s.keepChat(ctx, chatID, stamp, info.Photo.SmallFileID)
}

// keepChat — файл фото беседы smallFileID (`getFile` и скачивание) — только JPEG (фото беседы Telegram отдаёт в JPEG;
// прочее — не то, что ждали) — в учёт с отпечатком stamp из учёта мест: по нему Chat видит, что фото то же.
func (s *Service) keepChat(ctx context.Context, chatID int64, stamp, smallFileID string) (string, error) {
	if smallFileID == "" {
		return "", failure{"getChat", "фото без файла"}
	}
	data, err := s.file(ctx, smallFileID, MaxPicture)
	if err != nil {
		return "", err
	}
	if contentType, _ := Sniff(data); contentType != "image/jpeg" {
		return "", failure{"file", "не JPEG"}
	}
	return s.st.PutMedia(ctx, store.Media{Kind: store.MediaChat, Ref: strconv.FormatInt(chatID, 10), Stamp: stamp,
		ContentType: "image/jpeg", Bytes: data})
}

// unanswered — учёт картинок не ответил спросу вида kind: в журнал, если спрос ещё ждёт ответа (иначе это уход
// спросившего, а не сбой).
func (s *Service) unanswered(ctx context.Context, kind string, err error) {
	if ctx.Err() == nil {
		s.log.Warn("картинка: учёт не ответил", "kind", kind, "error", err.Error())
	}
}
