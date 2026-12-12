package pictures

// Вид картинки по её байтам. Отдаёт её домен Cord, поэтому тип в учёте — не со слов Telegram (getFile «может не
// сохранить тип», а путь файла — не обещание), а по подписи: только три растровых вида, без SVG — документа, что
// исполняет скрипты.

import (
	"bytes"
	"image"
	"image/jpeg"
	"image/png"
	"io"
)

var (
	jpegSignature = []byte{0xFF, 0xD8, 0xFF}
	pngSignature  = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}
)

// Sniff — вид картинки data: `image/jpeg` и `image/png` — по подписи и заголовку, который разбирает стандартная
// библиотека (стороны — от 1 до 2048); `image/webp` — по заголовку `RIFF….WEBP` (разбора WebP в стандартной
// библиотеке нет). Прочее (GIF, SVG, страница, мусор с чужой подписью) — false.
func Sniff(data []byte) (contentType string, ok bool) {
	switch {
	case bytes.HasPrefix(data, jpegSignature):
		return sized("image/jpeg", jpeg.DecodeConfig, data)
	case bytes.HasPrefix(data, pngSignature):
		return sized("image/png", png.DecodeConfig, data)
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return "image/webp", true
	}
	return "", false
}

// sized — contentType, если заголовок картинки разобран и обе стороны от 1 до sideMax.
func sized(contentType string, decode func(io.Reader) (image.Config, error), data []byte) (string, bool) {
	config, err := decode(bytes.NewReader(data))
	if err != nil || config.Width < 1 || config.Height < 1 || config.Width > sideMax || config.Height > sideMax {
		return "", false
	}
	return contentType, true
}
