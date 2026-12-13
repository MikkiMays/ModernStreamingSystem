package places

// События бесед: бота добавили (Joined), удалили (Left), сменили его положение (Rights); сообщения групп и
// супергрупп (Observe) — переезд группы в супергруппу, название, фото, флаг тем, темы форума (topics.go). Беседа,
// которой нет в учёте (бот был в ней до шага 2), учитывается по первому сообщению того, кто вправе привести бота
// (проверяющий или TELEGRAM_PUBLIC — решает роутер). Из сообщения берутся только номера бесед, название, номер файла
// фото, флаг тем и сведения о темах (номер, имя, цвет и эмодзи значка, закрыта ли): текст и прочее содержимое не
// читаются и не хранятся.

import (
	"context"
	"errors"
	"fmt"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// chatParams — параметры методов, которым нужна только беседа (getChat).
type chatParams struct {
	ChatID int64 `json:"chat_id"`
}

// memberParams — параметры getChatMember.
type memberParams struct {
	ChatID int64 `json:"chat_id"`
	UserID int64 `json:"user_id"`
}

// chatInfo — ответ getChat (ChatFullInfo): только поля, что служба учитывает. Фото — постоянный номер файла большого
// размера (640×640): отпечаток, по которому видно, что фото сменилось; сам файл здесь не скачивается — картинку
// беседы добывает Pictures.
type chatInfo struct {
	Type    string `json:"type"`
	Title   string `json:"title"`
	IsForum bool   `json:"is_forum"`
	Photo   *struct {
		BigFileUniqueID string `json:"big_file_unique_id"`
	} `json:"photo"`
}

// Joined — бота добавили в беседу или канал (вправе ли добавивший — решил роутер): беседа `active` с правами бота,
// добавивший — в people, место всей беседы (тема 0) и его дверь на языке добавившего. Повтор события второй двери не
// ставит; бот вернулся после удаления — место прежнее, дверь новая, пауза двери из прошлой жизни забыта. Канал —
// только учёт, без места и двери. Беседа новая или вернулась — после двери отпечаток её фото и спрос картинки
// (learnPhoto).
func (s *Service) Joined(ctx context.Context, m *botapi.ChatMemberUpdated) error {
	stored, known, err := s.st.ChatByID(ctx, m.Chat.ID)
	if err != nil {
		return err
	}
	// Группа, что уже переехала в супергруппу: событие запоздало, её места живут на новом номере.
	if known && stored.Status == store.ChatMigrated {
		return nil
	}
	chat := withBot(merge(stored, m.Chat), m.NewChatMember)
	chat.Status = store.ChatActive
	if person(m.From) {
		err := s.st.UpsertPerson(ctx, store.Person{UserID: m.From.ID, FirstName: m.From.FirstName,
			LastName: m.From.LastName, Username: m.From.Username, LanguageCode: m.From.LanguageCode})
		if err != nil {
			return err
		}
		chat.AddedBy = m.From.ID
	}
	if err := s.save(ctx, stored, known, chat); err != nil {
		return err
	}
	settled := s.settle(ctx, chat, newMember)
	if known && stored.Status == store.ChatActive {
		return settled
	}
	return errors.Join(settled, s.learnPhoto(ctx, chat, known))
}

// learnPhoto — отпечаток фото беседы chat из Telegram (getChat), только при картинках (Show) и не у канала: бот в
// беседе впервые или вернулся (returned), а my_chat_member фото не несёт — без отпечатка картинки беседы не было бы до
// первой смены фото (new_chat_photo), а у вернувшейся остался бы отпечаток прошлой жизни. Отпечаток сменился — save
// спрашивает картинку с новым. Вернувшейся с тем же фото картинку спрашивает сам learnPhoto: уход бота её снял
// (store.MarkChatLeft), а save спрашивает только при смене. Зовётся после двери: она важнее, а время обработчика
// общее. Отказ Telegram — не ошибка события: в журнал вид беседы и код; ошибка — только учёта.
func (s *Service) learnPhoto(ctx context.Context, chat store.Chat, returned bool) error {
	if s.pictures == nil || chat.Type == "channel" {
		return nil
	}
	var info chatInfo
	if err := s.call(ctx, "getChat", chatParams{ChatID: chat.ID}, &info); err != nil {
		s.log.Warn("фото беседы не узнано", "chat_type", chat.Type, "code", refusalCode(err))
		return nil
	}
	learned := chat
	learned.PhotoFileUniqueID = ""
	if info.Photo != nil {
		learned.PhotoFileUniqueID = info.Photo.BigFileUniqueID
	}
	if returned && learned == chat {
		s.showChat(ctx, chat)
		return nil
	}
	return s.save(ctx, chat, true, learned)
}

// Left — бота удалили из беседы или он вышел: беседа `left`, все её места ушедшие, картинка беседы снята (по ключу
// отдаётся ещё store.MediaKeep). Беседы нет в учёте или она уже переехала — ничего (store.MarkChatLeft).
//
// Шаг 4б: привязки мест беседы сняты одной командой (`bot_removed`), затем каждая доведена (Unbound: встреча снова
// обычная, привязанная кодом — с прежним названием). Ядро недоступно — привязки сняты всё равно, доводка обрывается
// (флаги догонит сверка), ошибка — в ответ: опрос пишет её в журнал.
func (s *Service) Left(ctx context.Context, chatID int64) error {
	if err := s.st.MarkChatLeft(ctx, chatID); err != nil {
		return err
	}
	_, err := s.revokeGone(ctx, chatID)
	return err
}

// Rights — положение бота в беседе сменилось, а сам он в ней (повысили, разжаловали, ограничили): права бота — в
// учёт. Дверь есть, не закреплена, а закреплять теперь можно, — закреп; двери нет (не встала при добавлении) —
// дверь. Пауза двери после отказа прощается (прежний отказ мог уйти вместе с прежними правами), кроме паузы
// неопределённого исхода. Бот уже не в беседе — это выход (Left).
//
// Права меняет любой админ, а не тот, кто вправе привести бота (allowed — решает роутер по автору события, как для
// Observe), и бот, не сумевший выйти из беседы непроверяющего, не должен учесть её так. Поэтому беседа, которой нет в
// учёте, — ничего (она появится через Joined или сообщение проверяющего), а ушедшая (`left`: бота удалили, потом
// непроверяющий добавил снова, а leaveChat сорвался) оживает только от allowed — и её картинку спрашивают снова.
func (s *Service) Rights(ctx context.Context, m *botapi.ChatMemberUpdated, allowed bool) error {
	if !m.NewChatMember.InChat() {
		return s.Left(ctx, m.Chat.ID)
	}
	stored, known, err := s.st.ChatByID(ctx, m.Chat.ID)
	if err != nil {
		return err
	}
	if !known || stored.Status == store.ChatMigrated || (stored.Status == store.ChatLeft && !allowed) {
		return nil
	}
	chat := withBot(merge(stored, m.Chat), m.NewChatMember)
	// Положение бота из Telegram свежее учёта: события идут по порядку, и бот в беседе, даже если учёт считал, что
	// его удалили (вход пропал), — беседа снова `active`.
	chat.Status = store.ChatActive
	if err := s.save(ctx, stored, true, chat); err != nil {
		return err
	}
	if stored.Status == store.ChatLeft {
		// Беседа ожила: уход бота снял её картинку (store.MarkChatLeft), а фото в учёте прежнее — save её не спросит.
		s.showChat(ctx, chat)
	}
	return s.settle(ctx, chat, newRights)
}

// Observe — сообщение в группе или супергруппе; прочие беседы — мимо. allowed — автор сообщения вправе привести бота
// (проверяющий или TELEGRAM_PUBLIC; решает роутер — gate.Allowed): только по его сообщению учитывается беседа, которой
// нет в учёте. Иначе непроверяющий, добавив бота по ссылке startgroup, получил бы беседу с дверью: его `/start@бот`
// может прийти раньше my_chat_member, где роутер выводит бота.
//
//   - Переезд группы в супергруппу (migrate_to_chat_id приходит в старую группу, migrate_from_chat_id — в новую, в
//     любом порядке) — migrate; переезд беседы, которой нет в учёте, — тоже только от allowed.
//   - Беседы нет в учёте (бот был в ней до шага 2) и автор allowed — она учитывается по Telegram без добавившего:
//     место беседы и дверь на русском (языка добавившего нет).
//   - Название (new_chat_title и название беседы любого сообщения), фото (new_chat_photo — номер файла самого
//     большого размера; delete_chat_photo), флаг тем. Темы выключили — места тем ушедшие, General остаётся.
//   - Темы форума: создание, правка, закрытие, открытие, имя темы из ответа обычного сообщения в ней (topic) —
//     в учтённой беседе и в той, что учлась по этому сообщению.
//   - Встречи беседы называются как беседа или тема (Retitle): название беседы разошлось с учтённым — переименование
//     встреч всех её мест (BoundPlaces); учёт узнал или сменил имя темы — встречи этой темы. Ядро не ответило —
//     ошибка в ответ (опрос пишет её в журнал), учёт беседы и темы уже записан, а дверь всё равно сверяется: название
//     догонит первое открытие Cord в месте.
//   - Дверь, что не закрепилась (временный отказ Telegram), закрепляется снова; двери нет — ставится. После отказа —
//     не раньше паузы двери (pause.go): сообщения беседы идут часто, отказ на каждом не повторяется. Потерянную дверь
//     (её удалили в беседе) учёт не трогает.
//
// Беседа, что переехала или откуда бот ушёл, по сообщениям не оживает: это запоздалые события старой группы или
// сообщение об удалении самого бота, что пришло рядом с его выходом. Вернуть её может только my_chat_member.
//
// Служебное сообщение о входе или выходе самого бота (new_chat_members, left_chat_member) — мимо: учёт ведёт
// my_chat_member, где роутер проверяет, вправе ли добавивший. Сообщение может прийти раньше, и по нему неизвестная
// беседа учлась бы с дверью там, откуда бот сейчас уйдёт.
func (s *Service) Observe(ctx context.Context, m *botapi.Message, allowed bool) error {
	switch m.Chat.Type {
	case "group", "supergroup":
	default:
		return nil
	}
	if s.aboutBot(m) {
		return nil
	}
	// Переезд — раньше учёта новой беседы по сообщению: иначе новая беседа завелась бы со своим местом, и место
	// группы, переехав, стало бы ему двойником с другим номером.
	switch {
	case m.MigrateToChatID != 0:
		return s.migrate(ctx, m.Chat.ID, m.MigrateToChatID, allowed)
	case m.MigrateFromChatID != 0:
		if err := s.migrate(ctx, m.MigrateFromChatID, m.Chat.ID, allowed); err != nil {
			return err
		}
	}
	stored, known, err := s.st.ChatByID(ctx, m.Chat.ID)
	if err != nil {
		return err
	}
	if !known {
		if !allowed {
			return nil
		}
		return s.discover(ctx, m)
	}
	if stored.Status != store.ChatActive {
		return nil
	}
	chat := merge(stored, m.Chat)
	if m.NewChatTitle != "" {
		chat.Title = m.NewChatTitle
	}
	if n := len(m.NewChatPhoto); n > 0 {
		chat.PhotoFileUniqueID = m.NewChatPhoto[n-1].FileUniqueID
	}
	if m.DeleteChatPhoto {
		chat.PhotoFileUniqueID = ""
	}
	if err := s.save(ctx, stored, true, chat); err != nil {
		return err
	}
	// Тема — до двери: событие темы приходит один раз, и отказ Telegram в двери (опрос не повторяет обновление) не
	// должен его потерять.
	renamed, err := s.topic(ctx, m)
	if err != nil {
		return err
	}
	// Названия встреч — до двери: settle ставит новую дверь места беседы уже с новым названием, а не правит её
	// вторым вызовом.
	var thread int64
	if renamed {
		thread = m.MessageThreadID
	}
	retitled := s.retitle(ctx, chat, stored.Title, thread)
	return errors.Join(retitled, s.settle(ctx, chat, sameBot))
}

// aboutBot — сообщение о входе или выходе самого бота.
func (s *Service) aboutBot(m *botapi.Message) bool {
	if m.LeftChatMember != nil && m.LeftChatMember.ID == s.bot.ID {
		return true
	}
	for _, u := range m.NewChatMembers {
		if u.ID == s.bot.ID {
			return true
		}
	}
	return false
}

// migrate — группа from стала супергруппой to: беседа, места и темы — на новом номере с прежними номерами мест
// (store.MigrateChat, повтор безопасен). Супергруппа — новый чат со своей нумерацией сообщений: двери группы в ней
// нет, и место беседы получает новую дверь — один раз: второе событие пары застаёт группу уже `migrated` и дверь не
// трогает. Новой беседы нет в учёте (группы тоже не было: бот был в ней до шага 2) — она учитывается по Telegram, но
// только если автор события вправе привести бота (allowed); иначе переезд беседы, которой нет в учёте, — ничего.
//
// Группа ушедшая (`left`: бота удалили, а переезд всё же пришёл — выход из беседы непроверяющего сорвался) —
// MigrateChat заводит супергруппу тоже `left`, и она оживает, как в Rights, только от allowed: по Telegram (права
// бота в супергруппе — свежие, а не из прошлой жизни группы) и с новой дверью.
func (s *Service) migrate(ctx context.Context, from, to int64, allowed bool) error {
	old, oldKnown, err := s.st.ChatByID(ctx, from)
	if err != nil {
		return err
	}
	_, newKnown, err := s.st.ChatByID(ctx, to)
	if err != nil {
		return err
	}
	if !oldKnown && !newKnown && !allowed {
		return nil
	}
	// Первое событие пары, группа в учёте, новой беседы нет — место группы переедет с дверью группы. Дверь забывается
	// до переезда: сорвись переезд или запись — повтор начнёт заново, а номер сообщения группы не останется на месте в
	// супергруппе, где закреп по нему взял бы чужое сообщение с тем же номером. Новая беседа уже есть (её событие
	// успело завести её) — у неё своё место со своей дверью, и MigrateChat оставляет его.
	if oldKnown && old.Status == store.ChatActive && !newKnown {
		if err := s.forgetDoor(ctx, from); err != nil {
			return err
		}
	}
	if err := s.st.MigrateChat(ctx, from, to); err != nil {
		return err
	}
	chat, known, err := s.st.ChatByID(ctx, to)
	if err != nil {
		return err
	}
	if !known || (chat.Status == store.ChatLeft && allowed) {
		fresh, present, err := s.fetch(ctx, to)
		if err != nil || !present {
			return err
		}
		// Добавивший — из учёта: Telegram его не знает, а дверь — на его языке.
		fresh.AddedBy = chat.AddedBy
		if err := s.st.UpsertChat(ctx, fresh); err != nil {
			return err
		}
		chat = fresh
	}
	if chat.Status != store.ChatActive {
		return nil
	}
	// Картинка беседы — у нового номера: фото группы переехало с ней (MigrateChat) или пришло из getChat.
	s.showChat(ctx, chat)
	return s.settle(ctx, chat, sameBot)
}

// forgetDoor стирает из учёта дверь места всей беседы chatID (тема 0) — и потерянную тоже, и паузу двери: в
// супергруппе дверь ставится заново. Места нет — оно заводится без двери.
func (s *Service) forgetDoor(ctx context.Context, chatID int64) error {
	place, _, err := s.st.EnsurePlace(ctx, chatID, 0)
	if err != nil {
		return err
	}
	s.paused.reset(place.ID)
	if place.DoorMessageID == 0 && !place.DoorLost {
		return nil
	}
	return s.st.SetDoor(ctx, place.ID, store.Door{})
}

// discover учитывает беседу сообщения m, которой нет в учёте, по Telegram (fetch): без добавившего, тема сообщения
// (topic), место беседы и дверь. Бота в беседе уже нет — беседа не заводится.
func (s *Service) discover(ctx context.Context, m *botapi.Message) error {
	chat, present, err := s.fetch(ctx, m.Chat.ID)
	if err != nil || !present {
		return err
	}
	if err := s.save(ctx, store.Chat{}, false, chat); err != nil {
		return err
	}
	// Беседа новая — встреч у её мест нет, и переименовывать нечего.
	if _, err := s.topic(ctx, m); err != nil {
		return err
	}
	return s.settle(ctx, chat, sameBot)
}

// fetch — беседа chatID из Telegram, `active`: getChat (вид, название, темы, фото) и положение бота в ней
// (getChatMember по номеру бота из getMe). false — бота в беседе нет.
func (s *Service) fetch(ctx context.Context, chatID int64) (store.Chat, bool, error) {
	var info chatInfo
	if err := s.call(ctx, "getChat", chatParams{ChatID: chatID}, &info); err != nil {
		return store.Chat{}, false, fmt.Errorf("беседа: %w", err)
	}
	var member botapi.ChatMember
	if err := s.call(ctx, "getChatMember", memberParams{ChatID: chatID, UserID: s.bot.ID}, &member); err != nil {
		return store.Chat{}, false, fmt.Errorf("беседа: %w", err)
	}
	if !member.InChat() {
		return store.Chat{}, false, nil
	}
	chat := store.Chat{ID: chatID, Type: info.Type, Title: info.Title, IsForum: info.IsForum,
		Status: store.ChatActive}
	if info.Photo != nil {
		chat.PhotoFileUniqueID = info.Photo.BigFileUniqueID
	}
	return withBot(chat, member), true, nil
}

// save записывает беседу chat, если она изменилась против учтённой stored (known — была в учёте): сообщения беседы
// идут часто, а меняют её редко. Беседа новая или сменилось её фото — спрос картинки беседы (showChat). Темы
// выключили — места тем ушедшие, их привязки сняты (`place_gone`) и доведены, как при уходе бота (revokeGone); доводка
// не удалась (ядро недоступно) — только в журнал: учёт и дверь беседы событие доводит всё равно, а флаги догонит
// сверка.
func (s *Service) save(ctx context.Context, stored store.Chat, known bool, chat store.Chat) error {
	if known && chat == stored {
		return nil
	}
	if err := s.st.UpsertChat(ctx, chat); err != nil {
		return err
	}
	if !known || chat.PhotoFileUniqueID != stored.PhotoFileUniqueID {
		s.showChat(ctx, chat)
	}
	if known && stored.IsForum && !chat.IsForum {
		if err := s.st.MarkTopicPlacesGone(ctx, chat.ID); err != nil {
			return err
		}
		revoked, err := s.st.RevokeGoneBindings(ctx, chat.ID)
		if err != nil {
			return err
		}
		if err := s.unboundAll(ctx, revoked); err != nil {
			s.log.Warn("места тем ушли, а отвязка их встреч не доведена", "chat_type", chat.Type,
				"error", err.Error())
		}
	}
	return nil
}

// showChat — спрос картинки беседы chat (Pictures.Chat): добыча — в фоне, событие её не ждёт. Без картинок и у
// канала (места у него нет) — ничего.
func (s *Service) showChat(ctx context.Context, chat store.Chat) {
	if s.pictures != nil && chat.Type != "channel" {
		s.pictures.Chat(ctx, chat)
	}
}

// news — что событие сказало о положении бота в беседе: от этого зависит, ждать ли паузы двери (pause.go).
type news int

const (
	// sameBot — сообщение беседы, переезд, учёт по сообщению: положение бота прежнее, пауза соблюдается.
	sameBot news = iota
	// newRights — права бота сменились (Rights): пауза отказа прощается, неопределённого исхода — нет.
	newRights
	// newMember — бота добавили (Joined): прошлая жизнь беседы забыта, и пауза её двери тоже.
	newMember
)

// settle — место всей беседы chat (тема 0) и его дверь: место заводится или оживает (EnsurePlace — ожившее без
// прежней двери); двери нет — она ставится на языке добавившего; дверь называет не ту встречу (привязку сменили, а
// правка не прошла) — правка текста (retext); дверь есть, но не закреплена, а закреплять можно, — закреп (повтор после
// временного отказа Telegram). Канал — без места и двери: дверь там говорила бы от имени канала всем подписчикам и
// требует права публикации (шаг позже).
//
// Попытки двери — не чаще паузы после отказа (pause.go; event — прощает ли событие паузу). Дверь потеряна (удалили в
// беседе) — ни вызовов, ни новой двери: её вернёт «Вернуть кнопку» шага 4, а ожившее место и переезд снимают
// отметку.
//
// Места тем — не здесь: дверь темы с встречей ставит Refresh (создание встречи, вход), раздел «Темы» — шаг 4.
//
// «Двери нет — ставится» однократно лишь при последовательной обработке: опрос один и отдаёт обновления по одному
// (см. Service). Шаг 4б: дверь места беседы ставит и «Вернуть кнопку» (Restore, API Mini App) — одновременно с
// опросом, поэтому дверь здесь ведётся под тем же замком места (posting), и место перечитывается под ним: дверь, что
// встала тем временем, второй не ставится, и прежняя (её Restore удаляет) не записывается поверх новой.
func (s *Service) settle(ctx context.Context, chat store.Chat, event news) error {
	if chat.Type == "channel" {
		return nil
	}
	ensured, _, err := s.st.EnsurePlace(ctx, chat.ID, 0)
	if err != nil {
		return err
	}
	unlock, err := s.posting.lock(ctx, ensured.ID)
	if err != nil {
		return fmt.Errorf("дверь: %w", err)
	}
	defer unlock()
	place, found, err := s.st.PlaceByID(ctx, ensured.ID)
	if err != nil || !found {
		return err
	}
	if place.DoorLost {
		return nil
	}
	switch event {
	case newMember:
		s.paused.reset(place.ID)
	case newRights:
		s.paused.forgive(place.ID)
	}
	if !s.paused.ready(place.ID, s.now()) {
		return nil
	}
	if place.DoorMessageID != 0 {
		// Дверь называет не ту встречу (правка из API Mini App не прошла или была в паузе) — сначала текст.
		if place.DoorTitle != place.Meeting {
			if err := s.retext(ctx, chat, place); err != nil {
				return err
			}
			if place, found, err = s.st.PlaceByID(ctx, place.ID); err != nil || !found ||
				!s.paused.ready(place.ID, s.now()) {
				return err
			}
		}
		return s.pinDoor(ctx, chat, place)
	}
	language, err := s.language(ctx, chat.AddedBy)
	if err != nil {
		return err
	}
	return s.postDoor(ctx, chat, place, language)
}

// ChatPlace — номер места всей беседы chatID (тема 0): роутер привязывает к нему встречу по ссылке startgroup
// (`/start@бот k…`), а команда могла прийти раньше my_chat_member — места тогда ещё нет, и оно заводится
// (EnsurePlace, Ruling 27). Ушедшее место не оживает: его номер возвращается как есть, и привязка ответит, что места
// нет (беседа не та). Ошибка — только сбой учёта.
func (s *Service) ChatPlace(ctx context.Context, chatID int64) (string, error) {
	place, found, err := s.st.PlaceOf(ctx, chatID, 0)
	if err != nil {
		return "", err
	}
	if !found {
		if place, _, err = s.st.EnsurePlace(ctx, chatID, 0); err != nil {
			return "", err
		}
	}
	return place.ID, nil
}

// language — язык двери: language_code добавившего бота; добавивший неизвестен (0 или нет в people) — пусто, и
// дверь на русском (doorTextsFor).
func (s *Service) language(ctx context.Context, userID int64) (string, error) {
	if userID == 0 {
		return "", nil
	}
	p, _, err := s.st.Person(ctx, userID)
	return p.LanguageCode, err
}

// merge — учтённая беседа stored с полями из Telegram c: номер, вид, название (пустое не стирает прежнее), флаг тем.
// Права бота, фото, добавивший и состояние — прежние.
func merge(stored store.Chat, c botapi.Chat) store.Chat {
	chat := stored
	chat.ID, chat.Type, chat.IsForum = c.ID, c.Type, c.IsForum
	if c.Title != "" {
		chat.Title = c.Title
	}
	return chat
}

// withBot — беседа chat с положением бота member: статус и права. Права закрепа и тем — только у администратора
// (ChatMemberAdministrator): у ограниченного те же поля значат, что ему позволено как участнику, а закреп в беседе
// Telegram примет только от админа.
func withBot(chat store.Chat, member botapi.ChatMember) store.Chat {
	admin := member.Status == "administrator"
	chat.BotStatus = member.Status
	chat.CanPin = admin && member.CanPinMessages
	chat.CanManageTopics = admin && member.CanManageTopics
	return chat
}

// person — u — человек, которого учитывать добавившим: не бот (вместо анонимного админа Telegram подставляет
// служебного бота).
func person(u botapi.User) bool {
	return u.ID > 0 && !u.IsBot
}
