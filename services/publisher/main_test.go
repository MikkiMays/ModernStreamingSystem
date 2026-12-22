package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"
	"time"

	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/webrtc/v4"
)

// page собирает страницу Ogg из готовых пакетов — так же, как это делает ffmpeg. Если
// `unfinished`, последний пакет остаётся без завершающего сегмента: он продолжится на
// следующей странице. CRC разбор не проверяет, поэтому поле остаётся нулевым.
func page(sequence uint32, granule int64, flags byte, unfinished bool, packets [][]byte) []byte {
	var table, body []byte
	for i, packet := range packets {
		size := len(packet)
		for size >= 255 {
			table = append(table, 255)
			size -= 255
		}
		if !(unfinished && i == len(packets)-1) {
			table = append(table, byte(size))
		}
		body = append(body, packet...)
	}
	header := make([]byte, 27)
	copy(header, "OggS")
	header[5] = flags
	binary.LittleEndian.PutUint64(header[6:], uint64(granule))
	binary.LittleEndian.PutUint32(header[14:], 1)
	binary.LittleEndian.PutUint32(header[18:], sequence)
	header[26] = byte(len(table))
	return append(append(append([]byte{}, header...), table...), body...)
}

// ЗАЧЕМ. Страница Ogg — это не пакет: в ней может лежать несколько кадров, а один кадр может
// растянуться на две страницы. Пакетизатор RTP умеет только целые кадры, поэтому таблицу
// сегментов приходится читать. Ошибка здесь выглядит как «дорожка публикуется, а звука нет».
func TestOggStreamRebuildsWholePackets(t *testing.T) {
	long := bytes.Repeat([]byte{0xAA}, 300)  // 300 = 255 + 45, то есть два сегмента
	exact := bytes.Repeat([]byte{0xBB}, 255) // ровно сегмент: за ним обязан идти нулевой
	stream := newOggStream(bytes.NewReader(bytes.Join([][]byte{
		page(0, 0, 2, false, [][]byte{[]byte("OpusHead")}),
		page(1, 960, 0, false, [][]byte{long, exact}),
		// Кадр, разорванный между страницами: хвост приходит со взведённым флагом «продолжение».
		page(2, 1920, 0, true, [][]byte{bytes.Repeat([]byte{0xCC}, 255)}),
		page(3, 2880, 1, false, [][]byte{[]byte("хвост")}),
	}, nil)))

	var collected [][]byte
	for {
		packets, err := stream.next()
		if err != nil {
			break
		}
		collected = append(collected, packets...)
	}
	if len(collected) != 4 {
		t.Fatalf("ожидались четыре пакета, получено %d: %v", len(collected), collected)
	}
	if string(collected[0]) != "OpusHead" {
		t.Errorf("первым должен идти заголовок, а не %q", collected[0])
	}
	if len(collected[1]) != 300 || len(collected[2]) != 255 {
		t.Errorf("длины пакетов на одной странице разошлись: %d и %d", len(collected[1]), len(collected[2]))
	}
	if want := 255 + len("хвост"); len(collected[3]) != want {
		t.Errorf("разорванный кадр собран как %d байт, а не %d", len(collected[3]), want)
	}
}

// ЗАЧЕМ. Пауза, пустая очередь и промежуток между треками не должны быть дырой в потоке:
// для приёмника дыра неотличима от оборванной связи, и он полсекунды тянет и гасит последний
// кадр — это и слышно как «звук поломки». Здесь проверяется то самое обещание: кадр уходит
// всегда, а музыка начинается только после того, как набран запас.
func TestSilenceFillsEveryGap(t *testing.T) {
	if len(quiet) == 0 || quiet[0]>>3 != 31 || (quiet[0]>>2)&1 != 1 || quiet[0]&3 != 0 {
		t.Fatalf("кадр тишины должен быть одиночным стерео CELT fullband 20 мс, TOC %#x", quiet[0])
	}

	idle := &player{}
	if packet, announcement := idle.next(); !bytes.Equal(packet, quiet) || announcement != nil {
		t.Errorf("без трека в комнату должна идти тишина, а ушло %v", packet)
	}

	current := &source{frames: make(chan []byte, depth), ended: make(chan struct{}), epoch: 7}
	music := &player{current: current}
	current.frames <- []byte{1, 2, 3}
	if packet, _ := music.next(); !bytes.Equal(packet, quiet) {
		t.Errorf("пока запас не набран, играть рано: %v", packet)
	}
	for i := 0; i < lead; i++ {
		current.frames <- []byte{byte(i)}
	}
	if packet, _ := music.next(); !bytes.Equal(packet, []byte{1, 2, 3}) {
		t.Errorf("запас набран, а первым ушёл не первый кадр: %v", packet)
	}

	// Трек короче запаса всё равно должен зазвучать: ждать больше нечего.
	short := &source{frames: make(chan []byte, depth), ended: make(chan struct{})}
	brief := &player{current: short}
	short.frames <- []byte{9}
	close(short.ended)
	if packet, _ := brief.next(); !bytes.Equal(packet, []byte{9}) {
		t.Errorf("короткий трек не зазвучал: %v", packet)
	}
	close(short.frames)
	packet, announcement := brief.next()
	if !bytes.Equal(packet, quiet) || announcement == nil || announcement.Event != "finished" {
		t.Errorf("конец трека должен быть объявлен и заполнен тишиной: %v, %v", packet, announcement)
	}
	if brief.current != nil {
		t.Error("досказанный трек должен быть отпущен")
	}
}

// Декодер, который не поспевает, не должен рвать поток: его место занимает тишина, а счёт
// кадров продолжает идти — иначе позиция в треке начинает врать.
func TestSlowDecoderYieldsSilenceNotAHole(t *testing.T) {
	current := &source{frames: make(chan []byte, depth), ended: make(chan struct{}), ready: true}
	music := &player{current: current}
	if packet, _ := music.next(); !bytes.Equal(packet, quiet) {
		t.Errorf("при пустом запасе ожидалась тишина, а не %v", packet)
	}
	if current.sent != 0 {
		t.Errorf("тишина не считается кадром трека, а счётчик стал %d", current.sent)
	}
}

// ЗАЧЕМ. Замирание издателя от 0,2 до 5 с раньше оставляло слушателя в тишине: метки RTP
// отставали от стенных часов, и NetEq выбрасывал каждый следующий пакет как опоздавший.
// Срок кадра обязан прыгать вместе с часами — он и уходит меткой в `WriteSample`.
func TestScheduleFollowsWallClockAfterAStall(t *testing.T) {
	started := time.Unix(1000, 0)
	// Кадр №50 в срок: расписание не трогается.
	nowOnTime := started.Add(50 * frame)
	gotStarted, deadline := schedule(started, 50, nowOnTime)
	if !gotStarted.Equal(started) || !deadline.Equal(nowOnTime) {
		t.Fatalf("вовремя расписание не должно сдвигаться: %v %v", gotStarted, deadline)
	}
	// Небольшая неточность сна (меньше slack) тоже не сдвигает: кадр отдаётся сразу.
	_, deadline = schedule(started, 50, nowOnTime.Add(slack/2))
	if !deadline.Equal(nowOnTime) {
		t.Fatalf("неточность сна меньше slack не должна двигать срок: %v", deadline)
	}
	// Замирание на полторы секунды: срок следующего кадра — «сейчас», а не полторы секунды назад.
	stall := 1500 * time.Millisecond
	gotStarted, deadline = schedule(started, 50, nowOnTime.Add(stall))
	if !deadline.Equal(nowOnTime.Add(stall)) {
		t.Fatalf("после замирания срок должен прыгнуть к стенным часам: %v", deadline)
	}
	if !gotStarted.Equal(started.Add(stall)) {
		t.Fatalf("отсчёт должен сдвинуться на величину замирания: %v", gotStarted)
	}
	// И следующий кадр идёт ровно через 20 мс после прыжка, а не залпом.
	_, next := schedule(gotStarted, 51, deadline.Add(frame))
	if next.Sub(deadline) != frame {
		t.Fatalf("после прыжка кадры должны идти ровно: %v", next.Sub(deadline))
	}
}

// ЗАЧЕМ. Голодающий декодер звучит как пауза, а служба и плеер показывают «играет». Десять
// кадров тишины подряд при живом треке — событие `starved`, первый настоящий кадр после —
// `recovered`; обычная подача кадров событий не рождает.
func TestStarvedDecoderIsAnnouncedOnce(t *testing.T) {
	current := &source{frames: make(chan []byte, depth), ended: make(chan struct{}), ready: true, epoch: 3}
	music := &player{current: current}
	for i := 1; i < starvedAfter; i++ {
		if _, announcement := music.next(); announcement != nil {
			t.Fatalf("на кадре %d объявлять ещё рано: %v", i, announcement)
		}
	}
	_, announcement := music.next()
	if announcement == nil || announcement.Event != "starved" || announcement.Epoch != 3 {
		t.Fatalf("на десятом кадре тишины ожидалось starved: %v", announcement)
	}
	if _, again := music.next(); again != nil {
		t.Fatalf("второй раз о том же не объявляют: %v", again)
	}
	current.frames <- []byte{1}
	packet, recovered := music.next()
	if !bytes.Equal(packet, []byte{1}) || recovered == nil || recovered.Event != "recovered" {
		t.Fatalf("первый кадр после голодания должен уйти с recovered: %v %v", packet, recovered)
	}
	if music.starved != 0 {
		t.Fatalf("счётчик голодания должен сброситься: %d", music.starved)
	}
}

// ЗАЧЕМ. Декодер, который встал (ffmpeg завис на источнике, машина отдала файл с ошибкой), раньше
// оставлял трек «играть» тишиной до конца. Сторож издателя: пять секунд тишины подряд при живом
// треке — `restart` с текущей позицией, трижды подряд без единого кадра — `failed`, и служба берёт
// следующий трек. Первый кадр после перезапуска уходит с `recovered` и длительностью тишины.
func TestStarvedDecoderIsRestartedThenGivenUp(t *testing.T) {
	current := &source{frames: make(chan []byte, depth), ended: make(chan struct{}), ready: true, epoch: 5, path: "a.opus", origin: 10, sent: 50}
	music := &player{current: current}
	var announcements []event
	for i := 0; i < restartAfter; i++ {
		if _, announcement := music.next(); announcement != nil {
			announcements = append(announcements, *announcement)
		}
	}
	if len(announcements) != 2 || announcements[0].Event != "starved" || announcements[1].Event != "restart" {
		t.Fatalf("за пять секунд тишины ожидались starved и restart: %v", announcements)
	}
	restart := announcements[1]
	if restart.Epoch != 5 || restart.Value == nil || *restart.Value != 11 {
		t.Fatalf("перезапуск должен нести эпоху и позицию 10 + 50 × 0,02 = 11 с: %+v", restart)
	}
	// Второй и третий перезапуск — ещё по пять секунд тишины; третий сдаётся.
	current.restarts = 1
	for i := 0; i < restartAfter-1; i++ {
		music.next()
	}
	_, again := music.next()
	if again == nil || again.Event != "restart" {
		t.Fatalf("второй перезапуск: %v", again)
	}
	current.restarts = 2
	for i := 0; i < restartAfter-1; i++ {
		music.next()
	}
	_, failed := music.next()
	if failed == nil || failed.Event != "failed" || failed.Epoch != 5 {
		t.Fatalf("после трёх перезапусков трек признаётся сломанным: %v", failed)
	}
	if music.current != nil || music.starved != 0 {
		t.Fatal("сломанный трек отпущен, счёт голодания сброшен")
	}

	// Кадр после долгой тишины — `recovered` с её длительностью в секундах.
	fresh := &source{frames: make(chan []byte, depth), ended: make(chan struct{}), ready: true, epoch: 6, restarts: 1}
	music = &player{current: fresh, starved: 100}
	fresh.frames <- []byte{1}
	_, recovered := music.next()
	if recovered == nil || recovered.Event != "recovered" || recovered.Value == nil || *recovered.Value != 2 {
		t.Fatalf("recovered должен нести 100 × 0,02 = 2 с: %v", recovered)
	}
	if fresh.restarts != 0 {
		t.Fatal("настоящий кадр обнуляет счёт перезапусков")
	}
}

// ЗАЧЕМ. Стерео — причина, по которой издатель вообще существует, а объявляется оно в двух местах:
// `Stereo` при публикации и число каналов в кодеке дорожки. Второе живёт в типах SDK и pion
// (`LocalTrack`, `TrackLocalStaticRTP`), то есть меняется вместе с ними: при подъёме LiveKit Go SDK
// дорожка обязана остаться Opus 48 кГц на два канала, а RED — с тем же `111/111`, по которому SFU
// узнаёт в нём Opus. Ошибка здесь не падает — она звучит: музыка в комнате становится моно.
func TestOutboundTracksStayStereo(t *testing.T) {
	cases := []struct {
		copies int
		mime   string
		fmtp   string
	}{
		{copies: 0, mime: webrtc.MimeTypeOpus},
		{copies: 2, mime: "audio/red", fmtp: "111/111"},
	}
	for _, c := range cases {
		track, out, err := outbound(c.copies)
		if err != nil {
			t.Fatalf("повторов %d: дорожка не создана: %v", c.copies, err)
		}
		if out == nil {
			t.Fatalf("повторов %d: писать кадры некуда", c.copies)
		}
		described, ok := track.(interface {
			Codec() webrtc.RTPCodecCapability
		})
		if !ok {
			t.Fatalf("повторов %d: дорожка %T не говорит, каким кодеком идёт", c.copies, track)
		}
		codec := described.Codec()
		if codec.MimeType != c.mime || codec.ClockRate != 48000 || codec.Channels != 2 {
			t.Fatalf("повторов %d: ожидался %s 48000 Гц на 2 канала, получено %s %d Гц на %d",
				c.copies, c.mime, codec.MimeType, codec.ClockRate, codec.Channels)
		}
		if codec.SDPFmtpLine != c.fmtp {
			t.Fatalf("повторов %d: fmtp %q, ожидался %q", c.copies, codec.SDPFmtpLine, c.fmtp)
		}
		if track.Kind() != webrtc.RTPCodecTypeAudio {
			t.Fatalf("повторов %d: дорожка не звуковая: %v", c.copies, track.Kind())
		}
	}
}

// said перехватывает события издателя (`say`) на время теста и отдаёт их названия по порядку.
func said(t *testing.T) func() []string {
	t.Helper()
	var buffer bytes.Buffer
	output.Lock()
	previous := output.writer
	output.writer = bufio.NewWriter(&buffer)
	output.Unlock()
	t.Cleanup(func() {
		output.Lock()
		output.writer = previous
		output.Unlock()
	})
	return func() []string {
		output.Lock()
		defer output.Unlock()
		var names []string
		for _, line := range strings.Split(strings.TrimSpace(buffer.String()), "\n") {
			if line == "" {
				continue
			}
			var value event
			if err := json.Unmarshal([]byte(line), &value); err != nil {
				t.Fatalf("событие не разобрано: %q: %v", line, err)
			}
			names = append(names, value.Event)
		}
		return names
	}
}

// ЗАЧЕМ. Пока издатель чинит связь, служба раз в две секунды спрашивает у ядра свежий `media/token`
// (`music.py`, `follow`): встреча могла переехать на другой узел медиа, и музыка идёт за ней. Знак к
// этому — событие `reconnecting`, и прийти оно должно с первым же шагом починки, а первый шаг у SDK —
// resume. До LiveKit Go SDK 2.20 о начале resume и restart сообщал один `OnReconnecting`; с 2.20
// начало resume — отдельный `OnSignalReconnecting`. Если его не слушать, служба узнаёт о поломке
// только после неудачного resume, а после удачного получает `reconnected` без `reconnecting`:
// комната не видит «переподключаемся», и переезд музыки за встречей начинается позже.
//
// Тест зовёт не свои функции, а те методы комнаты, которыми движок SDK объявляет шаги починки
// (`engine.go`: `OnResuming`, `OnRestarting`), — он закрепляет поведение на стыке с SDK.
func TestRepairIsAnnouncedOnceFromItsFirstStep(t *testing.T) {
	events := said(t)
	told := callbacks()
	room := lksdk.NewRoom(told)
	room.OnResuming()
	if got := events(); len(got) != 1 || got[0] != "reconnecting" {
		t.Fatalf("начало resume: служба должна услышать reconnecting, услышала %v", got)
	}
	// Resume не удался, SDK перешёл к restart: это та же починка, второго события нет.
	room.OnRestarting()
	if got := events(); len(got) != 1 {
		t.Fatalf("restart после resume — та же починка, а служба услышала %v", got)
	}
	told.OnReconnected()
	// Следующая поломка — сразу restart (SFU попросил полного переподключения).
	room.OnRestarting()
	got := events()
	if len(got) != 3 || got[1] != "reconnected" || got[2] != "reconnecting" {
		t.Fatalf("после reconnected новая починка объявляется заново, услышано %v", got)
	}
}

// Сеть ffmpeg открыта только адресу службы на петле (`Music.source_of`); всё прочее читается с диска.
func TestOnlyTheLoopbackServiceIsReadOverTheNetwork(t *testing.T) {
	for path, want := range map[string]string{
		"/data/files/a.webm":                     "file,pipe",
		"http://127.0.0.1:18100/api/v1/x?grant=": "http,tcp",
		"http://127.0.0.1.evil.test/a":           "file,pipe",
		"https://rr1.googlevideo.com/a":          "file,pipe",
		"concat:/etc/passwd":                     "file,pipe",
	} {
		if got := protocols(path); got != want {
			t.Errorf("%s: %s, а нужно %s", path, got, want)
		}
	}
}

func TestDiscreetHidesTheGrant(t *testing.T) {
	var out strings.Builder
	line := "http://127.0.0.1:8090/audio?grant=123.SECRET: Server returned 404\n"
	if n, err := (discreet{&out}).Write([]byte(line)); n != len(line) || err != nil {
		t.Fatal(n, err)
	}
	if strings.Contains(out.String(), "SECRET") || !strings.Contains(out.String(), "404") {
		t.Fatal(out.String())
	}
}
