package store

// Учёт входа по коду устройства (шаг 6.1; образец — RFC 8628): приложение Cord для Windows или Android заводит код,
// человек подтверждает его на сайте (сессией сайта) или в Mini App (initData), приложение забирает решение опросом и
// получает сессию сайта шага 6 (web.go). В базе нет ни секрета опроса, ни кодов — только их хэши, и считает их
// вызывающий. Тексты ошибок — без хэшей и номеров людей: ошибки уходят в журнал.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// DeviceLoginTTL — столько живёт код устройства: от выдачи приложению до решения и опроса.
const DeviceLoginTTL = 10 * time.Minute

// Какое приложение завело код (device_logins.client).
const (
	// DeviceDesktop — Cord для Windows.
	DeviceDesktop = "desktop"
	// DeviceAndroid — Cord для Android.
	DeviceAndroid = "android"
)

// Состояние кода (device_logins.state).
const (
	// DevicePending — ждёт решения человека.
	DevicePending = "pending"
	// DeviceApproved — человек одобрил вход: опрос откроет сессию.
	DeviceApproved = "approved"
	// DeviceDenied — человек отказал: опрос скажет об этом приложению.
	DeviceDenied = "denied"
)

// platformMax — длиннее система словом не хранится (CHECK таблицы).
const platformMax = 40

var (
	// ErrDeviceTaken — хэш короткого или ссылочного кода уже есть в учёте: вызывающий заводит новый код.
	ErrDeviceTaken = errors.New("вход по коду: такой код уже выдан")
	// ErrDeviceGone — кода нет, он уже решён или истёк: решить его нельзя.
	ErrDeviceGone = errors.New("вход по коду: кода нет, он решён или истёк")
)

// DeviceLogin — код устройства: хэш секрета опроса (DeviceHash, SHA-256), хэши короткого и ссылочного кода (CodeHash,
// LinkHash, HMAC), приложение и система словом, когда заведён и до какого мига жив (часы службы), состояние и — у
// одобренного — кто одобрил (UserID) и момент его доказательства (ProofAt).
type DeviceLogin struct {
	DeviceHash, CodeHash, LinkHash []byte
	Client, Platform               string
	CreatedAt, ExpiresAt           time.Time
	State                          string
	UserID                         int64
	ProofAt                        time.Time
	// Ceiling — потолок сессии, которую откроет опрос (шаг 6.1): потолок одобрившей сессии сайта; нулевой — одобрили
	// свежим доказательством Telegram, и сессия получит свои 180 суток.
	Ceiling time.Time
}

// String — код для журнала и ошибки: приложение, состояние и срок. Хэшей и номера человека в выводе нет: хэш
// короткого кода с ключом HMAC — это код.
func (l DeviceLogin) String() string {
	return fmt.Sprintf("DeviceLogin(client=%s, state=%s, expires=%s)", l.Client, l.State,
		l.ExpiresAt.UTC().Format(time.RFC3339))
}

// Format — для любого глагола fmt (как у WebLogin): иначе `%x` и `%#v` печатали бы поля отражением.
func (l DeviceLogin) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, l.String()) }

// GoString — `%#v` у кода внутри другой структуры.
func (l DeviceLogin) GoString() string { return l.String() }

// LogValue — slog видит код той же строкой.
func (l DeviceLogin) LogValue() slog.Value { return slog.StringValue(l.String()) }

// MarshalJSON — JSON-обработчик slog печатает структуру через encoding/json, мимо String.
func (l DeviceLogin) MarshalJSON() ([]byte, error) { return json.Marshal(l.String()) }

// deviceColumns — столбцы строки кода в порядке scanDevice.
const deviceColumns = `device_hash, code_hash, link_hash, client, platform, created_at, expires_at, state, user_id,
	proof_at, ceiling_at`

// scanDevice — строка кода; у нерешённого и отказанного UserID — 0, ProofAt — нулевое время.
func scanDevice(row pgx.Row) (DeviceLogin, error) {
	var l DeviceLogin
	var user *int64
	var proof, ceiling *time.Time
	err := row.Scan(&l.DeviceHash, &l.CodeHash, &l.LinkHash, &l.Client, &l.Platform, &l.CreatedAt, &l.ExpiresAt,
		&l.State, &user, &proof, &ceiling)
	if user != nil {
		l.UserID = *user
	}
	if proof != nil {
		l.ProofAt = *proof
	}
	if ceiling != nil {
		l.Ceiling = *ceiling
	}
	return l, err
}

// codeColumn — по какому хэшу искать код: ссылочному (QR и ссылки) или короткому (ввод руками).
func codeColumn(link bool) string {
	if link {
		return "link_hash"
	}
	return "code_hash"
}

// StartDeviceLogin заводит код login, выданный в момент now (часы службы). Негодный (хэш не той длины, приложение не
// из списка, система длиннее 40 знаков, без времени выдачи, срок не позже now или дальше DeviceLoginTTL от него, не
// ждущий) — ошибка без записи. Хэш короткого или ссылочного кода уже есть в учёте (живой или ещё не вычищенный) —
// ErrDeviceTaken: вызывающий выдаёт новый код.
func (s *Store) StartDeviceLogin(ctx context.Context, login DeviceLogin, now time.Time) error {
	for what, hash := range map[string][]byte{"хэш секрета опроса": login.DeviceHash, "хэш короткого кода": login.CodeHash,
		"хэш ссылочного кода": login.LinkHash} {
		if err := checkWebHash(what, hash); err != nil {
			return err
		}
	}
	switch {
	case login.Client != DeviceDesktop && login.Client != DeviceAndroid:
		return errors.New("вход по коду: приложение не из списка")
	case len([]rune(login.Platform)) > platformMax:
		return errors.New("вход по коду: система длиннее 40 знаков")
	case login.State != "" && login.State != DevicePending:
		return errors.New("вход по коду: новый код уже решён")
	case login.CreatedAt.IsZero() || login.ExpiresAt.IsZero():
		return errors.New("вход по коду: код без времени выдачи или срока")
	case !login.ExpiresAt.After(now) || login.ExpiresAt.After(now.Add(DeviceLoginTTL)):
		return errors.New("вход по коду: срок — не в пределах 10 минут от выдачи")
	}
	// Истёкшие коды стираются той же командой (по индексу срока): поток выдач между часовыми чистками таблицу не
	// раздувает, а хэш истёкшего кода не мешает новому.
	_, err := s.pool.Exec(ctx, `
		WITH swept AS (DELETE FROM device_logins WHERE expires_at <= $8)
		INSERT INTO device_logins (device_hash, code_hash, link_hash, client, platform, created_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		login.DeviceHash, login.CodeHash, login.LinkHash, login.Client, login.Platform, login.CreatedAt,
		login.ExpiresAt, now)
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" {
		return ErrDeviceTaken
	}
	if err != nil {
		return fmt.Errorf("код устройства: %w", err)
	}
	return nil
}

// DeviceByCode — живой (срок не вышел к моменту now) код по хэшу короткого (link false) или ссылочного кода, в любом
// состоянии: решён ли он, вызывающий видит по State. false — такого нет или он истёк.
func (s *Store) DeviceByCode(ctx context.Context, hash []byte, link bool, now time.Time) (DeviceLogin, bool, error) {
	if err := checkWebHash("хэш кода", hash); err != nil {
		return DeviceLogin{}, false, err
	}
	login, err := scanDevice(s.pool.QueryRow(ctx, "SELECT "+deviceColumns+" FROM device_logins WHERE "+
		codeColumn(link)+" = $1 AND expires_at > $2", hash, now))
	if errors.Is(err, pgx.ErrNoRows) {
		return DeviceLogin{}, false, nil
	}
	if err != nil {
		return DeviceLogin{}, false, fmt.Errorf("код устройства: %w", err)
	}
	return login, true, nil
}

// ApproveDeviceLogin — человек userID одобрил вход по коду (хэш hash короткого или ссылочного кода) в момент now; его
// доказательство — issue (время открытия сессии сайта или auth_date initData): оно ложится в proof_at, и по нему опрос
// откроет сессию. ceiling — потолок одобрившей сессии сайта (сессия приложения не переживёт её); нулевой — одобрили
// свежим доказательством Telegram.
//
// Одной транзакцией: строка человека — под замок FOR KEY SHARE (правило замков человека — у withPerson: так ставят
// внешний ключ IssuePass и PutMedia), её нет — ErrRevoked; затем код — только живой и ждущий (иначе ErrDeviceGone);
// последней командой — отзыв доказательства (ErrRevoked; guarded). Ошибка откатывает всё: код остаётся ждущим.
func (s *Store) ApproveDeviceLogin(ctx context.Context, hash []byte, link bool, userID int64, issue Issue,
	now, ceiling time.Time) error {
	if err := checkWebHash("хэш кода", hash); err != nil {
		return err
	}
	err := s.guarded(ctx, issue, func(tx pgx.Tx) error {
		var one int
		err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR KEY SHARE", userID).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrRevoked
		}
		if err != nil {
			return err
		}
		var limit *time.Time
		if !ceiling.IsZero() {
			limit = &ceiling
		}
		tag, err := tx.Exec(ctx, `
			UPDATE device_logins SET state = 'approved', user_id = $2, proof_at = $3, ceiling_at = $5
			WHERE `+codeColumn(link)+` = $1 AND state = 'pending' AND expires_at > $4`, hash, userID, issue.At, now,
			limit)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrDeviceGone
		}
		return nil
	})
	switch {
	case errors.Is(err, ErrRevoked), errors.Is(err, ErrDeviceGone):
		return err
	case err != nil:
		return fmt.Errorf("код устройства: %w", err)
	}
	return nil
}

// DenyDeviceLogin — человек отказал во входе по коду (хэш hash) в момент now. Кода нет, он решён или истёк —
// ErrDeviceGone. Кто отказал, учёт не пишет: отказ ничего не открывает.
func (s *Store) DenyDeviceLogin(ctx context.Context, hash []byte, link bool, now time.Time) error {
	if err := checkWebHash("хэш кода", hash); err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE device_logins SET state = 'denied'
		WHERE `+codeColumn(link)+` = $1 AND state = 'pending' AND expires_at > $2`, hash, now)
	if err != nil {
		return fmt.Errorf("код устройства: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrDeviceGone
	}
	return nil
}

// PollDeviceLogin — опрос приложения секретом с хэшем deviceHash в момент now. Решённый код (одобрен или отказан)
// забирается одной командой `DELETE … RETURNING` — второй опрос его не найдёт; ждущий возвращается как есть. Код,
// решённый между двумя командами, — как ждущий: его заберёт следующий опрос. false — кода нет или он истёк.
func (s *Store) PollDeviceLogin(ctx context.Context, deviceHash []byte, now time.Time) (DeviceLogin, bool, error) {
	if err := checkWebHash("хэш секрета опроса", deviceHash); err != nil {
		return DeviceLogin{}, false, err
	}
	login, err := scanDevice(s.pool.QueryRow(ctx, `
		DELETE FROM device_logins WHERE device_hash = $1 AND expires_at > $2 AND state <> 'pending'
		RETURNING `+deviceColumns, deviceHash, now))
	if err == nil {
		return login, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return DeviceLogin{}, false, fmt.Errorf("код устройства: %w", err)
	}
	login, err = scanDevice(s.pool.QueryRow(ctx, "SELECT "+deviceColumns+
		" FROM device_logins WHERE device_hash = $1 AND expires_at > $2", deviceHash, now))
	if errors.Is(err, pgx.ErrNoRows) {
		return DeviceLogin{}, false, nil
	}
	if err != nil {
		return DeviceLogin{}, false, fmt.Errorf("код устройства: %w", err)
	}
	// Решён между двумя командами — пусть заберёт следующий опрос.
	login.State, login.UserID, login.ProofAt = DevicePending, 0, time.Time{}
	return login, true, nil
}

// CancelDeviceLogin — приложение закрыло окно входа: код с хэшем секрета deviceHash стирается, и подтвердить его уже
// нельзя. Кода нет — ничего, и это не ошибка.
func (s *Store) CancelDeviceLogin(ctx context.Context, deviceHash []byte) error {
	if err := checkWebHash("хэш секрета опроса", deviceHash); err != nil {
		return err
	}
	if _, err := s.pool.Exec(ctx, "DELETE FROM device_logins WHERE device_hash = $1", deviceHash); err != nil {
		return fmt.Errorf("код устройства: %w", err)
	}
	return nil
}

// PruneDeviceLogins стирает коды, срок которых к моменту now вышел. Как PruneWebSessions, строку, занятую одобрением
// или стиранием её человека, пропускает (SKIP LOCKED): круга ожидания с ними нет, её уберёт следующая чистка.
func (s *Store) PruneDeviceLogins(ctx context.Context, now time.Time) error {
	_, err := s.pool.Exec(ctx, `
		DELETE FROM device_logins WHERE device_hash IN (
			SELECT device_hash FROM device_logins WHERE expires_at <= $1 FOR UPDATE SKIP LOCKED)`, now)
	if err != nil {
		return fmt.Errorf("чистка кодов устройств: %w", err)
	}
	return nil
}
