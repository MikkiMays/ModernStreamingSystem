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

// Message — сообщение. From пуст у сообщений от имени беседы или канала; MessageThreadID — тема форума.
type Message struct {
	MessageID       int64  `json:"message_id"`
	Chat            Chat   `json:"chat"`
	From            *User  `json:"from,omitempty"`
	Text            string `json:"text,omitempty"`
	MessageThreadID int64  `json:"message_thread_id,omitempty"`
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
// бывает и у того, кого в беседе нет.
type ChatMember struct {
	Status   string `json:"status"`
	IsMember bool   `json:"is_member"`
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
