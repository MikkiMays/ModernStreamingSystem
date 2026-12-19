package store

// Отзыв сессий и «Удалить мои данные» (шаг 5, spec §7.10). Отзыв — строка «всё, что выдано человеку до момента
// before, недействительно» под ключом userKey — HMAC номера человека (`keys.Revocation`): самого номера удалившего
// данные в базе нет. Тексты ошибок — без ключей и номеров людей: ошибки уходят в журнал.

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// RevocationKeep — столько живёт строка отзыва: на сутки дольше потолка сессии Mini App (7 суток) — сессий, что она
// отзывала, после этого уже не бывает.
const RevocationKeep = 8 * 24 * time.Hour

// revocationKeySize — длина ключа отзыва в байтах (HMAC-SHA256; ограничение таблицы revocations).
const revocationKeySize = 32

// eraseTries — столько раз Erase повторяет транзакцию, которую Postgres снял из-за взаимной блокировки.
const eraseTries = 3

// revokeSQL — отзыв: новая строка или прежняя с более поздним из двух времён (назад отзыв не идёт).
const revokeSQL = `
	INSERT INTO revocations (user_key, before) VALUES ($1, $2)
	ON CONFLICT (user_key) DO UPDATE SET before = greatest(revocations.before, excluded.before)`

// revokedSQL — отозвано ли выданное под ключом $1 в момент $2: есть отзыв с before не раньше него.
const revokedSQL = "SELECT EXISTS (SELECT 1 FROM revocations WHERE user_key = $1 AND before >= $2)"

// erasePassesSQL — «Удалить мои данные» гасит ($2 — причина `erased`) пропуски человека $1, которые ещё никто не
// забрал; забранные живут дальше — гость удалившего данные досиживает и возвращается до конца встречи.
const erasePassesSQL = `
	UPDATE passes SET ended_at = now(), end_reason = $2
	WHERE issued_by = $1 AND claimed_at IS NULL AND ended_at IS NULL`

// Issue — доказательство, по которому идёт запись от имени человека: ключ его отзыва (HMAC номера — keys.Revocation)
// и момент выдачи (At: у сессии — время её выдачи по initData, у initData — auth_date).
type Issue struct {
	UserKey []byte
	At      time.Time
}

// ErrRevoked — запись от имени человека отвергнута: доказательство, по которому она шла, выдано до его «Удалить мои
// данные». Ничего не записано.
var ErrRevoked = errors.New("отзыв: выдано до удаления данных")

// unrevoked — последней командой транзакции записи: доказательство issue не отозвано к этому мигу; отозвано —
// ErrRevoked, и транзакция откатывается вместе с записью.
//
// Проверка стоит после записи, а не до неё, и это существенно. Обёртка API проверяет отзыв в начале запроса, но
// запрос живёт секунды (getChatMember), а стирание (Erase) успевает зафиксироваться между проверкой и записью — и
// запись заново завела бы человека, которого только что стёрли. Запись и стирание встречаются на строке человека
// (вставка и её внешний ключ ждут замка Erase): кто первым взял строку, тот первым и кончил. Запись раньше — её
// сотрёт Erase. Erase раньше — запись дождалась его фиксации, а с нею и строки отзыва (она пишется той же
// транзакцией): следующая команда на уровне READ COMMITTED видит её. Проверка до записи этого не видела бы: Erase,
// ещё не зафиксированный в миг проверки, фиксируется, пока запись ждёт его замка.
//
// Остаток — два совпадения до мгновения, и оба оставляют только строку человека, заведённую самим запросом, без
// прежних данных. Стирание человека, которого в учёте нет (Erase пишет один отзыв и строки человека не держит), с
// записью по более раннему доказательству на строке не встречается. И доказательство, выданное, пока стирание ждало
// замков (позже момента его первого отзыва), отзывает только вторая запись отзыва — после фиксации: запись,
// попавшая между фиксацией и ею, проходит.
func unrevoked(ctx context.Context, tx pgx.Tx, issue Issue) error {
	var revoked bool
	if err := tx.QueryRow(ctx, revokedSQL, issue.UserKey, issue.At).Scan(&revoked); err != nil {
		return err
	}
	if revoked {
		return ErrRevoked
	}
	return nil
}

// guarded выполняет запись write в транзакции и последней командой проверяет, что доказательство issue не отозвано
// (unrevoked): отозвано — ErrRevoked как есть, без записи. Уровень — явно READ COMMITTED, что бы ни стояло
// умолчанием базы: проверка должна видеть отзыв, зафиксированный, пока запись ждала замка.
func (s *Store) guarded(ctx context.Context, issue Issue, write func(tx pgx.Tx) error) error {
	if err := checkRevocationKey(issue.UserKey); err != nil {
		return err
	}
	return pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		if err := write(tx); err != nil {
			return err
		}
		return unrevoked(ctx, tx, issue)
	})
}

// checkRevocationKey — годится ли ключ отзыва базе: то же держит CHECK таблицы, но отказ здесь — с понятным текстом.
func checkRevocationKey(userKey []byte) error {
	if len(userKey) != revocationKeySize {
		return fmt.Errorf("отзыв: ключ %d байт — ждали %d", len(userKey), revocationKeySize)
	}
	return nil
}

// Revoke отзывает всё, что выдано под ключом userKey до момента before. Повтор двигает before только вперёд.
func (s *Store) Revoke(ctx context.Context, userKey []byte, before time.Time) error {
	if err := checkRevocationKey(userKey); err != nil {
		return err
	}
	if _, err := s.pool.Exec(ctx, revokeSQL, userKey, before); err != nil {
		return fmt.Errorf("отзыв: %w", err)
	}
	return nil
}

// Revoked — отозвано ли выданное под ключом userKey в момент issued: есть отзыв с before не раньше issued (выданное
// в тот же миг, что отзыв, — отозвано).
func (s *Store) Revoked(ctx context.Context, userKey []byte, issued time.Time) (bool, error) {
	var revoked bool
	if err := s.pool.QueryRow(ctx, revokedSQL, userKey, issued).Scan(&revoked); err != nil {
		return false, fmt.Errorf("отзыв: %w", err)
	}
	return revoked, nil
}

// PruneRevocations стирает отзывы с before раньше before (обычно — RevocationKeep назад).
func (s *Store) PruneRevocations(ctx context.Context, before time.Time) error {
	if _, err := s.pool.Exec(ctx, "DELETE FROM revocations WHERE before < $1", before); err != nil {
		return fmt.Errorf("чистка отзывов: %w", err)
	}
	return nil
}

// Erase — «Удалить мои данные»: одной транзакцией стирает картинки человека userID (и действующую, и заменённые —
// прежние адреса больше ничего не отдают), записывает отзыв под ключом userKey с before = clock() (часы берутся прямо
// перед транзакцией) и стирает самого человека; каскад уносит его посещения и друзей в обе стороны. Его номер без
// имени остаётся в привязках и у бесед, которые он добавил.
//
// Вход на сайте (шаг 6) — тем же каскадом той же транзакции: сессии человека на всех устройствах (web_sessions) и вся
// его полка аккаунта (shelf) уходят вместе с его строкой, так что сайт на следующем же запросе — «не вошёл». Вход и
// запись на полку в полёте (OpenWebSession, ShelfPut берут строку человека FOR NO KEY UPDATE) кончаются до стирания и
// стираются вместе со всем, а начатые после — получают ErrRevoked. Попытки входа (web_logins) ничьи, пока вход не
// кончился: стирать по человеку в них нечего, а кончившийся после стирания вход отвергает отзыв.
//
// Гостевые пропуски (шаг 4б) — той же транзакцией: те, что он выдал и никто ещё не забрал, гаснут (`erased`), а его имя
// (inviter) стирается у всех его пропусков — и у забранных: следующий вход гостя снимет имя и во встрече. Выдача
// пропуска в полёте (IssuePass держит строку человека FOR KEY SHARE) кончается до стирания и гаснет вместе со всеми, а
// начатая после — получает ErrRevoked. Конец пропусков привязки разом (EndBindingPasses) берёт те же строки пропусков
// в своём порядке: круг ожидания с ним Postgres снимает, и Erase свою транзакцию повторяет.
//
// После фиксации отзыв пишется ещё раз — с clock() на этот миг: стирание могло ждать чужую запись (замки ниже) и
// повторяться, а второе устройство тем временем — получить сессию позже первого отзыва. Выданное до фиксации
// отозвано целиком; открывший Cord после неё — новый человек. Часы — службы (те же, что подписывают сессии), а не
// базы. Сорвалась вторая запись — ошибка: данные стёрты, а повтор нажатия допишет отзыв (человека уже нет).
//
// Человека нет в учёте (второе нажатие, второе устройство) — только отзыв, без стирания: строки нет — нет и её замка,
// и DELETE после него унёс бы человека, заведённого заново, пока шло это стирание, — а он уже новый.
//
// Первым замком — строка человека FOR UPDATE (правило — у withPerson): запись его картинки в полёте (PutMedia)
// кончается до стирания и стирается вместе со всем, а начатая после — получает отказ: картинки без владельца не
// остаётся. Транзакцию, которую Postgres снял из-за взаимной блокировки с соседом (чистка картинок, пара друзей на
// пределе FriendsKeep), Erase повторяет до eraseTries раз.
func (s *Store) Erase(ctx context.Context, userID int64, userKey []byte, clock func() time.Time) error {
	if err := checkRevocationKey(userKey); err != nil {
		return err
	}
	now := clock()
	var err error
	for try := range eraseTries {
		if try > 0 {
			// Сосед, с которым столкнулись, успевает пройти.
			select {
			case <-ctx.Done():
				return fmt.Errorf("стирание данных: %w", err)
			case <-time.After(time.Duration(try) * 100 * time.Millisecond):
			}
		}
		err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			var one int
			err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR UPDATE", userID).Scan(&one)
			if errors.Is(err, pgx.ErrNoRows) {
				_, err := tx.Exec(ctx, revokeSQL, userKey, now)
				return err
			}
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "DELETE FROM media WHERE kind = $1 AND ref = $2", MediaPerson,
				strconv.FormatInt(userID, 10)); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, erasePassesSQL, userID, PassErased); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "UPDATE passes SET inviter = '' WHERE issued_by = $1 AND inviter <> ''",
				userID); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, revokeSQL, userKey, now); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, "DELETE FROM people WHERE user_id = $1", userID)
			return err
		})
		var pg *pgconn.PgError
		if err == nil || !errors.As(err, &pg) || pg.Code != "40P01" {
			break
		}
	}
	if err != nil {
		return fmt.Errorf("стирание данных: %w", err)
	}
	if _, err := s.pool.Exec(ctx, revokeSQL, userKey, clock()); err != nil {
		return fmt.Errorf("стирание данных: отзыв после стирания: %w", err)
	}
	return nil
}
