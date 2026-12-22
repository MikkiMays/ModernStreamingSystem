package api

import (
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

// guestSeatPass — пропуск комнаты гостя беседы (вошёл по гостевому пропуску).
const guestSeatPass = "5b1d7c4e-0000-4000-8000-0000000000bb.guest-pass-do-not-log"

// friends — «Пригласить друзей» во встречу room пропуском credential.
func (w *world) friends(room, credential, body string) answer {
	w.t.Helper()
	return w.call(http.MethodPost, "rooms/"+room+"/invite", "Bearer "+credential, body)
}

func TestInviteFriends(t *testing.T) {
	// Участник зовёт в шахматы: карточка шахмат файлом, с именем, числом людей и кнопкой на место. Второе приглашение —
	// уже номером файла, а прошлое снято.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{})
	w.boundByCode(rooms, w.place.ID, otherRoom, "Моя встреча")

	if a := w.friends(otherRoom, roomPass, `{"kind":"chess"}`); a.status != http.StatusNoContent {
		t.Fatalf("приглашение: %d %s", a.status, a.raw)
	}
	calls := w.tg.take()
	if len(calls) != 1 || !strings.HasPrefix(calls[0], "sendPhoto ") {
		t.Fatalf("вызовы %.200q", calls)
	}
	for _, want := range []string{`filename="chess-ru.jpg"`, "Анна ищет соперника за доской\nВо встрече сейчас: 3",
		"Сыграть в шахматы", "startapp=" + w.place.ID, `"style":"success"`} {
		if !strings.Contains(calls[0], want) {
			t.Errorf("в отправке нет %q", want)
		}
	}

	if a := w.friends(otherRoom, roomPass, `{"kind":"chess"}`); a.status != http.StatusNoContent {
		t.Fatalf("второе приглашение: %d %s", a.status, a.raw)
	}
	calls = w.tg.take()
	if len(calls) != 2 || !strings.Contains(calls[0], `"photo":"card-file"`) || !strings.HasPrefix(calls[1],
		"deleteMessage ") || !strings.Contains(calls[1], `"message_id":`+strconv.FormatInt(topicDoorID, 10)) {
		t.Fatalf("второе приглашение — вызовы %.300q", calls)
	}
	if strings.Contains(w.log.String(), "do-not-log") || strings.Contains(w.log.String(), "Анна") {
		t.Fatal("в журнале пропуск или имя")
	}
}

func TestInviteRefusals(t *testing.T) {
	// Чужой пропуск и гость — FORBIDDEN, незнакомый вид — INVALID_REQUEST, встреча без беседы — TG_NO_MEETING: в беседу
	// не уходит ничего. Приглашений на место — 3 за 10 минут; отказ Telegram предел не тратит.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{})
	const loose = "7e1f0a52-0000-4000-8000-000000000077"
	rooms.set(loose, cordRoom{title: "Сама по себе"})
	w.boundByCode(rooms, w.place.ID, otherRoom, "Моя встреча")
	for _, c := range []struct {
		room, pass, body, code string
		status                 int
	}{
		{otherRoom, "чужой", `{"kind":"talk"}`, "FORBIDDEN", http.StatusForbidden},
		{otherRoom, guestSeatPass, `{"kind":"talk"}`, "FORBIDDEN", http.StatusForbidden},
		{otherRoom, roomPass, `{"kind":"casino"}`, "INVALID_REQUEST", http.StatusBadRequest},
		{otherRoom, roomPass, `{"kind":"welcome"}`, "INVALID_REQUEST", http.StatusBadRequest},
		{loose, roomPass, `{"kind":"talk"}`, "TG_NO_MEETING", http.StatusNotFound},
	} {
		if a := w.friends(c.room, c.pass, c.body); a.status != c.status || a.code() != c.code {
			t.Errorf("%s %s: %d %s, ждали %d %s", c.pass, c.body, a.status, a.raw, c.status, c.code)
		}
	}
	if calls := w.tg.take(); len(calls) != 0 {
		t.Fatalf("отказы звали Telegram: %.200q", calls)
	}

	w.tg.mu.Lock()
	w.tg.refuse["sendPhoto"] = `{"ok":false,"error_code":403,"description":"Forbidden"}`
	w.tg.mu.Unlock()
	if a := w.friends(otherRoom, roomPass, `{"kind":"talk"}`); a.status != http.StatusServiceUnavailable {
		t.Fatalf("Telegram отказал: %d %s", a.status, a.raw)
	}
	// Фото боту нельзя (400) — то же приглашение текстом.
	w.tg.mu.Lock()
	w.tg.refuse["sendPhoto"] = `{"ok":false,"error_code":400,"description":"Bad Request: not enough rights to send photos"}`
	w.tg.mu.Unlock()
	w.tg.take()
	if a := w.friends(otherRoom, roomPass, `{"kind":"talk"}`); a.status != http.StatusNoContent {
		t.Fatalf("без права на фото: %d %s", a.status, a.raw)
	}
	if got := methodsOf(w.tg.take()); strings.Join(got, " ") != "sendPhoto sendMessage" {
		t.Fatalf("без права на фото — вызовы %q", got)
	}
	w.tg.mu.Lock()
	delete(w.tg.refuse, "sendPhoto")
	w.tg.mu.Unlock()
	for range 2 {
		if a := w.friends(otherRoom, roomPass, `{"kind":"talk"}`); a.status != http.StatusNoContent {
			t.Fatalf("приглашение: %d %s", a.status, a.raw)
		}
	}
	if a := w.friends(otherRoom, roomPass, `{"kind":"talk"}`); a.code() != "TG_RATE_LIMIT" ||
		a.header.Get("Retry-After") == "" {
		t.Fatalf("четвёртое: %d %s", a.status, a.raw)
	}
	w.elapsed.Add(int64(4 * time.Minute))
	if a := w.friends(otherRoom, roomPass, `{"kind":"talk"}`); a.status != http.StatusNoContent {
		t.Fatalf("через 4 минуты: %d %s", a.status, a.raw)
	}
}
