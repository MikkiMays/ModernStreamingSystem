package places

// Уборка гостевых пропусков (шаг 4б, волна 2; Ruling 26) — раз в час, тем же проходом, что сверка флагов встреч (Run).
// Сам вход по пропуску уборки не ждёт: просроченный, законченный и пропуск снятой привязки дверь гостя не пускает и без
// неё (api, passEnter). Уборка доводит учёт: у каждого пропуска рано или поздно есть конец, строка законченного
// стирается через 30 суток, а личность гостя ядро забывает — её строка не копится у закреплённой встречи беседы.
//
// В журнал — только счётчики и коды отказов ядра: ни номеров пропусков, ни личностей, ни встреч.

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

const (
	// passPage — столько пропусков уборка читает из учёта за раз.
	passPage = 200
	// pruneRounds — не больше стольких страниц давних пропусков стирает один проход: остальное — в следующий час.
	pruneRounds = 10
	// forgetWait — срок запроса «забыть личность» к ядру.
	forgetWait = 3 * time.Second
)

// Meetings — снимки встреч ядра (presence.Cache): уборка спрашивает, не закрылись ли встречи вошедших гостей, — одним
// пакетным спросом на страницу пропусков.
type Meetings interface {
	Rooms(ctx context.Context, ids []string) (map[string]presence.Room, error)
}

// Forgetter — «забыть личность» ядра (core.Client.Forget): гость выходит из встреч, и его строка у встречи стирается.
// Успех — и когда забывать нечего.
type Forgetter interface {
	Forget(ctx context.Context, identity string) error
}

// Guests — убирать гостевые пропуски со снимками встреч m и забыванием личностей f (nil — без ядра: уборка только
// доводит учёт и не стирает строки забранных пропусков — личность гостя сначала должно забыть ядро). Зовётся до
// опроса и API: после него Service не меняется.
func (s *Service) Guests(m Meetings, f Forgetter) { s.meetings, s.forgetter = m, f }

// SweepPasses — проход уборки гостевых пропусков, по порядку:
//
//   - пропуски снятых привязок, что остались без конца (отвязка не довела своё), — `unbound`;
//   - пропуски, по которым за 24 часа никто не вошёл, — `expired`; забранным ядро забывает личность гостя;
//   - пропуски вошедших гостей, чья встреча завершена или её больше нет (снимок ядра), — `closed`, и ядро забывает
//     личность гостя: во встречу, открытую заново, пропуск не ведёт, а о закрытии ядро службе само не говорит;
//   - строки пропусков, законченных больше store.PassKeep назад, стираются — забранных только после того, как ядро
//     забыло личность гостя (у `unbound` и `erased` гость мог досиживать, и раньше её не забывали).
//
// Забывание при конце — лучшим усилием (не вышло — забудет стирание через 30 суток). Сбой учёта или ядра в одном шаге
// другим не помеха: ошибки шагов — в ответе вместе, недоделанное доделает следующий проход.
func (s *Service) SweepPasses(ctx context.Context) error {
	var failures []error
	if ended, err := s.st.EndUnboundPasses(ctx); err != nil {
		failures = append(failures, err)
	} else if ended > 0 {
		s.log.Info("уборка пропусков: закончены пропуски снятых привязок", "passes", ended)
	}
	expired, err := s.st.ExpirePasses(ctx)
	if err != nil {
		failures = append(failures, err)
	}
	for _, p := range expired {
		s.forgetGuest(ctx, p.Identity)
	}
	if len(expired) > 0 {
		s.log.Info("уборка пропусков: истекли без входа", "passes", len(expired))
	}
	if err := s.closePasses(ctx); err != nil {
		failures = append(failures, err)
	}
	if err := s.prunePasses(ctx); err != nil {
		failures = append(failures, err)
	}
	return errors.Join(failures...)
}

// closePasses заканчивает (`closed`) пропуски вошедших гостей, чья встреча завершена или её нет, — страницами по номеру
// пропуска, по одному спросу снимков на страницу. Снимков нет (Guests не задан) — ничего; ядро не ответило — ошибка,
// остальное — в следующий проход.
func (s *Service) closePasses(ctx context.Context) error {
	if s.meetings == nil {
		return nil
	}
	closed, after := 0, ""
	for {
		page, err := s.st.EnteredPasses(ctx, after, passPage)
		if err != nil {
			return err
		}
		if len(page) == 0 {
			break
		}
		rooms := make([]string, 0, len(page))
		for _, p := range page {
			rooms = append(rooms, p.RoomID)
		}
		snapshot, err := s.meetings.Rooms(ctx, rooms)
		if err != nil {
			return fmt.Errorf("уборка пропусков: снимок встреч: %w", err)
		}
		for _, p := range page {
			room, asked := snapshot[p.RoomID]
			if !asked || (room.State != presence.StateClosed && room.State != presence.StateGone) {
				continue
			}
			_, ended, err := s.st.EndPass(ctx, p.ID, store.PassClosed)
			if err != nil {
				return err
			}
			if ended {
				closed++
				s.forgetGuest(ctx, p.Identity)
			}
		}
		if len(page) < passPage {
			break
		}
		after = page[len(page)-1].ID
	}
	if closed > 0 {
		s.log.Info("уборка пропусков: встречи вошедших гостей закрылись", "passes", closed)
	}
	return nil
}

// prunePasses стирает строки пропусков, законченных больше store.PassKeep назад (часы службы, как у прочих чисток), —
// не больше pruneRounds страниц за проход. Строка забранного пропуска стирается только после того, как ядро забыло
// личность гостя: ядро недоступно (или Guests не задан) — проход на этом кончается, и строка ждёт следующего; ядро
// отказало по существу — в журнал, строка стирается (повтор ответит тем же).
func (s *Service) prunePasses(ctx context.Context) error {
	before := s.now().Add(-store.PassKeep)
	for range pruneRounds {
		old, err := s.st.EndedPasses(ctx, before, passPage)
		if err != nil {
			return err
		}
		var stopped error
		ids := make([]string, 0, len(old))
		for _, p := range old {
			if p.Identity != nil {
				if err := s.forgetIdentity(ctx, p.Identity); err != nil && !refused(err) {
					stopped = fmt.Errorf("уборка пропусков: ядро не забыло личность гостя: %s", coreFailure(err))
					break
				} else if err != nil {
					s.log.Warn("уборка пропусков: ядро отказалось забыть личность гостя", "code", coreFailure(err))
				}
			}
			ids = append(ids, p.ID)
		}
		if err := s.st.PrunePasses(ctx, ids); err != nil {
			return err
		}
		if stopped != nil || len(old) < passPage {
			return stopped
		}
	}
	return nil
}

// errNoCore — уборке не дали ядра (Guests): личность гостя забыть некому.
var errNoCore = errors.New("ядро уборке не задано")

// forgetIdentity — ядро забывает личность гостя identity, не дольше forgetWait. Ошибки core.Forget — без личности,
// фразы ядра и адреса запроса.
func (s *Service) forgetIdentity(ctx context.Context, identity []byte) error {
	if s.forgetter == nil {
		return errNoCore
	}
	call, cancel := context.WithTimeout(ctx, forgetWait)
	defer cancel()
	return s.forgetter.Forget(call, base64.RawURLEncoding.EncodeToString(identity))
}

// forgetGuest — forgetIdentity лучшим усилием: у пропуска без личности (не забран) забывать нечего; не вышло — в
// журнал кодом, личность забудет стирание строки пропуска.
func (s *Service) forgetGuest(ctx context.Context, identity []byte) {
	if identity == nil || s.forgetter == nil {
		return
	}
	if err := s.forgetIdentity(ctx, identity); err != nil {
		s.log.Warn("уборка пропусков: ядро не забыло личность гостя", "code", coreFailure(err))
	}
}
