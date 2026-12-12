package pictures

// Эмодзи темы форума: значок темы в Mini App и на карточках хаба поверх фото беседы (шаг 5).

import (
	"context"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// sticker — из ответа `getCustomEmojiStickers` (Sticker) то, что нужно картинке: сам файл, его постоянный номер, вид
// (анимированный `.tgs` и видео `.webm` — не картинки) и миниатюра (PhotoSize: WebP или JPEG; бывает не у всех).
type sticker struct {
	FileID       string     `json:"file_id"`
	FileUniqueID string     `json:"file_unique_id"`
	IsAnimated   bool       `json:"is_animated"`
	IsVideo      bool       `json:"is_video"`
	Thumbnail    *photoSize `json:"thumbnail"`
}

// emojiItem — предмет добычи эмодзи: его номер (custom_emoji_id).
func emojiItem(customEmojiID string) string { return store.MediaEmoji + ":" + customEmojiID }

// Emoji — ключ картинки эмодзи customEmojiID или пусто. Не ждёт Telegram никогда. Пустой номер (тема без своего
// эмодзи) — пусто. Картинка есть — её ключ: эмодзи с тем же номером не меняется, и она не обновляется никогда. Нет —
// пусто сразу, а добыча в фоне (fetchEmoji); одна на все темы с этим эмодзи.
func (s *Service) Emoji(ctx context.Context, customEmojiID string) string {
	if customEmojiID == "" {
		return ""
	}
	marks, err := s.st.CurrentMedia(ctx, store.MediaEmoji, []string{customEmojiID})
	if err != nil {
		s.unanswered(ctx, store.MediaEmoji, err)
		return ""
	}
	if key := marks[customEmojiID].Key; key != "" {
		return key
	}
	s.start(emojiItem(customEmojiID), store.MediaEmoji, func(ctx context.Context) (string, error) {
		return s.fetchEmoji(ctx, customEmojiID)
	})
	return ""
}

// fetchEmoji — добыча эмодзи customEmojiID: стикер (`getCustomEmojiStickers`, первый в ответе); файл — миниатюра у
// анимированного и видео (её нет — неудача: кружок темы с буквой), иначе сам стикер (статичный — WebP). Файл
// (`getFile` и скачивание) не больше emojiMax и только WebP, PNG или JPEG (`.tgs`, `.webm` и прочее — не картинка)
// ложится в учёт с отпечатком скачанного файла.
func (s *Service) fetchEmoji(ctx context.Context, customEmojiID string) (string, error) {
	var stickers []sticker
	err := s.call(ctx, "getCustomEmojiStickers", map[string][]string{"custom_emoji_ids": {customEmojiID}}, &stickers)
	if err != nil {
		return "", err
	}
	if len(stickers) == 0 {
		return "", failure{"getCustomEmojiStickers", "эмодзи не найден"}
	}
	first := stickers[0]
	fileID, stamp := first.FileID, first.FileUniqueID
	if first.IsAnimated || first.IsVideo {
		if first.Thumbnail == nil {
			return "", failure{"getCustomEmojiStickers", "анимированный без миниатюры"}
		}
		fileID, stamp = first.Thumbnail.FileID, first.Thumbnail.FileUniqueID
	}
	if fileID == "" || stamp == "" {
		return "", failure{"getCustomEmojiStickers", "стикер без файла"}
	}
	data, err := s.file(ctx, fileID, emojiMax)
	if err != nil {
		return "", err
	}
	contentType, ok := Sniff(data)
	if !ok {
		return "", failure{"file", "не картинка"}
	}
	return s.st.PutMedia(ctx, store.Media{Kind: store.MediaEmoji, Ref: customEmojiID, Stamp: stamp,
		ContentType: contentType, Bytes: data})
}
