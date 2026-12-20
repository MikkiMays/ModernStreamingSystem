package store

// Учёт входа на сайте (шаг 6, spec §7.12): попытки входа через Telegram и сессии устройств. В базе нет ни `state`, ни
// якоря браузера, ни значения cookie сессии — только их SHA-256, и считает их вызывающий. Тексты ошибок — без хэшей,
// проверочной строки, одноразового слова и номеров людей: ошибки уходят в журнал.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// WebLoginTTL — столько живёт попытка входа: от «Войти через Telegram» до возврата от Telegram.
	WebLoginTTL = 10 * time.Minute
	// WebSessionIdle — столько сессия устройства живёт без захода.
	WebSessionIdle = 30 * 24 * time.Hour
	// WebSessionMax — столько сессия живёт всего, как бы часто ни заходили.
	WebSessionMax = 180 * 24 * time.Hour
	// WebSessionsPerPerson — столько устройств у человека: следующее вытесняет самое давнее.
	WebSessionsPerPerson = 10
)

// Куда вернуть человека после входа (web_logins.return_to): слово из списка, а не адрес — открытой переадресации нет.
const (
	// WebReturnHome — на главную.
	WebReturnHome = "home"
	// WebReturnSettings — в «Настройки → Аккаунты».
	WebReturnSettings = "settings"
	// WebReturnDevice — на страницу подтверждения входа приложения `/device` (шаг 6.1, device.go).
	WebReturnDevice = "device"
)

// webSeenEvery — заход в сессию записывается не чаще: запись на каждый запрос сайта базе не нужна.
const webSeenEvery = time.Hour

// webHashSize — длина хэша попытки, якоря и сессии в байтах (SHA-256; ограничения таблиц web_logins и web_sessions).
const webHashSize = 32

// WebLogin — попытка входа: хэш `state` (StateHash) и хэш якоря браузера из cookie попытки (BindingHash), проверочная
// строка PKCE, одноразовое слово для токена, куда вернуть после входа (WebReturnHome или WebReturnSettings) и срок
// (ExpiresAt — по часам службы, обычно через WebLoginTTL).
type WebLogin struct {
	StateHash, BindingHash    []byte
	Verifier, Nonce, ReturnTo string
	ExpiresAt                 time.Time
}

// String — попытка входа для журнала и ошибки: только куда вернуть и срок. Проверочной строки PKCE, одноразового слова
// и хэшей в выводе нет: с проверочной строкой и перехваченным кодом вход закончил бы чужой.
func (l WebLogin) String() string {
	return fmt.Sprintf("WebLogin(return=%s, expires=%s)", l.ReturnTo, l.ExpiresAt.UTC().Format(time.RFC3339))
}

// Format — для любого глагола fmt, а не только `%v` и `%s`: при `%d`, `%x`, `%#v` fmt метода String не зовёт и печатает
// поля отражением (так же устроен config.Secret).
func (l WebLogin) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, l.String()) }

// GoString — `%#v` у попытки внутри другой структуры.
func (l WebLogin) GoString() string { return l.String() }

// LogValue — slog видит попытку той же строкой.
func (l WebLogin) LogValue() slog.Value { return slog.StringValue(l.String()) }

// MarshalJSON — JSON-обработчик slog печатает структуру через encoding/json, мимо String и LogValue её полей. Попытку
// в JSON никто не пишет: учёт читает и пишет её столбцами.
func (l WebLogin) MarshalJSON() ([]byte, error) { return json.Marshal(l.String()) }

// WebSession — сессия устройства: чья, когда открыта (CreatedAt — по нему обёртка сверяет отзыв), когда кончится и
// дальше какого мига заходы её не продлят (Ceiling: вход + WebSessionMax или потолок одобрившей сессии — шаг 6.1).
// Renewed — этот заход записан и срок продлён: cookie пора поставить заново.
type WebSession struct {
	UserID                        int64
	CreatedAt, ExpiresAt, Ceiling time.Time
	Renewed                       bool
}

// ErrSessionCeiling — сессию не открыть: её потолок (потолок одобрившей сессии) уже наступил.
var ErrSessionCeiling = errors.New("сессия сайта: потолок срока уже наступил")

// checkWebHash — годится ли хэш базе: то же держит CHECK таблицы, но отказ здесь — с понятным текстом и без значения.
func checkWebHash(what string, value []byte) error {
	if len(value) != webHashSize {
		return fmt.Errorf("вход на сайте: %s %d байт — ждали %d", what, len(value), webHashSize)
	}
	return nil
}

// StartWebLogin заводит попытку входа login, начатую в момент now (часы службы). Негодная (хэш не той длины, слово
// возврата не из списка, нет проверочной строки, одноразового слова или срока; срок не позже now или дальше WebLoginTTL
// от него) — ошибка без записи; вторая попытка с тем же `state` — отказ базы.
func (s *Store) StartWebLogin(ctx context.Context, login WebLogin, now time.Time) error {
	if err := checkWebHash("хэш попытки", login.StateHash); err != nil {
		return err
	}
	if err := checkWebHash("хэш якоря", login.BindingHash); err != nil {
		return err
	}
	switch {
	case login.ReturnTo != WebReturnHome && login.ReturnTo != WebReturnSettings && login.ReturnTo != WebReturnDevice:
		return errors.New("вход на сайте: куда вернуть — не из списка")
	case login.Verifier == "" || login.Nonce == "":
		return errors.New("вход на сайте: попытка без проверочной строки или одноразового слова")
	case login.ExpiresAt.IsZero():
		return errors.New("вход на сайте: попытка без срока")
	case !login.ExpiresAt.After(now) || login.ExpiresAt.After(now.Add(WebLoginTTL)):
		return errors.New("вход на сайте: срок попытки — не в пределах 10 минут от начала")
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO web_logins (state_hash, binding_hash, verifier, nonce, return_to, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6)`,
		login.StateHash, login.BindingHash, login.Verifier, login.Nonce, login.ReturnTo, login.ExpiresAt)
	if err != nil {
		return fmt.Errorf("попытка входа: %w", err)
	}
	return nil
}

// TakeWebLogin забирает попытку входа по хэшу `state` и хэшу якоря браузера: одной командой находит и стирает её, так
// что второй возврат с тем же `state` (обновили страницу, вторая служба при выкатке) её уже не найдёт. false — попытки
// нет: чужой `state`, чужой браузер (якорь не тот) или срок вышел (в миг ExpiresAt и позже). Чужой браузер, знающий
// `state`, попытку не гасит — условие одно на оба хэша; просроченную стирает чистка, а не возврат.
func (s *Store) TakeWebLogin(ctx context.Context, stateHash, bindingHash []byte, now time.Time) (WebLogin, bool, error) {
	if err := checkWebHash("хэш попытки", stateHash); err != nil {
		return WebLogin{}, false, err
	}
	if err := checkWebHash("хэш якоря", bindingHash); err != nil {
		return WebLogin{}, false, err
	}
	var login WebLogin
	err := s.pool.QueryRow(ctx, `
		DELETE FROM web_logins WHERE state_hash = $1 AND binding_hash = $2 AND expires_at > $3
		RETURNING state_hash, binding_hash, verifier, nonce, return_to, expires_at`,
		stateHash, bindingHash, now).
		Scan(&login.StateHash, &login.BindingHash, &login.Verifier, &login.Nonce, &login.ReturnTo, &login.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return WebLogin{}, false, nil
	}
	if err != nil {
		return WebLogin{}, false, fmt.Errorf("попытка входа: %w", err)
	}
	return login, true, nil
}

// PruneWebLogins стирает попытки входа, срок которых к моменту now вышел. Часы — службы, как у прочих чисток.
func (s *Store) PruneWebLogins(ctx context.Context, now time.Time) error {
	if _, err := s.pool.Exec(ctx, "DELETE FROM web_logins WHERE expires_at <= $1", now); err != nil {
		return fmt.Errorf("чистка попыток входа: %w", err)
	}
	return nil
}

// OpenWebSession открывает человеку userID сессию устройства с хэшем tokenHash: вход — в момент now, срок — через
// WebSessionIdle. Запись идёт по доказательству issue (время выдачи токена Telegram).
//
// Одной транзакцией, по порядку. Строка человека — под замок FOR NO KEY UPDATE (правило замков человека — у
// withPerson): входы одного человека идут по очереди, и счёт устройств точен; «Удалить мои данные» (Erase) либо ждёт
// конца входа и стирает и эту сессию, либо идёт первым — и человека нет: ErrRevoked, а не отказ внешнего ключа.
// Истёкшие сессии человека стираются (места среди устройств они не занимают), новая вставляется, и из прочих остаются
// WebSessionsPerPerson − 1 самых свежих по входу: одиннадцатое устройство вытесняет самое давнее. Только что открытая
// сессия не вытесняется никогда, даже если часы этой службы отстали от прежних входов. Последней командой — отзыв
// доказательства (ErrRevoked; правило — у unrevoked). Любая ошибка откатывает всё: отозванный вход прежних устройств
// не вытесняет.
func (s *Store) OpenWebSession(ctx context.Context, tokenHash []byte, userID int64, now time.Time, issue Issue) error {
	return s.OpenWebSessionUntil(ctx, tokenHash, userID, now, issue, time.Time{})
}

// OpenWebSessionUntil — OpenWebSession с потолком срока ceiling (шаг 6.1): сессия приложения, вошедшего по коду,
// который одобрила сессия сайта, живёт не дольше одобрившей. Нулевой или дальше now + WebSessionMax — обычные 180
// суток; не позже now — ErrSessionCeiling без записи. Потолок пишется столбцом (`max_at`): заходы его не двигают.
func (s *Store) OpenWebSessionUntil(ctx context.Context, tokenHash []byte, userID int64, now time.Time, issue Issue,
	ceiling time.Time) error {
	if err := checkWebHash("хэш сессии", tokenHash); err != nil {
		return err
	}
	if limit := now.Add(WebSessionMax); ceiling.IsZero() || ceiling.After(limit) {
		ceiling = limit
	}
	if !ceiling.After(now) {
		return ErrSessionCeiling
	}
	expires := now.Add(WebSessionIdle)
	if expires.After(ceiling) {
		expires = ceiling
	}
	err := s.guarded(ctx, issue, func(tx pgx.Tx) error {
		var one int
		err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR NO KEY UPDATE", userID).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrRevoked
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "DELETE FROM web_sessions WHERE user_id = $1 AND expires_at <= $2", userID,
			now); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO web_sessions (token_hash, user_id, created_at, seen_at, expires_at, max_at)
			VALUES ($1, $2, $3, $3, $4, $5)`, tokenHash, userID, now, expires, ceiling); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			DELETE FROM web_sessions WHERE user_id = $1 AND token_hash IN (
				SELECT token_hash FROM web_sessions WHERE user_id = $1 AND token_hash <> $2
				ORDER BY created_at DESC, token_hash OFFSET $3)`, userID, tokenHash, WebSessionsPerPerson-1)
		return err
	})
	if errors.Is(err, ErrRevoked) {
		return ErrRevoked
	}
	if err != nil {
		return fmt.Errorf("сессия сайта: %w", err)
	}
	return nil
}

// WebSession — сессия устройства по хэшу tokenHash в момент now; false — её нет: не открывали, закрыли («Выйти»),
// вытеснили, человек удалил данные — или срок вышел (в миг ExpiresAt и позже; такую стирает чистка, а не чтение).
//
// Чтение, которое пишет, — но не чаще раза в webSeenEvery: последний записанный заход старше — он записывается, срок
// становится min(now + WebSessionIdle, вход + WebSessionMax), и Renewed = true. Два запроса разом заход пишет один:
// второй читает сессию с уже продлённым сроком и Renewed = false.
func (s *Store) WebSession(ctx context.Context, tokenHash []byte, now time.Time) (WebSession, bool, error) {
	if err := checkWebHash("хэш сессии", tokenHash); err != nil {
		return WebSession{}, false, err
	}
	// Точность базы — микросекунды: с тем же «сейчас» сравнивают и запросы ниже.
	now = now.Truncate(time.Microsecond)
	var session WebSession
	var seen time.Time
	read := func() (bool, error) {
		// Потолок: свой столбец, а у строк прежней службы (NULL) — вход + WebSessionMax.
		err := s.pool.QueryRow(ctx, `
			SELECT user_id, created_at, seen_at, expires_at, COALESCE(max_at, created_at + $3::interval)
			FROM web_sessions WHERE token_hash = $1 AND expires_at > $2`, tokenHash, now, WebSessionMax).
			Scan(&session.UserID, &session.CreatedAt, &seen, &session.ExpiresAt, &session.Ceiling)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, fmt.Errorf("сессия сайта: %w", err)
		}
		return true, nil
	}
	found, err := read()
	if err != nil || !found {
		return WebSession{}, false, err
	}
	if now.Sub(seen) <= webSeenEvery {
		return session, true, nil
	}
	expires := now.Add(WebSessionIdle)
	if expires.After(session.Ceiling) {
		expires = session.Ceiling
	}
	err = s.pool.QueryRow(ctx, `
		UPDATE web_sessions SET seen_at = $2, expires_at = $3
		WHERE token_hash = $1 AND expires_at > $2 AND seen_at < $4
		RETURNING expires_at`, tokenHash, now, expires, now.Add(-webSeenEvery)).Scan(&session.ExpiresAt)
	if err == nil {
		session.Renewed = true
		return session, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return WebSession{}, false, fmt.Errorf("сессия сайта: %w", err)
	}
	// Строка не тронута: заход только что записал соседний запрос — или сессию тем временем закрыли.
	found, err = read()
	if err != nil || !found {
		return WebSession{}, false, err
	}
	return session, true, nil
}

// CloseWebSession закрывает сессию устройства («Выйти»): строки нет — значение cookie, и украденное тоже, больше
// ничего не открывает. Сессии нет — ничего, и это не ошибка.
func (s *Store) CloseWebSession(ctx context.Context, tokenHash []byte) error {
	if err := checkWebHash("хэш сессии", tokenHash); err != nil {
		return err
	}
	if _, err := s.pool.Exec(ctx, "DELETE FROM web_sessions WHERE token_hash = $1", tokenHash); err != nil {
		return fmt.Errorf("выход с сайта: %w", err)
	}
	return nil
}

// PruneWebSessions стирает сессии, срок которых к моменту now вышел. Часы — службы, как у прочих чисток.
//
// Чистка трогает строки людей, не держа их строк в people (вне правила замков — см. withPerson), поэтому чужих замков
// не ждёт: сессию, занятую входом или стиранием её человека, пропускает (SKIP LOCKED) — её уберёт тот вход, то
// стирание или следующая чистка. Круга ожидания с ними нет.
func (s *Store) PruneWebSessions(ctx context.Context, now time.Time) error {
	_, err := s.pool.Exec(ctx, `
		DELETE FROM web_sessions WHERE token_hash IN (
			SELECT token_hash FROM web_sessions WHERE expires_at <= $1 FOR UPDATE SKIP LOCKED)`, now)
	if err != nil {
		return fmt.Errorf("чистка сессий сайта: %w", err)
	}
	return nil
}

// CloseAllWebSessions — «Выйти везде» человека userID в момент at (шаг 6.1): одной транзакцией отзыв всего, что выдано
// ему до этого мига (ключ отзыва userKey: сессии Mini App, initData, доказательства одобрений кода — правило у
// unrevoked), все его сессии сайта и приложений и одобренные, но не забранные коды входа. Людей и их данных не трогает;
// человека нет — только отзыв.
func (s *Store) CloseAllWebSessions(ctx context.Context, userID int64, userKey []byte, at time.Time) error {
	if err := checkRevocationKey(userKey); err != nil {
		return err
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Первым замком — строка человека FOR UPDATE (правило — у withPerson; как у Erase): вход в полёте
		// (OpenWebSession под FOR NO KEY UPDATE — опрос кода, возврат от Telegram) кончается раньше, и его сессия уходит
		// вместе с прочими; начатый после — видит отзыв и сессии не открывает. Человека нет — только отзыв.
		var one int
		err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR UPDATE", userID).Scan(&one)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if _, err := tx.Exec(ctx, revokeSQL, userKey, at); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "DELETE FROM device_logins WHERE user_id = $1", userID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "DELETE FROM web_sessions WHERE user_id = $1", userID)
		return err
	})
	if err != nil {
		return fmt.Errorf("выход везде: %w", err)
	}
	return nil
}
