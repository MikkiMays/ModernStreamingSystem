package pictures

// Фото человека: аватарка участника из Telegram во встрече беседы и в ответе сессии Mini App.

import (
	"context"
	"errors"
	"strconv"
	"strings"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// personSide — какой размер фото человека брать: плитка участника — до 160 точек, у экрана с плотностью 2 — 320.
const personSide = 320

// userPhotos — ответ `getUserProfilePhotos` (UserProfilePhotos): сколько фото у человека и запрошенные — каждое в
// нескольких размерах.
type userPhotos struct {
	TotalCount int           `json:"total_count"`
	Photos     [][]photoSize `json:"photos"`
}

// photoSize — один размер фото (PhotoSize): file_id — по нему `getFile`, file_unique_id — постоянный номер файла
// (отпечаток в учёте), стороны в точках.
type photoSize struct {
	FileID       string `json:"file_id"`
	FileUniqueID string `json:"file_unique_id"`
	Width        int    `json:"width"`
	Height       int    `json:"height"`
}

// personItem — предмет добычи фото человека: под ним идёт его добыча и стоит его пауза.
func personItem(userID int64) string { return store.MediaPerson + ":" + strconv.FormatInt(userID, 10) }

// Person — ключ действующей картинки человека userID или пусто (её нет или человека нет в учёте). Ошибок не
// возвращает: картинка — украшение, вход без неё не срывается; сбой — в журнал.
//
// Сверено с Telegram меньше PersonFresh назад — ключ из учёта, без Telegram; давно — ключ из учёта сразу, а добыча в
// фоне (новое фото — со следующего входа). Не сверялось никогда — Person ждёт добычу не дольше FirstWait и не
// дольше ctx, а не дождался — пусто, добыча доводится в фоне. Одновременные спросы одного человека ждут одну добычу.
// Своя картинка человека (отпечаток с началом store.MediaOwn) — Telegram не спрашивается вовсе; человека нет в учёте
// — тоже.
func (s *Service) Person(ctx context.Context, userID int64) string {
	mark, checked, known, err := s.st.PersonPicture(ctx, userID)
	if err != nil {
		s.unanswered(ctx, store.MediaPerson, err)
		return ""
	}
	if !known || strings.HasPrefix(mark.Stamp, store.MediaOwn) {
		return mark.Key
	}
	if !checked.IsZero() && s.now().Sub(checked) < PersonFresh {
		return mark.Key
	}
	f := s.start(personItem(userID), store.MediaPerson, func(ctx context.Context) (string, error) {
		return s.fetchPerson(ctx, userID, mark)
	})
	if f == nil || !checked.IsZero() {
		return mark.Key
	}
	if key, ok := s.wait(ctx, f); ok {
		return key
	}
	return mark.Key
}

// fetchPerson — добыча фото человека: последнее фото профиля (`getUserProfilePhotos`, одно). Фото нет (или Telegram
// его боту не показывает) — действующая снимается. Размер — pickSize с personSide; его отпечаток равен действующему
// (mark) — фото то же, только отметка сверки. Иначе файл размера (`getFile` и скачивание) — только JPEG (фото
// профиля Telegram отдаёт в JPEG; прочее — не то, что ждали) — ложится в учёт новой действующей картинкой.
//
// Пока добыча шла, человек мог поставить свою картинку или удалить данные (шаг 5) — mark к её концу устарел. Учёт
// держит это сам: снимается только картинка с отпечатком mark (DropMediaIf), фото Telegram поверх своей не ложится, а
// человеку, которого больше нет, не кладётся вовсе (PutMedia) — и это не неудача добычи. Добыча без записи (фото нет
// или то же) отвечает ключом картинки, действующей к её концу, а не ключом из mark.
func (s *Service) fetchPerson(ctx context.Context, userID int64, mark store.MediaMark) (string, error) {
	var photos userPhotos
	err := s.call(ctx, "getUserProfilePhotos", map[string]int64{"user_id": userID, "limit": 1}, &photos)
	if err != nil {
		return "", err
	}
	ref := strconv.FormatInt(userID, 10)
	if len(photos.Photos) == 0 || len(photos.Photos[0]) == 0 {
		if mark.Stamp != "" {
			if _, err := s.st.DropMediaIf(ctx, store.MediaPerson, ref, mark.Stamp); err != nil {
				return "", err
			}
		}
		s.checkedPerson(ctx, userID)
		// Обычно действующей теперь нет, но своя, поставленная тем временем, осталась.
		return s.currentPerson(ctx, userID)
	}
	size, _ := pickSize(photos.Photos[0], personSide)
	if size.FileID == "" || size.FileUniqueID == "" {
		return "", failure{"getUserProfilePhotos", "размер фото без файла"}
	}
	if size.FileUniqueID == mark.Stamp {
		s.checkedPerson(ctx, userID)
		// Фото то же, но mark мог устареть, пока добыча стояла у Telegram: своя, поставленная тем временем, его
		// заменила, и ждущий добычу должен получить её ключ, а не заменённый.
		return s.currentPerson(ctx, userID)
	}
	data, err := s.file(ctx, size.FileID, MaxPicture)
	if err != nil {
		return "", err
	}
	if contentType, _ := Sniff(data); contentType != "image/jpeg" {
		return "", failure{"file", "не JPEG"}
	}
	key, err := s.st.PutMedia(ctx, store.Media{Kind: store.MediaPerson, Ref: ref, Stamp: size.FileUniqueID,
		ContentType: "image/jpeg", Bytes: data})
	if errors.Is(err, store.ErrNoPerson) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	s.checkedPerson(ctx, userID)
	return key, nil
}

// currentPerson — ключ картинки человека, действующей сейчас (пусто — её нет или человека нет в учёте): итог добычи,
// которая в учёт ничего не положила, — mark к её концу мог устареть.
func (s *Service) currentPerson(ctx context.Context, userID int64) (string, error) {
	now, _, _, err := s.st.PersonPicture(ctx, userID)
	if err != nil {
		return "", err
	}
	return now.Key, nil
}

// checkedPerson отмечает фото человека сверенным сейчас. Не отметилось — в журнал: картинка уже в учёте, а следующий
// вход сверит фото снова.
func (s *Service) checkedPerson(ctx context.Context, userID int64) {
	if err := s.st.PhotoChecked(ctx, userID, s.now()); err != nil && ctx.Err() == nil {
		s.log.Warn("картинка: сверка не отмечена", "kind", store.MediaPerson, "error", err.Error())
	}
}

// pickSize — какой размер фото брать для стороны side: наименьший, у которого короткая сторона не меньше side
// (больше — лишние байты), а таких нет — самый большой. false — размеров нет.
func pickSize(sizes []photoSize, side int) (photoSize, bool) {
	if len(sizes) == 0 {
		return photoSize{}, false
	}
	short := func(p photoSize) int { return min(p.Width, p.Height) }
	var fit, biggest photoSize
	fits := false
	for i, size := range sizes {
		if i == 0 || short(size) > short(biggest) {
			biggest = size
		}
		if short(size) >= side && (!fits || short(size) < short(fit)) {
			fit, fits = size, true
		}
	}
	if fits {
		return fit, true
	}
	return biggest, true
}
