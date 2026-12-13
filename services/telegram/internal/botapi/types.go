package botapi

// Типы Bot API — только поля, которые служба читает или шлёт; прочие Telegram присылает, а encoding/json их
// пропускает. Имена полей JSON — как в Bot API (https://core.telegram.org/bots/api#available-types).
// Идентификаторы — int64: у бесед и людей они не помещаются в 32 бита.

// Update — одно обновление getUpdates. Опрос просит только эти три вида (`allowed_updates`).
type Update struct {
	UpdateID      int64              `json:"update_id"`
	Message       *Message           `json:"message,omitempty"`
	MyChatMember  *ChatMemberUpdated `json:"my_chat_member,omitempty"`
	CallbackQuery *CallbackQuery     `json:"callback_query,omitempty"`
}

// Message — сообщение. From пуст у сообщений в канал; у сообщений от имени беседы (анонимный админ) или канала —
// SenderChat, а From — служебный бот. Date — когда отправлено (Unix-секунды; шаг 4б: время доказательства привязки
// по `startgroup`). MessageThreadID — тема форума (IsTopicMessage — сообщение в теме, а не в General);
// EphemeralMessageID — номер эфемерного сообщения (команда `/cord` с is_ephemeral).
//
// Служебные поля беседы: NewChatMembers, LeftChatMember — кто вошёл и кто вышел (бывает и сам бот); MigrateToChatID
// — группа стала супергруппой с этим номером (приходит в старую группу), MigrateFromChatID — супергруппа сделана из
// группы с этим номером (приходит в новую); NewChatTitle, NewChatPhoto (размеры по возрастанию), DeleteChatPhoto —
// название и фото; ForumTopic* — темы форума. Номера бесед — больше 32 бит. ChatShared — в личке: человек выбрал
// беседу кнопкой request_chat (шаг 4б).
type Message struct {
	MessageID          int64              `json:"message_id"`
	Date               int64              `json:"date"`
	Chat               Chat               `json:"chat"`
	From               *User              `json:"from,omitempty"`
	SenderChat         *Chat              `json:"sender_chat,omitempty"`
	Text               string             `json:"text,omitempty"`
	MessageThreadID    int64              `json:"message_thread_id,omitempty"`
	IsTopicMessage     bool               `json:"is_topic_message,omitempty"`
	EphemeralMessageID int64              `json:"ephemeral_message_id,omitempty"`
	ReplyToMessage     *Message           `json:"reply_to_message,omitempty"`
	NewChatMembers     []User             `json:"new_chat_members,omitempty"`
	LeftChatMember     *User              `json:"left_chat_member,omitempty"`
	MigrateToChatID    int64              `json:"migrate_to_chat_id,omitempty"`
	MigrateFromChatID  int64              `json:"migrate_from_chat_id,omitempty"`
	NewChatTitle       string             `json:"new_chat_title,omitempty"`
	NewChatPhoto       []PhotoSize        `json:"new_chat_photo,omitempty"`
	DeleteChatPhoto    bool               `json:"delete_chat_photo,omitempty"`
	ForumTopicCreated  *ForumTopicCreated `json:"forum_topic_created,omitempty"`
	ForumTopicEdited   *ForumTopicEdited  `json:"forum_topic_edited,omitempty"`
	ForumTopicClosed   *struct{}          `json:"forum_topic_closed,omitempty"`
	ForumTopicReopened *struct{}          `json:"forum_topic_reopened,omitempty"`
	ChatShared         *ChatShared        `json:"chat_shared,omitempty"`
}

// ChatShared — беседу выбрали кнопкой request_chat: номер запроса (знаковое 32-битное по Bot API; здесь int64, чтобы
// чужое число не сорвало разбор всего обновления) и выбранная беседа. Название, ник и фото беседы, если их просили,
// служба не читает.
type ChatShared struct {
	RequestID int64 `json:"request_id"`
	ChatID    int64 `json:"chat_id"`
}

// PhotoSize — один размер картинки. Служба хранит только FileUniqueID — постоянный номер файла, по которому видно,
// что фото сменилось; сам файл не скачивается.
type PhotoSize struct {
	FileUniqueID string `json:"file_unique_id"`
}

// ForumTopicCreated — создана тема форума: имя, цвет значка (RGB), свой эмодзи значка (пусто — без него).
type ForumTopicCreated struct {
	Name              string `json:"name"`
	IconColor         int    `json:"icon_color"`
	IconCustomEmojiID string `json:"icon_custom_emoji_id,omitempty"`
}

// ForumTopic — тема, созданная createForumTopic: номер (message_thread_id), имя, цвет значка (RGB), свой эмодзи
// значка (пусто — без него).
type ForumTopic struct {
	MessageThreadID   int64  `json:"message_thread_id"`
	Name              string `json:"name"`
	IconColor         int    `json:"icon_color"`
	IconCustomEmojiID string `json:"icon_custom_emoji_id,omitempty"`
}

// ForumTopicEdited — тему правили: Name пусто — имя не меняли; IconCustomEmojiID nil — эмодзи не меняли, пустая
// строка — эмодзи сняли.
type ForumTopicEdited struct {
	Name              string  `json:"name,omitempty"`
	IconCustomEmojiID *string `json:"icon_custom_emoji_id,omitempty"`
}

// Chat — беседа: `private`, `group`, `supergroup` или `channel`; IsForum — супергруппа с темами.
type Chat struct {
	ID      int64  `json:"id"`
	Type    string `json:"type"`
	Title   string `json:"title,omitempty"`
	IsForum bool   `json:"is_forum,omitempty"`
}

// User — человек или бот.
type User struct {
	ID           int64  `json:"id"`
	IsBot        bool   `json:"is_bot"`
	FirstName    string `json:"first_name"`
	LastName     string `json:"last_name,omitempty"`
	Username     string `json:"username,omitempty"`
	LanguageCode string `json:"language_code,omitempty"`
}

// ChatMemberUpdated — сменилось положение бота в беседе (добавили, сделали админом, удалили); From — кто это сделал.
type ChatMemberUpdated struct {
	Chat          Chat       `json:"chat"`
	From          User       `json:"from"`
	OldChatMember ChatMember `json:"old_chat_member"`
	NewChatMember ChatMember `json:"new_chat_member"`
}

// ChatMember — участник беседы: статус (`creator`, `administrator`, `member`, `restricted`, `left`, `kicked`) и,
// у `restricted`, IsMember — в беседе ли он сейчас: ограничение в супергруппе переживает выход, и `restricted`
// бывает и у того, кого в беседе нет. CanPinMessages, CanManageTopics — права администратора (ChatMemberAdministrator):
// закреплять сообщения и вести темы. Те же поля есть у `restricted` (что ему разрешено), но правом бота служба
// считает только права администратора.
type ChatMember struct {
	Status          string `json:"status"`
	IsMember        bool   `json:"is_member"`
	CanPinMessages  bool   `json:"can_pin_messages"`
	CanManageTopics bool   `json:"can_manage_topics"`
}

// InChat — участник сейчас в беседе: создатель, админ, участник или ограниченный, но не вышедший (is_member).
func (m ChatMember) InChat() bool {
	switch m.Status {
	case "creator", "administrator", "member":
		return true
	case "restricted":
		return m.IsMember
	}
	return false
}

// CallbackQuery — нажатие кнопки с callback_data. Message пуст у кнопки сообщения inline-режима (тогда у нажатия
// только inline_message_id). Недоступное боту сообщение (удалено или иначе) приходит с Bot API 7.0 как
// InaccessibleMessage — только chat и message_id (date — 0): Message не пуст, остальные его поля пустые.
type CallbackQuery struct {
	ID      string   `json:"id"`
	From    User     `json:"from"`
	Message *Message `json:"message,omitempty"`
	Data    string   `json:"data,omitempty"`
}

// InlineKeyboardMarkup — кнопки под сообщением, по рядам.
type InlineKeyboardMarkup struct {
	InlineKeyboard [][]InlineKeyboardButton `json:"inline_keyboard"`
}

// InlineKeyboardButton — кнопка: ссылка, мини-приложение или callback_data — ровно одно из трёх. Style (цвет,
// например `primary`) и IconCustomEmojiID (свой эмодзи на кнопке) — Bot API 9.4; пустые не уходят вовсе.
type InlineKeyboardButton struct {
	Text              string      `json:"text"`
	URL               string      `json:"url,omitempty"`
	WebApp            *WebAppInfo `json:"web_app,omitempty"`
	CallbackData      string      `json:"callback_data,omitempty"`
	Style             string      `json:"style,omitempty"`
	IconCustomEmojiID string      `json:"icon_custom_emoji_id,omitempty"`
}

// WebAppInfo — адрес мини-приложения (https).
type WebAppInfo struct {
	URL string `json:"url"`
}

// KeyboardButton — кнопка клавиатуры. Служба шлёт только кнопку выбора беседы (request_chat) — в
// savePreparedKeyboardButton, для Mini App.
type KeyboardButton struct {
	Text        string                     `json:"text"`
	RequestChat *KeyboardButtonRequestChat `json:"request_chat,omitempty"`
}

// KeyboardButtonRequestChat — какую беседу предложить выбрать: номер запроса (вернётся в ChatShared), канал ли
// (обязательное поле — уходит и ложным), права человека и бота в ней (UserAdministratorRights — надмножество
// BotAdministratorRights) и просить ли название беседы.
type KeyboardButtonRequestChat struct {
	RequestID               int32                    `json:"request_id"`
	ChatIsChannel           bool                     `json:"chat_is_channel"`
	UserAdministratorRights *ChatAdministratorRights `json:"user_administrator_rights,omitempty"`
	BotAdministratorRights  *ChatAdministratorRights `json:"bot_administrator_rights,omitempty"`
	RequestTitle            bool                     `json:"request_title,omitempty"`
}

// ChatAdministratorRights — права администратора. Поля без omitempty Bot API требует всегда (уходят и ложными); права
// закрепа и тем необязательны — уходят, только когда заданы. Права каналов и прочие необязательные поля служба не
// просит.
type ChatAdministratorRights struct {
	IsAnonymous         bool `json:"is_anonymous"`
	CanManageChat       bool `json:"can_manage_chat"`
	CanDeleteMessages   bool `json:"can_delete_messages"`
	CanManageVideoChats bool `json:"can_manage_video_chats"`
	CanRestrictMembers  bool `json:"can_restrict_members"`
	CanPromoteMembers   bool `json:"can_promote_members"`
	CanChangeInfo       bool `json:"can_change_info"`
	CanInviteUsers      bool `json:"can_invite_users"`
	CanPostStories      bool `json:"can_post_stories"`
	CanEditStories      bool `json:"can_edit_stories"`
	CanDeleteStories    bool `json:"can_delete_stories"`
	CanPinMessages      bool `json:"can_pin_messages,omitempty"`
	CanManageTopics     bool `json:"can_manage_topics,omitempty"`
}

// PreparedKeyboardButton — ответ savePreparedKeyboardButton: номер кнопки, которую Mini App покажет человеку
// (requestChat).
type PreparedKeyboardButton struct {
	ID string `json:"id"`
}
