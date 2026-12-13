package places

// Название встречи места (шаг 4а): встреча беседы называется как тема или беседа, где она живёт, и в Cord его не
// меняют — Telegram источник названия. Служба называет встречу ядру (Retitle) и пишет то же название в привязку:
// по нему дверь называет встречу, а Retitle сверяет строкой, пора ли переименовать.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

const (
	// titleMax — длина названия встречи у ядра (`TelegramController.RoomTitle`: @Size 80): знаки UTF-16, как меряет
	// String.length().
	titleMax = 80
	// fallbackTitle — название встречи, если ни имени темы, ни названия беседы нет (или они из одних невидимых знаков):
	// пустого названия ядро не примет.
	fallbackTitle = "Cord"
	// renameWait — срок переименования в ядре: ядро на этой же машине, а обработчик опроса (10 с) делит своё время
	// между встречами беседы и её дверью.
	renameWait = 3 * time.Second
)

// Title — название встречи места: имя темы topicName, иначе название беседы chatTitle, иначе «Cord». Чистка — как
// `Names.clean` ядра, без нормализации Юникода: управляющие знаки, мягкий перенос, невидимые и переворачивающие текст
// (U+200B–U+200F, U+202A–U+202E, U+2060–U+2069, U+FEFF) уходят, пробелы — по одному, края обрезаны; не длиннее 80
// знаков UTF-16 (Clip). Чистка ядра такое название не меняет, и пустым (TITLE_INVALID) оно у ядра не станет.
func Title(topicName, chatTitle string) string {
	for _, name := range []string{topicName, chatTitle} {
		if title := Clip(clean(name), titleMax); title != "" {
			return title
		}
	}
	return fallbackTitle
}

// clean — name без невидимых знаков (hidden), пробелы — по одному, без пробелов по краям. Порядок — как у ядра:
// сначала уходят невидимые (и с ними перевод строки и табуляция — управляющие), потом сжимаются пробелы.
func clean(name string) string {
	visible := strings.Map(func(r rune) rune {
		if hidden(r) {
			return -1
		}
		return r
	}, name)
	return strings.Join(strings.Fields(visible), " ")
}

// hidden — знак, который ядро убирает из имён (`Names.HIDDEN`), и управляющие знаки C1 сверх него: человеку в
// названии они не нужны ни в одном языке.
func hidden(r rune) bool {
	switch {
	case unicode.IsControl(r), r == '\u00ad', r == '\ufeff':
		return true
	case r >= '\u200b' && r <= '\u200f', r >= '\u202a' && r <= '\u202e', r >= '\u2060' && r <= '\u2069':
		return true
	}
	return false
}

// Clip — s не длиннее max знаков UTF-16 (так меряет ядро), обрезка по целым знакам Юникода и без пробела на конце.
func Clip(s string, max int) string {
	units := 0
	for i, r := range s {
		n := utf16.RuneLen(r)
		if n < 0 {
			n = 1
		}
		if units+n > max {
			return strings.TrimSpace(s[:i])
		}
		units += n
	}
	return s
}

// Rooms — встречи ядра (core.Client): переименование встречи места за беседой или темой и её флаги встречи беседы —
// «закрыта местом» и «закреплена» (шаг 4б, settle.go). Отказ «встречи нет» — core.ErrRoomGone.
type Rooms interface {
	Rename(ctx context.Context, roomID, title string) error
	Flags(ctx context.Context, roomID string, locked, pinned bool) error
}

// Rooms — переименовывать встречи мест и ставить их флаги в ядре через r (nil — не трогать ядро: Retitle, SettleFlags
// и SettleAll ничего не делают, отвязка правит только учёт и дверь). Зовётся до опроса и API: после него Service не
// меняется.
func (s *Service) Rooms(r Rooms) { s.rooms = r }

// Retitle приводит название встречи места placeID к беседе или теме (Title) и дверь — к привязке. Зовут его опрос
// (беседу или тему переименовали, учёт узнал имя темы) и API Mini App (открытие места, вход: переименование, пока ядро
// не отвечало, догоняет здесь).
//
// Под замком места (titling): место, беседа, тема и привязка перечитываются под ним, и два переименования разом не
// уходят в ядро оба — второе видит, что привязка уже названа. Привязки нет, место ушло, беседы нет в учёте или она не
// `active` — ничего: дверь ядра не проверяет, закрыта ли встреча местом, и звать её можно только для встречи
// действующей привязки. Название уже то — только дверь (Refresh). Иначе — ядро (не дольше renameWait), привязка
// (RetitleBinding: та же встреча) и дверь. Ядро не знает встречи (ErrRoomGone) — привязка снята (`room_gone`) и дверь
// снова без встречи. Прочий отказ ядра — ошибка, привязка и дверь прежние: название догонит следующее открытие Cord в
// месте.
//
// Привязку снимает и вход (ядро ответило «встречи нет»), но встречу, которой нет, ядро и не переименует. Отвязка живой
// встречи (Unbind, Unbound) идёт под этим же замком: прежнее название встрече возвращают после переименования, что
// прочло привязку до отвязки.
func (s *Service) Retitle(ctx context.Context, placeID string) error {
	if s.rooms == nil {
		return nil
	}
	unlock, err := s.titling.lock(ctx, placeID)
	if err != nil {
		return fmt.Errorf("название встречи: %w", err)
	}
	defer unlock()
	place, found, err := s.st.PlaceByID(ctx, placeID)
	if err != nil || !found || place.Gone {
		return wrapTitle(err)
	}
	chat, known, err := s.st.ChatByID(ctx, place.ChatID)
	if err != nil || !known || chat.Status != store.ChatActive {
		return wrapTitle(err)
	}
	var topic store.Topic
	if place.ThreadID != 0 {
		if topic, _, err = s.st.Topic(ctx, place.ChatID, place.ThreadID); err != nil {
			return wrapTitle(err)
		}
	}
	binding, bound, err := s.st.ActiveBinding(ctx, place.ID)
	if err != nil || !bound {
		return wrapTitle(err)
	}
	want := Title(topic.Name, chat.Title)
	if want == binding.Title {
		return s.Refresh(ctx, place.ID)
	}
	call, cancel := context.WithTimeout(ctx, renameWait)
	err = s.rooms.Rename(call, binding.RoomID, want)
	cancel()
	switch {
	case errors.Is(err, core.ErrRoomGone):
		s.log.Warn("встречи места в ядре нет: привязка снята", "chat_type", chat.Type, "code", store.RevokedRoomGone)
		if _, err := s.st.RevokeBinding(ctx, place.ID, binding.RoomID, store.RevokedRoomGone); err != nil {
			return wrapTitle(err)
		}
	case err != nil:
		return fmt.Errorf("название встречи: %w", err)
	default:
		if _, err := s.st.RetitleBinding(ctx, place.ID, binding.RoomID, want); err != nil {
			return wrapTitle(err)
		}
	}
	return s.Refresh(ctx, place.ID)
}

// wrapTitle — сбой учёта при переименовании (nil — nil).
func wrapTitle(err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("название встречи: %w", err)
}

// retitle — встречи беседы chat за Telegram после её события: название беседы разошлось с учтённым was — каждое
// живое место беседы с встречей (BoundPlaces: и темы, чьего имени учёт не знает, — их встреча названа беседой); иначе
// учёт узнал или сменил имя темы thread (0 — нет) — место этой темы, если оно есть. Ошибки всех мест — вместе:
// одно сорвавшееся переименование не держит остальные.
func (s *Service) retitle(ctx context.Context, chat store.Chat, was string, thread int64) error {
	if s.rooms == nil {
		return nil
	}
	var ids []string
	switch {
	case chat.Title != was:
		bound, err := s.st.BoundPlaces(ctx, chat.ID)
		if err != nil {
			return wrapTitle(err)
		}
		for _, place := range bound {
			ids = append(ids, place.ID)
		}
	case thread != 0:
		place, found, err := s.st.PlaceOf(ctx, chat.ID, thread)
		if err != nil {
			return wrapTitle(err)
		}
		if found && !place.Gone && place.Meeting != "" {
			ids = append(ids, place.ID)
		}
	}
	var errs []error
	for _, id := range ids {
		errs = append(errs, s.Retitle(ctx, id))
	}
	return errors.Join(errs...)
}
