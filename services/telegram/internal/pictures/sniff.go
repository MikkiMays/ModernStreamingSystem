package pictures

// Вид картинки по её байтам. Отдаёт её домен Cord, поэтому тип в учёте — не со слов Telegram (getFile «может не
// сохранить тип», а путь файла — не обещание), а по подписи: только три растровых вида, без SVG — документа, что
// исполняет скрипты.

import (
	"bytes"
	"encoding/binary"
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
// библиотека; `image/webp` — по подписи `RIFF….WEBP` и заголовку картинки (webpSides: разбора WebP в стандартной
// библиотеке нет). У каждого вида стороны — от 1 до 2048. Прочее (GIF, SVG, страница, мусор с чужой подписью,
// анимированный WebP) — false.
func Sniff(data []byte) (contentType string, ok bool) {
	switch {
	case bytes.HasPrefix(data, jpegSignature):
		return sized("image/jpeg", jpeg.DecodeConfig, data)
	case bytes.HasPrefix(data, pngSignature):
		return sized("image/png", png.DecodeConfig, data)
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		if webpSides(data[12:]) {
			return "image/webp", true
		}
	}
	return "", false
}

// sized — contentType, если заголовок картинки разобран и обе стороны от 1 до sideMax.
func sized(contentType string, decode func(io.Reader) (image.Config, error), data []byte) (string, bool) {
	config, err := decode(bytes.NewReader(data))
	if err != nil || !fits(config.Width, config.Height) {
		return "", false
	}
	return contentType, true
}

// fits — обе стороны картинки от 1 до sideMax.
func fits(width, height int) bool {
	return width >= 1 && height >= 1 && width <= sideMax && height <= sideMax
}

// Флаг анимации в куске `VP8X` и длины заголовков, по которым видны стороны.
const (
	webpAnimated = 0x02
	vp8Header    = 10 // метка кадра (3), стартовый код (3), ширина и высота (2 + 2)
	vp8lHeader   = 5  // подпись (1), ширина, высота, альфа и версия (4)
	vp8xHeader   = 10 // флаги (1), запас (3), ширина и высота холста (3 + 3)
)

// webpSides — куски chunks файла WebP (всё после `RIFF….WEBP`) начинаются с неподвижной картинки, чьи стороны — от 1
// до sideMax. Видов три (спецификация контейнера WebP): простой с потерями — первым куском `VP8 `, простой без потерь
// — `VP8L`, расширенный — `VP8X` (холст и флаги), а сама картинка — тем же `VP8 ` или `VP8L` дальше, после
// необязательных кусков (`ICCP`, `ALPH`…). У расширенного меряются и холст, и картинка: разборщики расходятся в том,
// чему верить, а сторона в 16 тысяч точек — сотни мегабайт памяти у каждого, кто картинку увидит.
//
// Нет: заголовок обрезан, кусок длиннее файла, первый кусок — не из этих трёх, у расширенного нет картинки, картинка
// анимирована (флаг холста или кадры `ANMF`: аватар и значок темы неподвижны; Telegram анимирует эмодзи в `.tgs` и
// `.webm`, а не в WebP). Сжатые данные картинки не разбираются — как у JPEG и PNG, где читается только заголовок.
func webpSides(chunks []byte) bool {
	name, body, rest, ok := webpChunk(chunks)
	if !ok {
		return false
	}
	if name != "VP8X" {
		return webpImage(name, body)
	}
	if len(body) < vp8xHeader || body[0]&webpAnimated != 0 {
		return false
	}
	// Стороны холста — «сторона − 1» в 24 битах, младший байт первым.
	side := func(b []byte) int { return 1 + (int(b[0]) | int(b[1])<<8 | int(b[2])<<16) }
	if !fits(side(body[4:7]), side(body[7:10])) {
		return false
	}
	for len(rest) > 0 {
		if name, body, rest, ok = webpChunk(rest); !ok {
			return false
		}
		switch name {
		case "VP8 ", "VP8L":
			return webpImage(name, body)
		case "ANIM", "ANMF":
			return false
		}
	}
	return false
}

// webpChunk — первый кусок RIFF из data: имя (четыре знака), его данные и то, что за ним (данные нечётной длины
// дополнены байтом). Данные последнего куска могут быть обрезаны — тогда body короче названного, а rest пуст: стороны
// картинки видны по началу куска. false — нет и заголовка куска.
func webpChunk(data []byte) (name string, body, rest []byte, ok bool) {
	if len(data) < 8 {
		return "", nil, nil, false
	}
	size := uint64(binary.LittleEndian.Uint32(data[4:8]))
	name, data = string(data[:4]), data[8:]
	if size >= uint64(len(data)) {
		return name, data, nil, true
	}
	body, rest = data[:size], data[size:]
	if size%2 == 1 {
		rest = rest[1:]
	}
	return name, body, rest, true
}

// webpImage — кусок картинки name (`VP8 ` или `VP8L`) с данными body несёт заголовок со сторонами от 1 до sideMax.
//
// `VP8 ` (RFC 6386, §9.1): три байта метки кадра — младший бит первого 0 у ключевого кадра, а файл WebP — один
// ключевой кадр; стартовый код `9D 01 2A`; ширина и высота по 14 бит (старшие два бита — масштаб показа, не размер).
// `VP8L` (спецификация WebP Lossless): подпись `2F`, затем 14 бит «ширина − 1», 14 бит «высота − 1», бит альфы и три
// бита версии — только 0.
func webpImage(name string, body []byte) bool {
	switch name {
	case "VP8 ":
		if len(body) < vp8Header || body[0]&1 != 0 || body[3] != 0x9D || body[4] != 0x01 || body[5] != 0x2A {
			return false
		}
		return fits(int(binary.LittleEndian.Uint16(body[6:8])&0x3FFF), int(binary.LittleEndian.Uint16(body[8:10])&0x3FFF))
	case "VP8L":
		if len(body) < vp8lHeader || body[0] != 0x2F {
			return false
		}
		bits := binary.LittleEndian.Uint32(body[1:5])
		if bits>>29 != 0 {
			return false
		}
		return fits(1+int(bits&0x3FFF), 1+int(bits>>14&0x3FFF))
	}
	return false
}
