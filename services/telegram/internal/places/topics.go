package places

// Темы форума. Списка тем Bot API не отдаёт: служба собирает их сама из сообщений беседы, которые видит бот, — о
// создании темы (forum_topic_created), её правке (forum_topic_edited), закрытии и открытии. Тему, созданную до бота,
// выдаёт обычное сообщение в ней: Telegram прикладывает к нему сообщение о создании темы (reply_to_message) — с
// именем, цветом и эмодзи. Из сообщений берутся только номер темы, имя, цвет и эмодзи значка и то, закрыта ли тема:
// текст и прочее содержимое не читаются и не хранятся.
//
// General — не тема учёта: его место — место всей беседы (тема 0), а события о нём приходят без message_thread_id.
//
// Шаг 4б: тему заводит и Mini App — «Новая тема» админа беседы (NewTopic, createForumTopic).

import (
	"context"
	"errors"
	"fmt"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// topicNameMax — длина имени темы у Telegram (createForumTopic: 1–128 знаков); меряется знаками UTF-16, как Clip.
const topicNameMax = 128

// topic учитывает тему форума по сообщению m беседы, что в учёте и `active` (зовёт Observe):
//
//   - создание темы (номер — message_thread_id) — тема целиком: имя, цвет, эмодзи, открыта;
//   - правка — имя, если его сменили (пусто — не меняли); эмодзи, если поле есть (пустая строка — эмодзи сняли).
//     Темы нет в учёте (создана до бота) — она заводится с тем, что известно из правки;
//   - закрытие и открытие — отметка; темы нет — она заводится без имени (store.SetTopicClosed);
//   - обычное сообщение в теме с сообщением о её создании в ответе — тема, которой учёт ещё не знает имени (learn).
//
// renamed — учёт узнал или сменил имя темы (правка с новым именем, learn): встречу темы пора переименовать (Observe).
// Созданная тема встречи ещё не имеет. Событие без номера темы (General) — ничего и не ошибка: тема 0 в учёте тем не
// бывает. Прочие сообщения — мимо.
func (s *Service) topic(ctx context.Context, m *botapi.Message) (renamed bool, err error) {
	thread := m.MessageThreadID
	if thread <= 0 {
		return false, nil
	}
	switch {
	case m.ForumTopicCreated != nil:
		c := m.ForumTopicCreated
		return false, s.upsertTopic(ctx, store.Topic{ChatID: m.Chat.ID, ThreadID: thread, Name: c.Name,
			IconColor: c.IconColor, IconCustomEmojiID: c.IconCustomEmojiID})
	case m.ForumTopicEdited != nil:
		return s.edit(ctx, m.Chat.ID, thread, m.ForumTopicEdited)
	case m.ForumTopicClosed != nil:
		return false, s.st.SetTopicClosed(ctx, m.Chat.ID, thread, true)
	case m.ForumTopicReopened != nil:
		return false, s.st.SetTopicClosed(ctx, m.Chat.ID, thread, false)
	case m.IsTopicMessage && m.ReplyToMessage != nil && m.ReplyToMessage.ForumTopicCreated != nil:
		return s.learn(ctx, m.Chat.ID, thread, m.ReplyToMessage.ForumTopicCreated)
	}
	return false, nil
}

// edit — тему (chatID, thread) правили: в учёт — что сменилось, прочее (цвет, закрытие) прежнее. renamed — имя
// сменилось (правка только эмодзи — нет); тогда и дверь места темы без встречи — с новым именем (followTopic, Ruling
// 22 шага 4а).
func (s *Service) edit(ctx context.Context, chatID, thread int64, e *botapi.ForumTopicEdited) (renamed bool,
	err error) {
	t, _, err := s.st.Topic(ctx, chatID, thread)
	if err != nil {
		return false, err
	}
	t.ChatID, t.ThreadID = chatID, thread
	if e.Name != "" && e.Name != t.Name {
		t.Name, renamed = e.Name, true
	}
	if e.IconCustomEmojiID != nil {
		t.IconCustomEmojiID = *e.IconCustomEmojiID
	}
	if err := s.upsertTopic(ctx, t); err != nil {
		return false, err
	}
	if !renamed {
		return false, nil
	}
	return true, s.followTopic(ctx, chatID, thread)
}

// learn — тема (chatID, thread) по сообщению о её создании c, что пришло в ответе обычного сообщения темы. Учитывает
// только тему, имени которой учёт не знает: её нет (создана до бота) или её закрыли раньше, чем бот узнал имя, — тогда
// пустые имя, цвет и эмодзи берутся из c, а закрытие остаётся. Имя в учёте есть — оно свежее записи о создании (тему
// могли переименовать), и запись ничего не меняет. Ответ идёт почти с каждым сообщением темы, поэтому учёт
// записывается, только если что-то узнал.
//
// Эмодзи, снятый правкой темы, имени которой учёт ещё не знал, запись о создании вернёт: такая правка (только эмодзи,
// и до того, как бот увидел тему) редка, а следующая правка эмодзи всё поправит. learned — имя узнано (записано);
// тогда и дверь места темы без встречи — с именем (followTopic).
func (s *Service) learn(ctx context.Context, chatID, thread int64, c *botapi.ForumTopicCreated) (learned bool,
	err error) {
	if c.Name == "" {
		return false, nil
	}
	t, _, err := s.st.Topic(ctx, chatID, thread)
	if err != nil || t.Name != "" {
		return false, err
	}
	t.ChatID, t.ThreadID, t.Name = chatID, thread, c.Name
	if t.IconColor == 0 {
		t.IconColor = c.IconColor
	}
	if t.IconCustomEmojiID == "" {
		t.IconCustomEmojiID = c.IconCustomEmojiID
	}
	if err := s.upsertTopic(ctx, t); err != nil {
		return false, err
	}
	return true, s.followTopic(ctx, chatID, thread)
}

// followTopic — учёт сменил или узнал имя темы (chatID, thread): дверь её места без встречи называет тему по имени
// (Ruling 22 шага 4а: учёт помнит, какое — door_topic), и Refresh правит её под новое. Дверь места со встречей
// называет встречу — её переименует retitle. Места нет, оно ушло или двери нет — ничего. Ошибка — только сбой учёта:
// отказ Telegram Refresh пишет в журнал сам.
func (s *Service) followTopic(ctx context.Context, chatID, thread int64) error {
	place, found, err := s.st.PlaceOf(ctx, chatID, thread)
	if err != nil || !found || place.Gone || place.Meeting != "" || place.DoorMessageID == 0 {
		return err
	}
	return s.Refresh(ctx, place.ID)
}

// TopicName — имя новой темы из присланного name: чистка, как у названия встречи (clean: невидимые и управляющие знаки
// уходят, пробелы — по одному, края обрезаны). ok false — после чистки пусто или длиннее topicNameMax знаков UTF-16:
// такую тему Telegram не заведёт.
func TopicName(name string) (string, bool) {
	name = clean(name)
	if name == "" || Clip(name, topicNameMax) != name {
		return "", false
	}
	return name, true
}

// newForumTopic — параметры createForumTopic: только имя (цвет и эмодзи значка Telegram выбирает сам).
type newForumTopic struct {
	ChatID int64  `json:"chat_id"`
	Name   string `json:"name"`
}

// NewTopic заводит в форуме chatID тему name (createForumTopic; имя — уже из TopicName) и учитывает её: тема (имя,
// цвет и эмодзи — из ответа Telegram) и её место. Двери у темы без встречи нет — её поставит встреча (Refresh).
// Событие о создании темы (forum_topic_created) придёт и опросу — оно запишет то же самое. Отказ Telegram — ошибка с
// *botapi.Error (учёт не тронут); сбой учёта — ошибка.
func (s *Service) NewTopic(ctx context.Context, chatID int64, name string) (store.Place, store.Topic, error) {
	var created botapi.ForumTopic
	if err := s.call(ctx, "createForumTopic", newForumTopic{ChatID: chatID, Name: name}, &created); err != nil {
		return store.Place{}, store.Topic{}, fmt.Errorf("новая тема: %w", err)
	}
	if created.MessageThreadID <= 0 {
		return store.Place{}, store.Topic{}, errors.New("новая тема: Telegram не дал номера темы")
	}
	t := store.Topic{ChatID: chatID, ThreadID: created.MessageThreadID, Name: created.Name,
		IconColor: created.IconColor, IconCustomEmojiID: created.IconCustomEmojiID}
	if t.Name == "" {
		t.Name = name
	}
	if err := s.upsertTopic(ctx, t); err != nil {
		return store.Place{}, store.Topic{}, err
	}
	place, _, err := s.st.EnsurePlace(ctx, chatID, t.ThreadID)
	if err != nil {
		return store.Place{}, store.Topic{}, err
	}
	return place, t, nil
}

// upsertTopic записывает тему t (store.UpsertTopic); у неё свой эмодзи — спрос его картинки (Pictures.Emoji): добыча
// — в фоне, а есть картинка — без Telegram.
func (s *Service) upsertTopic(ctx context.Context, t store.Topic) error {
	if err := s.st.UpsertTopic(ctx, t); err != nil {
		return err
	}
	if s.pictures != nil && t.IconCustomEmojiID != "" {
		s.pictures.Emoji(ctx, t.IconCustomEmojiID)
	}
	return nil
}
