// Cord's music publisher: one room, one stereo Opus track.
//
// ЗАЧЕМ ОТДЕЛЬНАЯ ПРОГРАММА. Музыку в комнату раньше отдавал Python-клиент LiveKit, и она
// приходила **в моно**: `TrackPublishOptions` этого SDK не умеет просить стерео, поэтому
// сервер договаривался об одном канале, а кодек сводил любую запись в моно. Поле `Stereo`
// есть только в Go-SDK — отсюда эта программа. Заодно кодирует ffmpeg, а не libwebrtc:
// Opus 152 кбит/с с профилем «audio» вместо голосового, с разбором soxr и дизерингом.
//
// Управление — построчный JSON на stdin, события — построчный JSON на stdout. Очередь,
// права, места в комнате и срок хранения остаются на стороне Python: здесь только звук.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/livekit/protocol/livekit"
	"github.com/livekit/protocol/logger"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const (
	frame = 20 * time.Millisecond
	// One RTP packet has to fit the path. Constrained VBR at 256 kbit/s gives about 640
	// bytes per frame, so this is a guard against a broken encode, not a normal case.
	maxPacket = 1200
	// Опус в пакете один и тот же, а вот тишина в комнате слышна сразу: отчёт о позиции
	// раз в полсекунды — достаточно редко для журнала и достаточно часто для полосы.
	report = 25
	// Насколько можно отстать от собственного расписания, прежде чем признать отставание
	// и перестать его догонять. Десять кадров — меньше, чем слышно как пауза, и заметно
	// больше, чем обычная неточность сна в загруженной системе.
	slack = 10 * frame
	// Сколько кадров декодера накопить, прежде чем трек станет слышен, и сколько держать
	// про запас дальше. Запас нужен не нам, а приёмнику: пока его нет, в комнату идёт
	// тишина, и к первой ноте буфер приёма уже полон — начало трека не догоняют рывком.
	lead  = 25
	depth = 250
	// Столько кадров тишины подряд при живом треке — декодер не успевает (машина замерла,
	// источник стоит): комната должна об этом знать, иначе «играет» и тишина неотличимы.
	starvedAfter = 10
	// Столько кадров тишины подряд (5 с) — декодер не просто отстал, а встал: ffmpeg
	// перезапускается с текущей позиции (сторож издателя, R04). Три перезапуска на один трек без
	// единого кадра между ними — трек признаётся сломанным (`failed`), и служба берёт следующий.
	restartAfter    = 250
	restartAttempts = 3
)

// Двадцать миллисекунд цифровой тишины, закодированные Opus.
//
// ЗАЧЕМ. Пауза раньше означала «перестать слать пакеты». Для приёмника это неотличимо от
// оборванной связи: NetEq включает заглушку — тянет последний кадр и гасит его линейно по
// децибелам примерно полсекунды. Измерено на этом сервере: после команды «пауза» звук ещё
// 80 мс идёт как был, потом ползёт вниз по 3,2 дБ за 20 мс до нуля. **Это и есть «звук
// поломки» при нажатии на паузу.** То же самое звучало между треками и в начале каждого:
// там тоже была дыра в потоке.
//
// Поэтому поток теперь не прерывается никогда: нет музыки — идёт тишина. Кадр взят у самого
// libopus (`ffmpeg -f lavfi -i anullsrc=r=48000:cl=stereo -c:a libopus -application audio
// -frame_duration 20`) и разобран из Ogg; повторять его можно сколько угодно.
//
// Байты не случайны: TOC `0xFC` — это конфигурация 31, то есть CELT, fullband, 20 мс, стерео,
// один кадр в пакете. Ровно тот же режим, в котором приходит музыка, поэтому переход
// «музыка → тишина» декодер проходит своим перекрытием MDCT, без щелчка: проверено —
// наибольший скачок между соседними отсчётами на стыке равен обычному шагу синуса.
var quiet = []byte{0xFC, 0xFF, 0xFE}

type command struct {
	Cmd      string  `json:"cmd"`
	URL      string  `json:"url"`
	Token    string  `json:"token"`
	Name     string  `json:"name"`
	Path     string  `json:"path"`
	Position float64 `json:"position"`
	Epoch    int64   `json:"epoch"`
}

type event struct {
	Event   string   `json:"event"`
	Epoch   int64    `json:"epoch,omitempty"`
	Value   *float64 `json:"value,omitempty"`
	Message string   `json:"message,omitempty"`
}

var output = struct {
	sync.Mutex
	writer *bufio.Writer
}{writer: bufio.NewWriter(os.Stdout)}

func say(value event) {
	output.Lock()
	defer output.Unlock()
	data, err := json.Marshal(value)
	if err != nil {
		return
	}
	_, _ = output.writer.Write(append(data, '\n'))
	_ = output.writer.Flush()
}

// Битрейт можно поменять, не пересобирая образ (`CORD_MUSIC_BITRATE`). По умолчанию 152 Кбит/с:
// дорожка идёт в RED (каждый пакет несёт два предыдущих кадра, `red.go`), и в `redBudget` должны
// поместиться три кадра и 9 байт заголовков: 1 + 3·F + 8 ≤ 1180, то есть кадр не длиннее 390 байт.
// Прежние 160 Кбит/с дают кадр ≈ 401 байт — замер (ffmpeg 4.4.2, те же флаги, 60 с шума и тона)
// показал две копии лишь в 0,1–0,3 % пакетов, в остальных вторую копию приходилось выбрасывать.
// На 152 Кбит/с кадр ≈ 381 байт (380 и TOC), пакет — 1152 байта, две копии в 99,6–100 % пакетов;
// не помещаются только первые кадры трека. На слух 152 от 160 (и от 256) на профиле `audio` не
// отличить.
const defaultBitrate = "152k"

// frameBytes — сколько байт занимает кадр 20 мс при битрейте в записи ffmpeg («152k», «152000»,
// «0.152M»), без TOC. Нераспознанная запись — ноль.
func frameBytes(bitrate string) int {
	scale := 1.0
	number := bitrate
	switch {
	case strings.HasSuffix(bitrate, "k"), strings.HasSuffix(bitrate, "K"):
		scale, number = 1e3, bitrate[:len(bitrate)-1]
	case strings.HasSuffix(bitrate, "M"):
		scale, number = 1e6, bitrate[:len(bitrate)-1]
	}
	value, err := strconv.ParseFloat(number, 64)
	if err != nil || value <= 0 || math.IsInf(value, 0) || math.IsNaN(value) {
		return 0
	}
	return int(math.Round(value * scale * 0.020 / 8))
}

func setting(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

// decode turns one track into the room's format: soxr to 48 kHz with dither, then Opus at a
// constrained `defaultBitrate` so every 20 ms frame and its two RED copies stay inside one
// packet. Seeking is asked for before the input, so ffmpeg jumps instead of decoding everything
// ahead of the mark.
//
// `-packet_loss` — это не запрос FEC, а указание кодеку, что кадр может не доехать: Opus в
// ответ меньше опирается на предыдущий кадр. По умолчанию — ноль, и вот почему.
//
// Раньше здесь стояло `5`, и платой считался «битрейт, которого с запасом». Померили на этом
// сервере (тон 1 кГц и 440 Гц по каналам, 256 кбит/с, всё остальное то же): с `-packet_loss 5`
// шум и искажения в расшифрованном сигнале **на 7–10 дБ громче**, чем без него, — −47,7 дБ
// против −57,6 дБ слева и −45,3 против −52,2 справа. Ровно столько же приходит и в комнату:
// запись с дорожки бота совпала с локальной расшифровкой до сотых долей децибела, то есть
// это цена кодирования, а не дороги. На хорошем канале она платится ни за что.
//
// Значение 1 libopus не отличает от нуля, так что настраивать имеет смысл от 2 и выше —
// и только там, где потери настоящие.
func decode(path string, position float64) *exec.Cmd {
	return exec.Command("ffmpeg",
		"-nostdin", "-v", "error", "-threads", "1",
		"-protocol_whitelist", protocols(path),
		"-ss", strconv.FormatFloat(position, 'f', 3, 64),
		"-i", path,
		"-vn", "-sn", "-dn", "-map", "0:a:0",
		"-af", "aresample=resampler=soxr:precision=28:dither_method=triangular_hp",
		"-ac", "2", "-ar", "48000",
		"-c:a", "libopus", "-b:a", setting("CORD_MUSIC_BITRATE", defaultBitrate), "-vbr", "constrained",
		"-packet_loss", setting("CORD_MUSIC_PACKET_LOSS", "0"),
		"-compression_level", "7", "-application", "audio", "-frame_duration", "20",
		"-f", "ogg", "-page_duration", "20000", "pipe:1",
	)
}

var grant = regexp.MustCompile(`grant=[^\s&"']+`)

// discreet — журнал ffmpeg без пропусков: недокачанный трек он открывает по адресу с `grant`, а в ошибке
// печатает адрес целиком.
type discreet struct{ out io.Writer }

func (d discreet) Write(line []byte) (int, error) {
	if _, err := d.out.Write(grant.ReplaceAll(line, []byte("grant=…"))); err != nil {
		return 0, err
	}
	return len(line), nil
}

// protocols — откуда ffmpeg вправе читать. Файл — только с диска. Трек, который ещё докачивается, служба
// отдаёт своим маршрутом звука на петле этой же машины (`Music.source_of`), и сеть открыта ровно ему:
// любой другой адрес остаётся без протокола и не откроется.
func protocols(path string) string {
	if strings.HasPrefix(path, "http://127.0.0.1:") {
		return "http,tcp"
	}
	return "file,pipe"
}

// source — один запущенный декодер: сам процесс и готовые кадры, которых ждёт расписание.
type source struct {
	process *exec.Cmd
	frames  chan []byte
	stop    chan struct{}
	ended   chan struct{}
	done    sync.WaitGroup
	epoch   int64
	path    string
	origin  float64
	sent    int
	ready   bool
	// Сколько раз декодер этого трека уже перезапускался подряд без единого кадра.
	restarts int
}

// player держит темп комнаты. Кадр уходит каждые двадцать миллисекунд всегда — музыка,
// если она есть, и тишина, если её нет. Дыр в потоке не бывает, поэтому приёмнику нечего
// прятать заглушкой, а счёт кадров и стенные часы не расходятся между треками.
//
// Запас декодера сбрасывается вместе с ним, поэтому пауза, перемотка и переключение
// слышны сразу и не спорят с тем, что успело накопиться.
type player struct {
	track sink
	// `mu` — состояние кадров (`next`), `control` — смена декодера: `play`, `restart`, `halt` идут
	// из двух горутин (команды службы и `pace`), и два `start` разом оставили бы один ffmpeg сиротой.
	mu      sync.Mutex
	control sync.Mutex
	current *source
	written int
	started time.Time
	// Сколько кадров подряд ушло тишиной вместо музыки, которая должна была играть.
	starved int
}

func (p *player) halt() {
	p.control.Lock()
	defer p.control.Unlock()
	p.haltLocked()
}

func (p *player) haltLocked() {
	p.mu.Lock()
	current := p.current
	p.current = nil
	p.mu.Unlock()
	if current == nil {
		return
	}
	close(current.stop)
	// Killing comes first: ffmpeg is usually blocked writing into a pipe nobody reads, and
	// a polite signal there is a wait with no end. Хоронит процесс тот же, кто его читал,
	// поэтому здесь достаточно дождаться его.
	_ = current.process.Process.Kill()
	current.done.Wait()
}

func (p *player) play(path string, position float64, epoch int64) {
	p.start(path, position, epoch, 0)
}

// restart — тот же трек с той позиции, где декодер замолчал (`restartAfter`). Счёт голодания не
// сбрасывается: первый настоящий кадр нового декодера уйдёт с `recovered`, как и после обычного
// отставания, — служба увидит одну паузу, а не две.
func (p *player) restart() {
	p.control.Lock()
	defer p.control.Unlock()
	p.mu.Lock()
	current := p.current
	var at float64
	var restarts int
	if current != nil {
		at = current.origin + float64(current.sent)*frame.Seconds()
		restarts = current.restarts + 1
	}
	p.mu.Unlock()
	if current == nil {
		return
	}
	p.startLocked(current.path, at, current.epoch, restarts)
}

func (p *player) start(path string, position float64, epoch int64, restarts int) {
	p.control.Lock()
	defer p.control.Unlock()
	p.startLocked(path, position, epoch, restarts)
}

func (p *player) startLocked(path string, position float64, epoch int64, restarts int) {
	p.haltLocked()
	process := decode(path, position)
	pipe, err := process.StdoutPipe()
	if err != nil {
		say(event{Event: "failed", Epoch: epoch, Message: err.Error()})
		return
	}
	process.Stderr = discreet{os.Stderr}
	if err := process.Start(); err != nil {
		say(event{Event: "failed", Epoch: epoch, Message: err.Error()})
		return
	}
	current := &source{
		process:  process,
		frames:   make(chan []byte, depth),
		stop:     make(chan struct{}),
		ended:    make(chan struct{}),
		epoch:    epoch,
		path:     path,
		origin:   position,
		restarts: restarts,
	}
	current.done.Add(1)
	go func() {
		// Трек кончается двумя способами: сам и по команде. Похоронить процесс нужно в обоих,
		// и делать это должен тот, кто его читал: `Wait` закрывает трубу, поэтому звать её
		// может только тот, кто дочитал. Иначе закончившийся своим ходом ffmpeg оставался
		// зомби — по одному на трек, пока издатель жив.
		defer func() {
			pipe.Close()
			_ = process.Wait()
			close(current.frames)
			current.done.Done()
		}()
		stream := newOggStream(pipe)
		for {
			packets, err := stream.next()
			if err != nil {
				close(current.ended)
				return
			}
			for _, packet := range packets {
				// The two header packets describe the stream; they are not sound.
				if len(packet) >= 8 {
					switch string(packet[:8]) {
					case "OpusHead", "OpusTags":
						continue
					}
				}
				// Кадр не влезает в пакет — значит, этих двадцати миллисекунд не будет.
				// Пропустить их нельзя: счёт кадров уедет, и дальше вся позиция врёт.
				// Тишина стоит того же места во времени, что и потерянный кадр.
				if len(packet) > maxPacket {
					packet = quiet
				}
				select {
				case current.frames <- packet:
				case <-current.stop:
					return
				}
			}
		}
	}()
	p.mu.Lock()
	p.current = current
	p.mu.Unlock()
}

// next — что уходит в комнату в ближайшие двадцать миллисекунд, и что об этом сказать.
func (p *player) next() ([]byte, *event) {
	p.mu.Lock()
	defer p.mu.Unlock()
	current := p.current
	if current == nil {
		return quiet, nil
	}
	if !current.ready {
		// Запас ещё набирается. Короткий трек может кончиться раньше, чем наберётся, —
		// тогда ждать больше нечего.
		select {
		case <-current.ended:
		default:
			if len(current.frames) < lead {
				return quiet, nil
			}
		}
		current.ready = true
	}
	select {
	case packet, ok := <-current.frames:
		if !ok {
			at := current.origin + float64(current.sent)*frame.Seconds()
			p.current = nil
			p.starved = 0
			return quiet, &event{Event: "finished", Epoch: current.epoch, Value: &at}
		}
		current.sent++
		current.restarts = 0
		recovered := p.starved >= starvedAfter
		if recovered {
			// Сколько длилась тишина — службе для метрики `cord_music_starved_seconds_total`.
			seconds := float64(p.starved) * frame.Seconds()
			p.starved = 0
			return packet, &event{Event: "recovered", Epoch: current.epoch, Value: &seconds}
		}
		p.starved = 0
		if current.sent%report == 0 {
			at := current.origin + float64(current.sent)*frame.Seconds()
			return packet, &event{Event: "position", Epoch: current.epoch, Value: &at}
		}
		return packet, nil
	default:
		// Декодер не успел: двадцать миллисекунд тишины дешевле, чем дыра в потоке. Но если
		// это длится, комната должна знать, что слышит не паузу, а голодающий источник.
		p.starved++
		if p.starved == starvedAfter {
			return quiet, &event{Event: "starved", Epoch: current.epoch}
		}
		if p.starved%restartAfter == 0 {
			// Пять секунд без кадра — декодер встал. `pace` перезапустит его с этого места; на
			// третий раз подряд сдаёмся: трек сломан, служба возьмёт следующий.
			at := current.origin + float64(current.sent)*frame.Seconds()
			if current.restarts >= restartAttempts-1 {
				p.current = nil
				p.starved = 0
				return quiet, &event{
					Event:   "failed",
					Epoch:   current.epoch,
					Value:   &at,
					Message: fmt.Sprintf("декодер молчит после %d перезапусков", current.restarts+1),
				}
			}
			return quiet, &event{
				Event:   "restart",
				Epoch:   current.epoch,
				Value:   &at,
				Message: fmt.Sprintf("декодер молчал %.0f с на позиции %.1f с — перезапуск", float64(restartAfter)*frame.Seconds(), at),
			}
		}
		return quiet, nil
	}
}

// schedule — срок очередного кадра. Отстали больше `slack` (машина замерла) — отсчёт
// сдвигается вперёд на величину отставания: накопленное не отдаётся залпом, а срок кадра
// прыгает вместе со стенными часами.
//
// ЗАЧЕМ СРОК ИДЁТ В МЕТКУ RTP. Раньше в `WriteSample` уходила только `Duration`, и SDK
// считал метку RTP накоплением длительностей: после сдвига расписания метки оставались
// «старыми» ровно на величину замирания. NetEq у слушателя за время дыры дорисовал
// заглушку и сдвинул конец буфера, а пакет с меткой старше конца буфера меньше чем на 5 с
// **выбрасывает** (`packetsDiscarded`) — то есть замирание издателя от 0,2 до 5 с оставляло
// слушателя в тишине до следующего большого скачка или переподписки. С `Timestamp` метка
// следует за стенными часами, и для NetEq замирание — обычная дыра: заглушка, потом merge.
func schedule(started time.Time, written int, now time.Time) (time.Time, time.Time) {
	deadline := started.Add(time.Duration(written) * frame)
	if behind := now.Sub(deadline); behind > slack {
		started = started.Add(behind)
		deadline = deadline.Add(behind)
	}
	return started, deadline
}

// pace — единственное место, которое пишет в дорожку, и единственные часы издателя.
//
// ЗАЧЕМ ОТСЧЁТ ОБЩИЙ, А НЕ ПОТРЕКОВЫЙ. Раньше расписание начиналось заново с первым кадром
// каждого трека, а между треками поток прерывался. Теперь номер кадра растёт всё время, пока
// издатель жив, поэтому метки RTP идут ровно за стенными часами: приёмнику не приходится
// разбираться, что означает пауза в тридцать секунд с непрерывной нумерацией.
func (p *player) pace(stop <-chan struct{}) {
	p.started = time.Now()
	for ; ; p.written++ {
		var deadline time.Time
		p.started, deadline = schedule(p.started, p.written, time.Now())
		if wait := time.Until(deadline); wait > 0 {
			select {
			case <-stop:
				return
			case <-time.After(wait):
			}
		}
		select {
		case <-stop:
			return
		default:
		}
		packet, announcement := p.next()
		if err := p.track.write(packet, deadline); err != nil {
			say(event{Event: "closed", Message: err.Error()})
			return
		}
		if announcement != nil {
			say(*announcement)
			if announcement.Event == "restart" {
				p.restart()
			}
		}
	}
}

// opusTrack — дорожка Opus через SDK: метка RTP — из `Timestamp` кадра (см. `schedule`).
type opusTrack struct{ *lksdk.LocalTrack }

func (t opusTrack) write(data []byte, at time.Time) error {
	return t.WriteSample(media.Sample{Data: data, Duration: frame, Timestamp: at}, nil)
}

// outbound — дорожка в комнату: RED со своими пакетами (по умолчанию) или чистый Opus
// (`CORD_MUSIC_RED=0`). И та и другая объявляются стерео без DTX — ради этого программа и есть.
func outbound(copies int) (webrtc.TrackLocal, sink, error) {
	if copies > 0 {
		track, err := newRedTrack(copies)
		if err != nil {
			return nil, nil, err
		}
		return track.track, track, nil
	}
	track, err := lksdk.NewLocalTrack(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2,
	})
	if err != nil {
		return nil, nil, err
	}
	return track, opusTrack{track}, nil
}

// callbacks — что издатель рассказывает службе о связи с комнатой.
//
// SDK сам чинит связь (resume, потом restart) и зовёт OnDisconnected, только когда сдался;
// промежуточные состояния уходят службе, чтобы комната видела «переподключаемся».
//
// ЗАЧЕМ ДВА ВЫЗОВА НА ОДНО СОБЫТИЕ. С LiveKit Go SDK 2.20 начало resume объявляется отдельным
// `OnSignalReconnecting`, а `OnReconnecting` остался только за restart (до 2.20 он звался в обоих
// случаях). Службе разница не нужна: по `reconnecting` она начинает спрашивать у ядра, не переехала
// ли встреча на другой узел медиа (`music.py`, `follow`), и узнать об этом должна с первого шага
// починки, а не после неудачного resume. `OnReconnected` приходит после обоих, как и раньше.
//
// Неудачный resume SDK 2.20 сразу продолжает restart'ом и объявляет его тоже, поэтому на одну
// починку приходило бы два `reconnecting`. Служба слышит одно — как до 2.20: каждое такое событие
// у неё — запись состояния комнаты.
func callbacks() *lksdk.RoomCallback {
	var repairing atomic.Bool
	reconnecting := func() {
		if repairing.CompareAndSwap(false, true) {
			say(event{Event: "reconnecting"})
		}
	}
	return &lksdk.RoomCallback{
		OnSignalReconnecting: reconnecting,
		OnReconnecting:       reconnecting,
		OnReconnected: func() {
			repairing.Store(false)
			say(event{Event: "reconnected"})
		},
		OnDisconnected: func() {
			say(event{Event: "closed", Message: "соединение с комнатой потеряно"})
			os.Exit(0)
		},
	}
}

func main() {
	// The SDK and pion log every ICE step at info level. Those lines end up in the service
	// journal, where they bury the ones that matter — and a container journal is a disk this
	// project has already filled once. Errors are kept; the play-by-play is not.
	logger.InitFromConfig(&logger.Config{Level: "error"}, "cord-publisher")
	lksdk.SetLogger(logger.GetLogger())
	// Куратор (`--probe`): та же программа, другой режим — см. probe.go.
	if len(os.Args) > 1 && os.Args[1] == "--probe" {
		os.Exit(runProbe(os.Args[2:]))
	}
	reader := bufio.NewReader(os.Stdin)
	line, err := reader.ReadBytes('\n')
	if err != nil {
		say(event{Event: "closed", Message: "нет команды подключения"})
		os.Exit(1)
	}
	var connect command
	if err := json.Unmarshal(line, &connect); err != nil || connect.Cmd != "connect" {
		say(event{Event: "closed", Message: "первой командой должна быть connect"})
		os.Exit(1)
	}
	copies := redCopies()
	options := []lksdk.ConnectOption{lksdk.WithAutoSubscribe(false)}
	if copies > 0 {
		// Движок pion по умолчанию RED не предлагает: без этого SFU не договорится о дорожке
		// `audio/red`, и публикация упадёт при привязке кодека.
		options = append(options, lksdk.WithCodecs([]livekit.Codec{{Mime: "audio/opus"}, {Mime: "audio/red"}}))
	}
	room, err := lksdk.ConnectToRoomWithToken(connect.URL, connect.Token, callbacks(), options...)
	if err != nil {
		say(event{Event: "closed", Message: err.Error()})
		os.Exit(1)
	}
	defer room.Disconnect()

	track, out, err := outbound(copies)
	if err != nil {
		say(event{Event: "closed", Message: err.Error()})
		os.Exit(1)
	}
	name := connect.Name
	if name == "" {
		name = "Музыка"
	}
	// Stereo is the whole reason this program exists: the server only tells subscribers to
	// decode two channels when the publisher says the track has them.
	if _, err := room.LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{
		Name:       name,
		Source:     livekit.TrackSource_MICROPHONE,
		DisableDTX: true,
		Stereo:     true,
	}); err != nil {
		say(event{Event: "closed", Message: err.Error()})
		os.Exit(1)
	}
	music := &player{track: out}
	defer music.halt()
	// Темп задаётся до первой команды: к моменту, когда зазвучит первый трек, буфер приёма
	// у всех уже полон тишиной, и начало не приходится догонять.
	paced := make(chan struct{})
	defer close(paced)
	go music.pace(paced)
	say(event{Event: "ready"})

	for {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			return // The service went away; so do we, and the room loses the bot.
		}
		var next command
		if err := json.Unmarshal(line, &next); err != nil {
			say(event{Event: "failed", Message: fmt.Sprintf("нераспознанная команда: %v", err)})
			continue
		}
		switch next.Cmd {
		case "play":
			music.play(next.Path, next.Position, next.Epoch)
		case "pause":
			music.halt()
		case "quit":
			return
		}
	}
}
