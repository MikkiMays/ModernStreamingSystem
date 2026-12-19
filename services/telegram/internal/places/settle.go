package places

// Флаги встречи беседы и отвязка (шаг 4б, задача 4). Встреча, привязанная к месту, в ядре «закрыта местом» (по коду и
// ссылке в неё не войти) и «закреплена» (уборка её не удаляет); снятая с места — снова обычная. Флаги решает учёт в миг
// запроса (SettleFlags: есть ли у встречи действующая привязка), а не тот, кто зовёт: привязка кодом, отвязка, сверка и
// выпуск встречи, что не получила места, зовут одно и то же под одним замком встречи (flagging, Ruling 32), и последний
// запрос к ядру всегда говорит то, что в учёте сейчас.
//
// Отвязка (Unbind, Unbound) — под замком места titling, тем же, что у Retitle (Ruling 11): переименование, прочитавшее
// привязку до отвязки, кончается раньше, чем встрече возвращают прежнее название, и отвязанная встреча не остаётся с
// названием беседы.
//
// Сверка (SettleAll) — при запуске службы и раз в час (Run): флаги ядра догоняют учёт после сбоя и перезапуска (Review
// Focus 2). Тем же проходом — уборка гостевых пропусков (passes.go).
//
// Порядок замков: creating (API, место) → titling (место) → flagging (встреча) → posting (место). Под flagging никто не
// берёт titling: SettleFlags не переименовывает.
//
// В журнал — только коды отказов ядра и причины снятия: ни номеров встреч, ни названий.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

const (
	// flagsWait — срок запроса флагов к ядру: ядро на этой же машине, а обработчик опроса (10 с) делит время между
	// флагами, прежним названием и дверью.
	flagsWait = 3 * time.Second
	// settleGap — пауза между запросами флагов в сверке: ядро ведёт встречи, сверка — не спешная.
	settleGap = 50 * time.Millisecond
	// unboundKeep — сверка снимает флаги встречам, отвязанным не раньше стольких назад: отвязка, что не дошла до ядра,
	// догоняется двое суток.
	unboundKeep = 48 * time.Hour
	// settleEvery — сверка и чистка учёта привязки идут раз во столько.
	settleEvery = time.Hour
	// settleRetry — повтор сверки, которую оборвало ядро (служба запустилась раньше него): с каждым обрывом подряд
	// вдвое, но не реже settleEvery.
	settleRetry = time.Minute
)

// ErrLedger — учёт не ответил, когда SettleFlags считал привязки встречи: флаги по учёту не поставлены, ядро не
// спрошено. Встрече, что заведомо без привязки (только что создана и места не получила), вызывающий говорит «нет»
// прямо ядру (Ruling 12).
var ErrLedger = errors.New("учёт привязок не ответил")

// SettleFlags ставит встрече roomID флаги встречи беседы по учёту: у неё есть действующая привязка — «закрыта местом»
// и «закреплена», нет — ни того, ни другого. Под замком встречи (flagging): счёт привязок и запрос к ядру идут по
// одному, и ядро получает то, что в учёте в миг запроса (не дольше flagsWait). bound — привязана ли встреча по учёту
// в этот миг (Ruling 12: отвязка по нему знает, что встречу тем временем привязали снова). Ядра нет (Rooms не задан) —
// ничего, false.
//
// Ядро не знает встречи — её привязка снята (`room_gone`), дверь места поправлена, ответ — false и core.ErrRoomGone
// (учёт не снял привязку — ошибка учёта, без ErrRoomGone). Прочий отказ ядра — ошибка с *core.Error без фразы ядра;
// ядро недоступно — ошибка без адреса запроса; учёт не ответил — ErrLedger, ядро не спрошено.
func (s *Service) SettleFlags(ctx context.Context, roomID string) (bound bool, err error) {
	if s.rooms == nil {
		return false, nil
	}
	unlock, err := s.flagging.lock(ctx, roomID)
	if err != nil {
		return false, fmt.Errorf("флаги встречи: %w", err)
	}
	defer unlock()
	binding, bound, err := s.st.RoomBinding(ctx, roomID)
	if err != nil {
		return false, fmt.Errorf("флаги встречи: %w: %w", ErrLedger, err)
	}
	call, cancel := context.WithTimeout(ctx, flagsWait)
	err = s.rooms.Flags(call, roomID, bound, bound)
	cancel()
	switch {
	case err == nil:
		return bound, nil
	case !errors.Is(err, core.ErrRoomGone):
		return bound, fmt.Errorf("флаги встречи: %w", err)
	case !bound:
		return false, core.ErrRoomGone
	}
	s.log.Warn("встречи места в ядре нет: привязка снята", "code", store.RevokedRoomGone)
	if _, _, err := s.st.Unbind(ctx, binding.PlaceID, roomID, store.RevokedRoomGone); err != nil {
		return true, fmt.Errorf("флаги встречи: встречи нет, а привязка не снята: %w", err)
	}
	// Гостевые пропуски снятой привязки гаснут и здесь: эта отвязка идёт мимо Unbound. Не вышло — их закончит уборка
	// (SweepPasses), а вход по пропуску снятой привязки не пускает и так.
	if err := s.st.EndBindingPasses(ctx, binding.ID, store.PassUnbound); err != nil {
		s.log.Warn("пропуски снятой привязки не закончены: их закончит уборка", "error", err.Error())
	}
	if err := s.Refresh(ctx, binding.PlaceID); err != nil {
		return false, fmt.Errorf("флаги встречи: встречи нет, а дверь не поправлена: %w", err)
	}
	return false, core.ErrRoomGone
}

// Unbind снимает действующую привязку места placeID к встрече roomID с причиной reason (store.Unbind: одна из
// store.Revoked*) и доводит отвязку (Unbound) — всё под одним замком места titling (Ruling 11). found false — снимать
// нечего (место привязано к другой встрече или ни к какой): повторная отвязка ничего не ломает; ошибка тогда — сбой
// учёта или срок замка. При found ошибка значит, что доводка не удалась (ядро недоступно — флаги догонит сверка), а
// привязка снята.
func (s *Service) Unbind(ctx context.Context, placeID, roomID, reason string) (store.Binding, bool, error) {
	unlock, err := s.titling.lock(ctx, placeID)
	if err != nil {
		return store.Binding{}, false, fmt.Errorf("отвязка: %w", err)
	}
	defer unlock()
	b, found, err := s.st.Unbind(ctx, placeID, roomID, reason)
	if err != nil || !found {
		return store.Binding{}, false, err
	}
	return b, true, s.unbound(ctx, b)
}

// Unbound доводит отвязку привязки b, которую учёт уже снял (бот ушёл из беседы, место ушло, ядро не знает встречи),
// — под замком места titling: флаги встречи по учёту (SettleFlags — у неё больше нет места, она снова обычная);
// встреча, привязанная кодом (PriorTitle не пуст), снова зовётся как до привязки (не дольше renameWait; отказ — только в
// журнал); дверь места — снова без встречи (Refresh). Ядро не знает встречи — ни флагов, ни названия, и это не ошибка.
// Ошибка — флаги не поставлены (их догонит сверка) или дверь не поправлена (сбой учёта).
//
// Гостевые пропуски привязки гаснут первым делом (store.EndBindingPasses, `unbound` — и забранные): по пропуску
// отвязанной встречи больше не войти. Гость, что сидит во встрече, досиживает (Р15: выводит его только отзыв). Сбой
// учёта здесь — в ошибке доводки; пропуска тогда закончит уборка (SweepPasses), а вход по ним не пускает и так.
//
// Ruling 12: прежнее название не возвращается, если встречу тем временем привязали снова (её называет новая привязка
// — Retitle) и если ядро недоступно или учёт не ответил (переименование не дойдёт, а привязана ли встреча снова,
// неизвестно). Отказ ядра по существу во флагах переименованию не помеха.
func (s *Service) Unbound(ctx context.Context, b store.Binding) error {
	unlock, err := s.titling.lock(ctx, b.PlaceID)
	if err != nil {
		return fmt.Errorf("отвязка: %w", err)
	}
	defer unlock()
	return s.unbound(ctx, b)
}

// unbound — Unbound под уже взятым замком места.
func (s *Service) unbound(ctx context.Context, b store.Binding) error {
	passes := s.st.EndBindingPasses(ctx, b.ID, store.PassUnbound)
	bound, flagged := s.SettleFlags(ctx, b.RoomID)
	switch {
	case errors.Is(flagged, core.ErrRoomGone):
		flagged = nil
	case bound:
		s.log.Info("отвязанную встречу привязали снова: прежнее название не возвращается")
	case flagged != nil && !refused(flagged):
		// Ядро недоступно или учёт не ответил: переименование ждать некогда, а флаги догонит сверка.
	case b.PriorTitle != "" && s.rooms != nil:
		call, cancel := context.WithTimeout(ctx, renameWait)
		err := s.rooms.Rename(call, b.RoomID, b.PriorTitle)
		cancel()
		if err != nil {
			s.log.Warn("встрече не вернули прежнее название", "code", coreFailure(err))
		}
	}
	return errors.Join(passes, flagged, s.Refresh(ctx, b.PlaceID))
}

// revokeGone снимает привязки ушедших мест беседы chatID одной командой (store.RevokeGoneBindings: бот ушёл —
// `bot_removed`, место ушло — `place_gone`) и доводит их (unboundAll). Ошибка учёта — привязки не сняты; ошибка доводки
// — сняты, а флаги догонит сверка.
func (s *Service) revokeGone(ctx context.Context, chatID int64) (revoked []store.Binding, err error) {
	revoked, err = s.st.RevokeGoneBindings(ctx, chatID)
	if err != nil {
		return nil, err
	}
	return revoked, s.unboundAll(ctx, revoked)
}

// unboundAll доводит снятые привязки по одной (Unbound). Отказ ядра по существу — в журнал, дальше; ядро недоступно
// (или учёт) — доводка обрывается на первой с ошибкой: остальным флаги снимет сверка (SettleAll), а прежнее название им
// не вернётся — Telegram событие не повторит, а ждать ядро обработчику опроса некогда.
func (s *Service) unboundAll(ctx context.Context, revoked []store.Binding) error {
	for _, b := range revoked {
		err := s.Unbound(ctx, b)
		if err == nil {
			continue
		}
		if !refused(err) {
			return err
		}
		s.log.Warn("отвязка: ядро отказало во флагах", "code", coreFailure(err))
	}
	return nil
}

// SettleAll сверяет флаги встреч беседы в ядре с учётом: каждой встрече с действующей привязкой и каждой, отвязанной
// за последние unboundKeep (RoomsUnboundSince), — SettleFlags, по одной, с паузой settleGap между запросами. Флаги
// решает учёт в миг запроса, а не снятые заранее списки: встреча, отвязанная и тут же привязанная снова, получит
// «привязана» (Ruling 32). Отказ ядра по существу об одной встрече — в журнал, дальше; встречи нет — привязка снята,
// дальше; ядро недоступно или учёт не ответил — проход обрывается с ошибкой, учёт не тронут (Review Focus 2).
//
// Первый проход процесса прежде снимает действующие привязки ушедших мест (sweepGone, Ruling 6), один раз: уход бота и
// выключение тем снимают их сами (Left, save), а при запуске догоняется то, что осталось с прежних шагов или от сбоя
// между отметкой и снятием. Ядра нет (Rooms не задан) — ничего.
func (s *Service) SettleAll(ctx context.Context) error {
	if s.rooms == nil {
		return nil
	}
	seen := map[string]bool{}
	if !s.swept.Load() {
		settled, err := s.sweepGone(ctx)
		if err != nil {
			return fmt.Errorf("сверка флагов оборвана: %w", err)
		}
		s.swept.Store(true)
		for _, room := range settled {
			seen[room] = true
		}
	}
	bound, err := s.st.ActiveBindings(ctx)
	if err != nil {
		return fmt.Errorf("сверка флагов: %w", err)
	}
	unbound, err := s.st.RoomsUnboundSince(ctx, s.now().Add(-unboundKeep))
	if err != nil {
		return fmt.Errorf("сверка флагов: %w", err)
	}
	var rooms []string
	for _, b := range bound {
		rooms = append(rooms, b.RoomID)
	}
	rooms = append(rooms, unbound...)
	asked := false
	for _, room := range rooms {
		if seen[room] {
			continue
		}
		seen[room] = true
		if asked {
			if err := idle(ctx, settleGap); err != nil {
				return err
			}
		}
		asked = true
		switch _, err := s.SettleFlags(ctx, room); {
		case err == nil, errors.Is(err, core.ErrRoomGone):
		case refused(err):
			s.log.Warn("сверка флагов: ядро отказало", "code", coreFailure(err))
		default:
			return fmt.Errorf("сверка флагов оборвана: %w", err)
		}
	}
	return nil
}

// sweepGone снимает действующие привязки, чьё место ушло или чья беседа не `active` (revokeGone по их беседам), и
// возвращает встречи, флаги которых уже сверены доводкой. Ядро недоступно — ошибка: снятое снято, проход оборван.
func (s *Service) sweepGone(ctx context.Context) ([]string, error) {
	bound, err := s.st.ActiveBindings(ctx)
	if err != nil {
		return nil, err
	}
	var settled []string
	chats := map[int64]bool{}
	for _, b := range bound {
		place, found, err := s.st.PlaceByID(ctx, b.PlaceID)
		if err != nil {
			return settled, err
		}
		if !found || chats[place.ChatID] {
			continue
		}
		gone := place.Gone
		if !gone {
			chat, known, err := s.st.ChatByID(ctx, place.ChatID)
			if err != nil {
				return settled, err
			}
			gone = known && chat.Status != store.ChatActive
		}
		if !gone {
			continue
		}
		chats[place.ChatID] = true
		revoked, err := s.revokeGone(ctx, place.ChatID)
		for _, r := range revoked {
			settled = append(settled, r.RoomID)
		}
		if err != nil {
			return settled, err
		}
		s.log.Info("сверка: сняты привязки ушедших мест", "revoked", len(revoked))
	}
	return settled, nil
}

// Run сверяет флаги встреч (SettleAll), чистит учёт привязки (store.PruneBinding: коды и выборы беседы) и убирает
// гостевые пропуски (SweepPasses) — сразу и потом раз в settleEvery, пока ctx не отменён (Ruling 10). Проход, что
// оборвало ядро (служба запустилась раньше него), повторяется через settleRetry, с каждым обрывом подряд — вдвое, но не
// реже settleEvery. В журнал — обрыв и сбой чистки, без номеров.
func (s *Service) Run(ctx context.Context) {
	retry := settleRetry
	for {
		wait := settleEvery
		if err := s.SettleAll(ctx); err != nil {
			if ctx.Err() != nil {
				return
			}
			s.log.Warn("сверка флагов встреч оборвана, повтор", "after", retry.String(), "error", err.Error())
			wait, retry = retry, min(2*retry, settleEvery)
		} else {
			retry = settleRetry
		}
		if err := s.st.PruneBinding(ctx, s.now()); err != nil && ctx.Err() == nil {
			s.log.Warn("чистка кодов привязки не удалась", "error", err.Error())
		}
		if err := s.SweepPasses(ctx); err != nil && ctx.Err() == nil {
			s.log.Warn("уборка гостевых пропусков не доведена, повтор в следующий проход", "error", err.Error())
		}
		if idle(ctx, wait) != nil {
			return
		}
	}
}

// idle — ожидание d, не дольше ctx (ошибка — ctx.Err()).
func idle(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// refused — ошибка — отказ ядра по существу (4xx с кодом ядра): о другой встрече ядро ответит по-своему. Прочее — ядро
// недоступно (обрыв, срок, 5xx, ответ не ядра — 404 без кода у образа без двери) или учёт не ответил.
func refused(err error) bool {
	var refusal *core.Error
	return errors.As(err, &refusal) && refusal.Code != "" && refusal.Status < http.StatusInternalServerError
}

// coreFailure — ошибка ядра для журнала: статус и код отказа, `404 ROOM_NOT_FOUND` у встречи, которой нет, иначе
// `unavailable` (обрыв, срок или учёт). Без фразы ядра и без адреса запроса: в них бывают название и номер встречи.
func coreFailure(err error) string {
	var refusal *core.Error
	switch {
	case errors.Is(err, core.ErrRoomGone):
		return "404 ROOM_NOT_FOUND"
	case errors.As(err, &refusal):
		return strconv.Itoa(refusal.Status) + " " + refusal.Code
	}
	return "unavailable"
}
