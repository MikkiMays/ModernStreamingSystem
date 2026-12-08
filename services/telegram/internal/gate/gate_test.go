package gate

import (
	"testing"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
)

// Номера вымышленные: настоящие id проверяющих живут только в `.local/telegram-online.env`.
const (
	tester   int64 = 1001
	stranger int64 = 2002
)

func TestOnlyTestersBeforeLaunch(t *testing.T) {
	cfg := config.Config{Testers: map[int64]bool{tester: true}}
	if !Allowed(cfg, tester) {
		t.Fatal("проверяющий не допущен")
	}
	if Allowed(cfg, stranger) {
		t.Fatal("не проверяющий допущен до запуска")
	}
}

func TestNoTestersNobody(t *testing.T) {
	// TELEGRAM_TESTERS по умолчанию пуст: до запуска бот не остаётся ни у кого.
	for _, cfg := range []config.Config{{}, {Testers: map[int64]bool{}}} {
		if Allowed(cfg, stranger) {
			t.Fatalf("без проверяющих допущен %d (Testers = %v)", stranger, cfg.Testers)
		}
	}
}

func TestPublicAllowsEveryone(t *testing.T) {
	cfg := config.Config{Public: true, Testers: map[int64]bool{tester: true}}
	for _, id := range []int64{tester, stranger} {
		if !Allowed(cfg, id) {
			t.Fatalf("при TELEGRAM_PUBLIC не допущен %d", id)
		}
	}
	if !Allowed(config.Config{Public: true}, stranger) {
		t.Fatal("при TELEGRAM_PUBLIC и пустом списке проверяющих не допущен никто")
	}
}
