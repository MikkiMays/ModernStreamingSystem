package store

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"

	"github.com/jackc/pgx/v5"
)

// Тексты ошибок здесь — без номеров бесед, людей и мест и без названий: ошибки уходят в журнал службы.

// Person — человек Telegram: кто добавил бота в беседу. Пустая строка — поля в профиле нет.
type Person struct {
	UserID                                      int64
	FirstName, LastName, Username, LanguageCode string
}

// Chat — беседа. Status: `active` | `left` | `migrated`; BotStatus — положение бота из Telegram, пусто — неизвестно;
// AddedBy — кто добавил бота, 0 — неизвестно.
type Chat struct {
	ID                      int64
	Type, Title             string
	IsForum                 bool
	Status, BotStatus       string
	CanPin, CanManageTopics bool
	PhotoFileUniqueID       string
	AddedBy                 int64
}

// Place — место: беседа целиком (ThreadID 0) или тема форума. ID — публичный номер (`p` + 22 знака base64url);
// DoorMessageID 0 — двери нет; DoorHint — в тексте двери подсказка о праве закрепа; DoorLost — дверь потеряна
// (Telegram ответил, что её сообщения нет: удалили в беседе), и служба сама новую не ставит; Gone — место ушедшее.
// DoorTitle — какую встречу называет текст двери (пусто — без встречи); Meeting — название встречи действующей
// привязки места (пусто — встречи нет). Разошлись — дверь пора поправить. DoorTopic — какое имя темы называет текст
// двери без встречи (пусто — дверь беседы, дверь со встречей или двери нет): тему переименовали — дверь тоже пора
// поправить (Ruling 22 шага 4а).
type Place struct {
	ID                                   string
	ChatID, ThreadID                     int64
	DoorMessageID                        int64
	DoorPinned, DoorHint, DoorLost, Gone bool
	DoorTitle, DoorTopic, Meeting        string
}

// Door — дверь места для SetDoor: номер сообщения (0 — двери нет), закреплена ли, есть ли в тексте подсказка о праве
// закрепа (дверь ставили, когда боту нельзя было закреплять), какую встречу называет текст (пусто — без встречи) и
// какое имя темы (Topic; пусто — текст беседы или встречи).
type Door struct {
	MessageID    int64
	Pinned, Hint bool
	Title, Topic string
}

// Topic — тема форума. IconCustomEmojiID пусто — без своего эмодзи; Name пусто — имя ещё не известно.
type Topic struct {
	ChatID, ThreadID  int64
	Name              string
	IconColor         int
	IconCustomEmojiID string
	Closed            bool
}

// Состояния беседы.
const (
	ChatActive   = "active"
	ChatLeft     = "left"
	ChatMigrated = "migrated"
)

// UpsertPerson заводит человека или заменяет его поля: профиль Telegram — последний увиденный. Пустой язык прежнего не
// затирает, как у EnsureIdentity: событие без `language_code` не стирает язык, на котором человеку пишут двери.
func (s *Store) UpsertPerson(ctx context.Context, p Person) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO people (user_id, first_name, last_name, username, language_code) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (user_id) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name,
			username = excluded.username,
			language_code = coalesce(nullif(excluded.language_code, ''), people.language_code), updated_at = now()`,
		p.UserID, p.FirstName, p.LastName, p.Username, p.LanguageCode)
	if err != nil {
		return fmt.Errorf("человек: %w", err)
	}
	return nil
}

// Person — человек по номеру; false — его нет в учёте.
func (s *Store) Person(ctx context.Context, userID int64) (Person, bool, error) {
	var p Person
	err := s.pool.QueryRow(ctx, `
		SELECT user_id, first_name, last_name, username, language_code FROM people WHERE user_id = $1`, userID).
		Scan(&p.UserID, &p.FirstName, &p.LastName, &p.Username, &p.LanguageCode)
	if errors.Is(err, pgx.ErrNoRows) {
		return Person{}, false, nil
	}
	if err != nil {
		return Person{}, false, fmt.Errorf("человек: %w", err)
	}
	return p, true, nil
}

// UpsertChat заводит беседу или заменяет все её поля, кроме добавившего: его меняет только ненулевой AddedBy —
// беседа, учтённая по сообщению или правам, не забывает, кто добавил бота. Status ставится как передан; `active`
// сбрасывает время выхода, `left` его ставит, если не стояло. Места беседы UpsertChat не трогает (выход — MarkChatLeft).
func (s *Store) UpsertChat(ctx context.Context, c Chat) error {
	switch c.Status {
	case ChatActive, ChatLeft, ChatMigrated:
	default:
		return fmt.Errorf("беседа: состояние %q — ждали %s, %s или %s", c.Status, ChatActive, ChatLeft, ChatMigrated)
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO chats (id, type, title, is_forum, status, bot_status, can_pin, can_manage_topics,
			photo_file_unique_id, added_by, left_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, nullif($10::bigint, 0), CASE WHEN $5 = 'left' THEN now() END)
		ON CONFLICT (id) DO UPDATE SET type = excluded.type, title = excluded.title, is_forum = excluded.is_forum,
			status = excluded.status, bot_status = excluded.bot_status, can_pin = excluded.can_pin,
			can_manage_topics = excluded.can_manage_topics, photo_file_unique_id = excluded.photo_file_unique_id,
			added_by = coalesce(excluded.added_by, chats.added_by),
			left_at = CASE excluded.status
				WHEN 'active' THEN NULL
				WHEN 'left' THEN coalesce(chats.left_at, now())
				ELSE chats.left_at END,
			updated_at = now()`,
		c.ID, c.Type, c.Title, c.IsForum, c.Status, c.BotStatus, c.CanPin, c.CanManageTopics, c.PhotoFileUniqueID,
		c.AddedBy)
	if err != nil {
		return fmt.Errorf("беседа: %w", err)
	}
	return nil
}

// LearnChatPhoto записывает отпечаток фото беседы chatID, только если его нет (пуст): беседу учёл my_chat_member (до
// шага 4а), фото он не несёт, а служба картинок сверила его с Telegram. Прочие поля не трогаются — пишет не опрос, и
// целая строка затёрла бы то, что опрос записал тем временем. Отпечаток уже есть (событие беседы поставило его, пока
// шла сверка) — он свежее, и запись ничего не меняет: false. Беседы нет — тоже false.
func (s *Store) LearnChatPhoto(ctx context.Context, chatID int64, stamp string) (bool, error) {
	if stamp == "" {
		return false, errors.New("фото беседы: пустой отпечаток")
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE chats SET photo_file_unique_id = $2, updated_at = now() WHERE id = $1 AND photo_file_unique_id = ''`,
		chatID, stamp)
	if err != nil {
		return false, fmt.Errorf("фото беседы: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// ChatByID — беседа по номеру; false — её нет в учёте.
func (s *Store) ChatByID(ctx context.Context, id int64) (Chat, bool, error) {
	var c Chat
	err := s.pool.QueryRow(ctx, `
		SELECT id, type, title, is_forum, status, bot_status, can_pin, can_manage_topics, photo_file_unique_id,
			coalesce(added_by, 0)
		FROM chats WHERE id = $1`, id).
		Scan(&c.ID, &c.Type, &c.Title, &c.IsForum, &c.Status, &c.BotStatus, &c.CanPin, &c.CanManageTopics,
			&c.PhotoFileUniqueID, &c.AddedBy)
	if errors.Is(err, pgx.ErrNoRows) {
		return Chat{}, false, nil
	}
	if err != nil {
		return Chat{}, false, fmt.Errorf("беседа: %w", err)
	}
	return c, true, nil
}

// MarkChatLeft отмечает выход бота: беседа `left` (время выхода — первого), все её места ушедшие, картинка беседы
// снята (DropMedia: по своему ключу она отдаётся ещё MediaKeep, потом её стирает чистка; бот вернётся — её добудут
// заново). Беседу, что уже переехала, состояние не меняет: отметка переезда (куда) важнее запоздалого выхода из
// старой группы, а её места уже на новом номере. Беседы нет в учёте — ничего не делает.
//
// Картинка снимается той же транзакцией, а не вызовом после неё: ошибка обработчика опросом не повторяется, и
// сорвавшийся второй вызов оставил бы картинку ушедшей беседы действующей навсегда.
func (s *Store) MarkChatLeft(ctx context.Context, id int64) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Сначала места, потом беседа, потом картинка — тот же порядок замков, что у MigrateChat: иначе встречные
		// транзакции ждали бы друг друга до взаимной блокировки.
		if _, err := tx.Exec(ctx,
			"UPDATE places SET gone_at = now() WHERE chat_id = $1 AND gone_at IS NULL", id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE chats SET status = 'left', left_at = coalesce(left_at, now()), updated_at = now()
			WHERE id = $1 AND status <> 'migrated'`, id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, dropMediaSQL, MediaChat, strconv.FormatInt(id, 10))
		return err
	})
	if err != nil {
		return fmt.Errorf("выход из беседы: %w", err)
	}
	return nil
}

// MarkTopicPlacesGone отмечает ушедшими места тем беседы (thread_id ≠ 0): в беседе выключили темы. Место всей беседы
// (General) остаётся с дверью; место темы оживает с прежним номером, когда темы включат и его спросят (EnsurePlace).
// Время ухода — первое: уже ушедшие места не трогаются.
func (s *Store) MarkTopicPlacesGone(ctx context.Context, chatID int64) error {
	_, err := s.pool.Exec(ctx,
		"UPDATE places SET gone_at = now() WHERE chat_id = $1 AND thread_id <> 0 AND gone_at IS NULL", chatID)
	if err != nil {
		return fmt.Errorf("места тем: %w", err)
	}
	return nil
}

// MigrateChat переносит беседу from (группа) на номер to (супергруппа, в которую она превратилась). Повтор безопасен:
// переезд приходит парой событий (`migrate_to_chat_id` в старой, `migrate_from_chat_id` в новой) в любом порядке.
//
//   - Новой беседы нет — она заводится копией старой (`supergroup`) в её состоянии: `active` — `active`; `left` (бота
//     удалили, а переезд всё же пришёл: выход из беседы непроверяющего сорвался) — `left` с тем же временем выхода, и
//     ушедшая беседа переездом не оживает — оживить её решает вызывающий. Уже есть (её событие пришло раньше) — её
//     поля и состояние остаются, пустые дополняются из старой: название, фото, добавивший; права бота — все три
//     вместе, если положение бота в новой неизвестно. Старой нет в учёте — новая не заводится (её учтут по своему
//     событию).
//   - Старая — `migrated` с `migrated_to`; нет в учёте — заводится такой же отметкой, чтобы запоздалые события старой
//     группы не завели её заново.
//   - Места и темы переезжают на to с прежними номерами. Место той же темы в новой беседе уже есть (завели до
//     переезда) — остаётся оно, старое становится ушедшим на старом номере беседы: номер у места один на всю жизнь
//     и другому месту не переходит. Тема-двойник остаётся на старом номере беседы.
//   - Картинка беседы старого номера снята (DropMedia; по ключу отдаётся ещё MediaKeep): у нового номера своя.
func (s *Store) MigrateChat(ctx context.Context, from, to int64) error {
	if from == to {
		return errors.New("переезд беседы: старый и новый номер совпадают")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Места и темы — под замком до конца переезда: место или тема, заведённые в новой беседе посреди него, не
		// столкнутся с переезжающими на уникальном ключе, а два переезда идут по очереди. Чтение замок не ждёт,
		// запись — мгновения; переезд редок.
		if _, err := tx.Exec(ctx, "LOCK TABLE places, topics IN SHARE ROW EXCLUSIVE MODE"); err != nil {
			return err
		}
		// Повтор переезда (старая уже `migrated`) новую беседу не трогает: в ней с тех пор могли стереть фото.
		_, err := tx.Exec(ctx, `
			INSERT INTO chats (id, type, title, is_forum, status, bot_status, can_pin, can_manage_topics,
				photo_file_unique_id, added_by, left_at)
			SELECT $2::bigint, 'supergroup', title, is_forum, status, bot_status, can_pin, can_manage_topics,
				photo_file_unique_id, added_by, left_at
			FROM chats WHERE id = $1 AND status <> 'migrated'
			ON CONFLICT (id) DO UPDATE SET
				title = CASE WHEN chats.title = '' THEN excluded.title ELSE chats.title END,
				photo_file_unique_id = CASE WHEN chats.photo_file_unique_id = ''
					THEN excluded.photo_file_unique_id ELSE chats.photo_file_unique_id END,
				added_by = coalesce(chats.added_by, excluded.added_by),
				bot_status = CASE WHEN chats.bot_status = '' THEN excluded.bot_status ELSE chats.bot_status END,
				can_pin = CASE WHEN chats.bot_status = '' THEN excluded.can_pin ELSE chats.can_pin END,
				can_manage_topics = CASE WHEN chats.bot_status = ''
					THEN excluded.can_manage_topics ELSE chats.can_manage_topics END,
				updated_at = now()`, from, to)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO chats (id, type, status, migrated_to) VALUES ($1, 'group', 'migrated', $2)
			ON CONFLICT (id) DO UPDATE SET status = 'migrated', migrated_to = excluded.migrated_to, updated_at = now()`,
			from, to)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			UPDATE places AS p SET chat_id = $2
			WHERE p.chat_id = $1
				AND NOT EXISTS (SELECT 1 FROM places AS n WHERE n.chat_id = $2 AND n.thread_id = p.thread_id)`,
			from, to)
		if err != nil {
			return err
		}
		// Что осталось на старом номере — двойники мест новой беседы.
		if _, err := tx.Exec(ctx,
			"UPDATE places SET gone_at = now() WHERE chat_id = $1 AND gone_at IS NULL", from); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			UPDATE topics AS t SET chat_id = $2, updated_at = now()
			WHERE t.chat_id = $1
				AND NOT EXISTS (SELECT 1 FROM topics AS n WHERE n.chat_id = $2 AND n.thread_id = t.thread_id)`,
			from, to)
		if err != nil {
			return err
		}
		// Картинка старого номера больше никому не нужна: у нового своя (её добывает спрос с отпечатком, что переехал
		// с беседой). Как у MarkChatLeft — той же транзакцией.
		_, err = tx.Exec(ctx, dropMediaSQL, MediaChat, strconv.FormatInt(from, 10))
		return err
	})
	if err != nil {
		return fmt.Errorf("переезд беседы: %w", err)
	}
	return nil
}

// placeColumns — столбцы места в порядке scanPlace; встреча — название действующей привязки (поиск по частичному
// уникальному индексу bindings_active_place).
const placeColumns = "id, chat_id, thread_id, coalesce(door_message_id, 0), door_pinned, door_hint, door_lost, " +
	"gone_at IS NOT NULL, door_title, door_topic, coalesce((SELECT b.title FROM bindings AS b " +
	"WHERE b.place_id = places.id AND b.revoked_at IS NULL), '')"

// scanPlace читает место из строки с placeColumns.
func scanPlace(row pgx.Row) (Place, error) {
	var p Place
	err := row.Scan(&p.ID, &p.ChatID, &p.ThreadID, &p.DoorMessageID, &p.DoorPinned, &p.DoorHint, &p.DoorLost,
		&p.Gone, &p.DoorTitle, &p.DoorTopic, &p.Meeting)
	return p, err
}

// newPlaceID — новый номер места: `p` и 16 случайных байт в base64url без `=` (22 знака). crypto/rand.Read с Go 1.24
// не возвращает ошибку (при сбое источника падает весь процесс), так что проверять её нечего.
func newPlaceID() string {
	raw := make([]byte, 16)
	rand.Read(raw)
	return "p" + base64.RawURLEncoding.EncodeToString(raw)
}

// EnsurePlace — место (беседа, тема), при нужде заведённое; true — заведено этим вызовом. Ушедшее место оживает с
// тем же номером, но без прежней двери и без отметки потерянной: та и другая — от прошлой жизни (бота удаляли, тема
// пропадала), и вызывающий ставит новую дверь. Гонка вызовов (пачка событий одной беседы) даёт одно место:
// уникальность (беседа, тема) — в базе, и «заведено» получает ровно один.
func (s *Store) EnsurePlace(ctx context.Context, chatID, threadID int64) (Place, bool, error) {
	// Обычно место уже есть и живо — без записи в базу.
	place, err := scanPlace(s.pool.QueryRow(ctx,
		"SELECT "+placeColumns+" FROM places WHERE chat_id = $1 AND thread_id = $2", chatID, threadID))
	if err == nil && !place.Gone {
		return place, false, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Place{}, false, fmt.Errorf("место: %w", err)
	}
	// Места нет или оно ушедшее. При столкновении возвращается прежний номер: место создано этим вызовом, только
	// если вернулся новый.
	id := newPlaceID()
	place, err = scanPlace(s.pool.QueryRow(ctx, `
		INSERT INTO places (id, chat_id, thread_id) VALUES ($1, $2, $3)
		ON CONFLICT (chat_id, thread_id) DO UPDATE SET gone_at = NULL,
			door_message_id = CASE WHEN places.gone_at IS NULL THEN places.door_message_id END,
			door_pinned = places.door_pinned AND places.gone_at IS NULL,
			door_hint = places.door_hint AND places.gone_at IS NULL,
			door_lost = places.door_lost AND places.gone_at IS NULL,
			door_title = CASE WHEN places.gone_at IS NULL THEN places.door_title ELSE '' END,
			door_topic = CASE WHEN places.gone_at IS NULL THEN places.door_topic ELSE '' END
		RETURNING `+placeColumns, id, chatID, threadID))
	if err != nil {
		return Place{}, false, fmt.Errorf("место: %w", err)
	}
	return place, place.ID == id, nil
}

// PlaceByID — место по номеру, и ушедшее тоже; false — номера нет.
func (s *Store) PlaceByID(ctx context.Context, id string) (Place, bool, error) {
	place, err := scanPlace(s.pool.QueryRow(ctx, "SELECT "+placeColumns+" FROM places WHERE id = $1", id))
	if errors.Is(err, pgx.ErrNoRows) {
		return Place{}, false, nil
	}
	if err != nil {
		return Place{}, false, fmt.Errorf("место: %w", err)
	}
	return place, true, nil
}

// PlaceOf — место (беседа, тема), и ушедшее тоже, без заведения; false — места нет: правка темы, у которой места нет,
// его не заводит.
func (s *Store) PlaceOf(ctx context.Context, chatID, threadID int64) (Place, bool, error) {
	place, err := scanPlace(s.pool.QueryRow(ctx,
		"SELECT "+placeColumns+" FROM places WHERE chat_id = $1 AND thread_id = $2", chatID, threadID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Place{}, false, nil
	}
	if err != nil {
		return Place{}, false, fmt.Errorf("место: %w", err)
	}
	return place, true, nil
}

// BoundPlaces — живые места беседы chatID с действующей привязкой: беседу переименовали, и их встречи пора
// переименовать. Порядок — по теме (место беседы первым).
func (s *Store) BoundPlaces(ctx context.Context, chatID int64) ([]Place, error) {
	rows, err := s.pool.Query(ctx, "SELECT "+placeColumns+` FROM places
		WHERE chat_id = $1 AND gone_at IS NULL
			AND EXISTS (SELECT 1 FROM bindings AS b WHERE b.place_id = places.id AND b.revoked_at IS NULL)
		ORDER BY thread_id`, chatID)
	if err != nil {
		return nil, fmt.Errorf("места с встречей: %w", err)
	}
	bound, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Place, error) { return scanPlace(row) })
	if err != nil {
		return nil, fmt.Errorf("места с встречей: %w", err)
	}
	return bound, nil
}

// SetDoor записывает дверь места целиком: номер сообщения (0 — двери нет), закреп, подсказку, встречу и имя темы в
// тексте. Отметку потерянной двери снимает: новая дверь (или забытая при переезде) — уже не та, что удалили. Места
// нет — ошибка; закреп, подсказка или встреча без двери — тоже (ограничения таблицы); имя темы без двери — тоже
// ошибка (у таблицы этого ограничения нет: его не знает служба до шага 4б).
func (s *Store) SetDoor(ctx context.Context, placeID string, door Door) error {
	if door.Topic != "" && door.MessageID == 0 {
		return errors.New("дверь места: имя темы без двери")
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE places SET door_message_id = nullif($2::bigint, 0), door_pinned = $3, door_hint = $4, door_lost = false,
			door_title = $5, door_topic = $6
		WHERE id = $1`,
		placeID, door.MessageID, door.Pinned, door.Hint, door.Title, door.Topic)
	if err != nil {
		return fmt.Errorf("дверь места: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errors.New("дверь места: места нет")
	}
	return nil
}

// MarkDoorLost отмечает дверь места потерянной: Telegram ответил, что её сообщения messageID нет (удалили в беседе).
// Номер сообщения, закреп и подсказка стираются — сообщения больше нет. Отметка ставится, только если дверь места всё
// ещё messageID: дверь, поставленная с тех пор заново, не теряется по ответу о старой. Места нет или дверь уже другая
// — ничего, и это не ошибка.
func (s *Store) MarkDoorLost(ctx context.Context, placeID string, messageID int64) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE places SET door_message_id = NULL, door_pinned = false, door_hint = false, door_lost = true,
			door_title = '', door_topic = ''
		WHERE id = $1 AND door_message_id = $2`,
		placeID, messageID)
	if err != nil {
		return fmt.Errorf("потерянная дверь: %w", err)
	}
	return nil
}

// SetDoorText записывает, что теперь в тексте двери messageID места: подсказка о праве закрепа (hint), встреча
// (title; пусто — без встречи) и имя темы (topic; пусто — текст беседы или встречи). Закреп не трогается. Дверь места
// уже другая (поставлена заново, потеряна) — ничего: правили не её.
func (s *Store) SetDoorText(ctx context.Context, placeID string, messageID int64, hint bool, title,
	topic string) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE places SET door_hint = $3, door_title = $4, door_topic = $5 WHERE id = $1 AND door_message_id = $2`,
		placeID, messageID, hint, title, topic)
	if err != nil {
		return fmt.Errorf("текст двери: %w", err)
	}
	return nil
}

// UpsertTopic заводит тему или заменяет все её поля (правку по частям вызывающий собирает сам из Topic).
func (s *Store) UpsertTopic(ctx context.Context, t Topic) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO topics (chat_id, thread_id, name, icon_color, icon_custom_emoji_id, closed)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (chat_id, thread_id) DO UPDATE SET name = excluded.name, icon_color = excluded.icon_color,
			icon_custom_emoji_id = excluded.icon_custom_emoji_id, closed = excluded.closed, updated_at = now()`,
		t.ChatID, t.ThreadID, t.Name, t.IconColor, t.IconCustomEmojiID, t.Closed)
	if err != nil {
		return fmt.Errorf("тема: %w", err)
	}
	return nil
}

// SetTopicClosed отмечает, закрыта ли тема. Темы нет в учёте (создана до бота) — она заводится без имени: закрытие
// само говорит, что тема есть.
func (s *Store) SetTopicClosed(ctx context.Context, chatID, threadID int64, closed bool) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO topics (chat_id, thread_id, closed) VALUES ($1, $2, $3)
		ON CONFLICT (chat_id, thread_id) DO UPDATE SET closed = excluded.closed, updated_at = now()`,
		chatID, threadID, closed)
	if err != nil {
		return fmt.Errorf("тема: %w", err)
	}
	return nil
}

// ChatTopics — темы беседы chatID с известным именем (раздел «Темы» Mini App, шаг 4б): по имени, затем по номеру, не
// больше limit. Тема без имени (создана до бота, имени служба ещё не видела) — мимо: показать её нечем. Тем нет —
// пустой список, не nil.
func (s *Store) ChatTopics(ctx context.Context, chatID int64, limit int) ([]Topic, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT chat_id, thread_id, name, icon_color, icon_custom_emoji_id, closed
		FROM topics WHERE chat_id = $1 AND name <> '' ORDER BY name, thread_id LIMIT $2`, chatID, limit)
	if err != nil {
		return nil, fmt.Errorf("темы беседы: %w", err)
	}
	topics, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Topic, error) {
		var t Topic
		err := row.Scan(&t.ChatID, &t.ThreadID, &t.Name, &t.IconColor, &t.IconCustomEmojiID, &t.Closed)
		return t, err
	})
	if err != nil {
		return nil, fmt.Errorf("темы беседы: %w", err)
	}
	if topics == nil {
		topics = []Topic{}
	}
	return topics, nil
}

// Topic — тема по беседе и номеру; false — её нет в учёте.
func (s *Store) Topic(ctx context.Context, chatID, threadID int64) (Topic, bool, error) {
	var t Topic
	err := s.pool.QueryRow(ctx, `
		SELECT chat_id, thread_id, name, icon_color, icon_custom_emoji_id, closed
		FROM topics WHERE chat_id = $1 AND thread_id = $2`, chatID, threadID).
		Scan(&t.ChatID, &t.ThreadID, &t.Name, &t.IconColor, &t.IconCustomEmojiID, &t.Closed)
	if errors.Is(err, pgx.ErrNoRows) {
		return Topic{}, false, nil
	}
	if err != nil {
		return Topic{}, false, fmt.Errorf("тема: %w", err)
	}
	return t, true, nil
}
