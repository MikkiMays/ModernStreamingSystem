package store

// Посещения мест (шаг 3.1): «открывал Cord в этом месте» — для хаба шага 5 (spec §7.2, §7.8). Пишут их сессия Mini App
// дверью места и обновление по сессии, а не вход во встречу. С шага 5 у посещения есть и member_at — когда членство
// человека в беседе места последний раз подтвердилось: кто сидит во встречах беседы, хаб показывает, только пока
// подтверждение свежее.

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Visit отмечает, что человек userID открыл Cord в месте placeID: первое открытие — новая строка, следующие — только
// last_at = now(). Открытие — и подтверждение членства (member_at = now()): место открывается только участнику
// беседы. Человек и место — из учёта (внешние ключи): иначе — ошибка базы.
//
// Запись идёт по доказательству issue (сессия или initData человека) и в той же транзакции проверяет его отзыв
// (unrevoked): человек удалил данные после выдачи — ErrRevoked без записи. Иначе запрос, что ждал Telegram, пока шло
// стирание, оставил бы посещение человеку, который за это время открыл Cord заново, — а он уже новый.
func (s *Store) Visit(ctx context.Context, userID int64, placeID string, issue Issue) error {
	err := s.guarded(ctx, issue, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO visits (user_id, place_id) VALUES ($1, $2)
			ON CONFLICT (user_id, place_id) DO UPDATE SET last_at = now(), member_at = now()`,
			userID, placeID)
		return err
	})
	if errors.Is(err, ErrRevoked) {
		return ErrRevoked
	}
	if err != nil {
		return fmt.Errorf("посещение: %w", err)
	}
	return nil
}

// ConfirmMember — Telegram подтвердил, что человек userID в беседе chatID: member_at = now() у всех его посещений в
// местах этой беседы (и ушедших). Время открытия не трогается. Посещений нет или человека нет в учёте — ничего.
func (s *Store) ConfirmMember(ctx context.Context, userID, chatID int64) error {
	err := s.withPerson(ctx, userID, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE visits AS v SET member_at = now() FROM places AS p
			WHERE v.user_id = $1 AND p.id = v.place_id AND p.chat_id = $2`, userID, chatID)
		return err
	})
	if err != nil {
		return fmt.Errorf("подтверждение членства: %w", err)
	}
	return nil
}

// DropChatVisits стирает посещения человека userID в местах беседы chatID: Telegram ответил, что он не участник, —
// беседа пропадает из его хаба. Посещений нет или человека нет в учёте — ничего.
func (s *Store) DropChatVisits(ctx context.Context, userID, chatID int64) error {
	err := s.withPerson(ctx, userID, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			DELETE FROM visits AS v USING places AS p
			WHERE v.user_id = $1 AND p.id = v.place_id AND p.chat_id = $2`, userID, chatID)
		return err
	})
	if err != nil {
		return fmt.Errorf("посещения беседы: %w", err)
	}
	return nil
}

// withPerson выполняет fn в транзакции под замком строки человека userID; человека нет — fn не зовётся, и это не
// ошибка.
//
// Замки учёта человека (шаг 5). Всё, что пишет сразу несколько его строк (посещения, друзья) или его картинку,
// сначала берёт его строку в people: пишущие посещения и друзей — FOR NO KEY UPDATE (идут по очереди, внешним ключам
// не мешают), PutMedia и выдача гостевого пропуска (IssuePass) — FOR KEY SHARE, Erase — FOR UPDATE (ждёт всех и никого
// не пускает). Строка человека — всегда первый замок транзакции, несколько людей (Met) — по возрастанию номера:
// встречные транзакции не ждут друг друга по кругу, а стирание не застаёт чужую запись на полпути. С шага 6 так же,
// FOR NO KEY UPDATE, идут вход на сайте (OpenWebSession: счёт устройств) и записи полки аккаунта, что трогают
// несколько строк (ShelfPut, ShelfNote, ShelfDrop); правка одной строки одной командой (заход в сессию, «Выйти»,
// закреп, вход с полки) строку человека не берёт — она держит один замок и больше ничего не ждёт.
//
// Вне правила — то, что трогает строки человека, не зная о нём: чистка заменённых картинок (PruneMedia) и вытеснение
// друга сверх FriendsKeep (Met стирает и встречную строку пары — строку того, чьей строки в people не держит). Круг
// ожидания с ними возможен лишь при совпадении до мгновения; Postgres снимает одну из двух транзакций: Erase свою
// повторяет, чистка повторится в свой час, Met вернёт ошибку — друзья этой встречи не записаны. Чистка истёкших сессий
// сайта (PruneWebSessions) тоже вне правила, но круга не даёт: занятые строки она пропускает, а не ждёт.
func (s *Store) withPerson(ctx context.Context, userID int64, fn func(tx pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var one int
		err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR NO KEY UPDATE", userID).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		return fn(tx)
	})
}
