# Telegram, шаг 2: беседы, места, двери, `/cord`, темы, набор эмодзи — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** бот ведёт учёт бесед и тем, в каждой беседе ставит закреплённую «дверь» с кнопкой «Открыть Cord» и иконкой
Cord, отвечает на невидимую `/cord` дверью своего места, переживает переезд группы в супергруппу и удаление бота.

**Architecture:** в службе `services/telegram` (шаг 1) — новая миграция `0002` (люди, беседы, места, темы), пакет
`internal/places` (учёт бесед, мест, тем; двери; `/cord`) и пакет `internal/emoji` (набор кастомных эмодзи). Роутер шага
1 после проверки проверяющих передаёт события в `places`. Встреч ещё нет: дверь открывает Mini App, который до шага 3
показывает экран «скоро».

**Tech Stack:** Go 1.26, pgx/v5, свой клиент Bot API (`internal/botapi`), Bot API 10.5.

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-online-design.md` (§5, §7.1, §7.6, §7.7, §7.10, §8, §13 шаг 2).

## Global Constraints

- Всё из Global Constraints шага 1 (`docs/superpowers/plans/2026-12-08-telegram-step1-service.md`): по-русски, автор
  коммитов Claude + строка `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, секреты и номера людей не в
  журнале и не в репозитории, применённые миграции не править, Go — образом
  `golang:1.26-bookworm@sha256:9fdc884aacc3bec89b20ffc69f4bb369c78210e3e4f600387b5128b12c199f81`, тесты базы — с
  `TELEGRAM_TEST_DATABASE_URL` (`services/telegram/test-db.sh`).
- Содержимое сообщений бесед **не хранится никогда**: только номера бесед и тем, названия бесед и тем, эмодзи и цвет
  темы, права бота, кто добавил бота (id, имя, @username, язык).
- Номер места — `p` + 22 знака base64url (16 случайных байт `crypto/rand`); не меняется ни при переезде группы, ни при
  повторном добавлении бота.
- Ссылка двери — `https://t.me/<имя бота>?startapp=<номер места>&mode=fullscreen`; имя бота — из `getMe` при запуске.
- Каналы в этом шаге только учитываются (без двери): дверь в канале требует права публикации — шаг позже.
- Новая переменная: `TELEGRAM_OWNER_ID` (владелец набора эмодзи, в `.local/telegram-online.env`; пусто — набора нет,
  кнопки без иконки).
- Ошибки обработчиков — без текста сообщений, имён, названий (их пишет опрос в журнал).

## Review Focus

1. **Пачка событий одной беседы** (добавление + `/start cord` из ссылки `startgroup` + первые сообщения): ровно одно
   место на `(беседа, тема)` и ровно одна дверь — тест в задаче 4 (`TestJoinTwiceOneDoor`).
2. **Бота добавили без права закрепа, потом повысили**: дверь с подсказкой, без закрепа; после повышения — закреплена
   один раз — тест в задаче 4 (`TestPinWhenPromoted`).
3. **Бота удалили и добавили снова**: место то же (номер прежний), дверь новая — тест в задаче 4
   (`TestRejoinRevivesPlace`).
4. **`/cord` от анонимного админа или старого клиента без `ephemeral_message_id`**: ответ всё равно приходит (обычным
   ответом в ту же тему, если эфемерный отклонён) — тест в задаче 5 (`TestCordFallsBackToPlainReply`).
5. **Перезапуск службы при готовом наборе эмодзи**: набор не создаётся второй раз, номера читаются по порядку — тест в
   задаче 2 (`TestEnsureReadsExistingSet`).

---

### Task 1: Схема 0002 и учёт в store

**Files:**
- Create: `services/telegram/internal/store/migrations/0002_places.sql`, `services/telegram/internal/store/places.go`,
  `services/telegram/internal/store/places_test.go`

**Interfaces:**
- Produces (package `store`):
  - `type Person struct{ UserID int64; FirstName, LastName, Username, LanguageCode string }`
  - `type Chat struct{ ID int64; Type, Title string; IsForum bool; Status, BotStatus string; CanPin, CanManageTopics bool; PhotoFileUniqueID string; AddedBy int64 }` — `Status`: `active` | `left` | `migrated`; `AddedBy` 0 — неизвестно.
  - `type Place struct{ ID string; ChatID, ThreadID int64; DoorMessageID int64; DoorPinned, Gone bool }`
  - `type Topic struct{ ChatID, ThreadID int64; Name string; IconColor int; IconCustomEmojiID string; Closed bool }`
  - `(*Store).UpsertPerson(ctx, Person) error`
  - `(*Store).UpsertChat(ctx, Chat) error` — вставка или обновление всех полей, кроме `AddedBy` (меняется, только если
    передан ненулевой), `Status` ставится как передан; `left_at` сбрасывается при `active`.
  - `(*Store).ChatByID(ctx, id int64) (Chat, bool, error)`
  - `(*Store).MarkChatLeft(ctx, id int64) error` — `status=left`, `left_at=now()`, у мест беседы `gone_at=now()`.
  - `(*Store).MigrateChat(ctx, from, to int64) error` — идемпотентно: новая строка беседы (копия полей, `active`),
    старая — `migrated`, `migrated_to=to`; места и темы переезжают на `to` (номера мест прежние).
  - `(*Store).EnsurePlace(ctx, chatID, threadID int64) (Place, bool, error)` — `bool` = создано сейчас; ушедшее место
    оживляется (`gone_at=NULL`, тот же номер); гонка двух вызовов даёт одно место (уникальность `(chat_id, thread_id)`).
  - `(*Store).PlaceByID(ctx, id string) (Place, bool, error)`
  - `(*Store).SetDoor(ctx, placeID string, messageID int64, pinned bool) error`
  - `(*Store).UpsertTopic(ctx, Topic) error`; `(*Store).SetTopicClosed(ctx, chatID, threadID int64, closed bool) error`;
    `(*Store).Topic(ctx, chatID, threadID int64) (Topic, bool, error)`
- `0002_places.sql` — таблицы `people`, `chats`, `places` (`UNIQUE (chat_id, thread_id)`), `topics` (PK `(chat_id,
  thread_id)`), времена `timestamptz`, без внешних ключей между `places`/`topics` и `chats` (переезд меняет `chat_id`).

- [ ] **Step 1: Тесты** (с базой): `TestPlaceIDShape` (`^p[A-Za-z0-9_-]{22}$`); `TestEnsurePlaceOnce` (два вызова — один
  номер, первый `true`, второй `false`); `TestEnsurePlaceRace` (10 горутин — один номер, ошибок нет);
  `TestChatLeftAndRejoin` (`MarkChatLeft` → место `Gone`; `UpsertChat(active)` + `EnsurePlace` → тот же номер, не `Gone`);
  `TestMigrateChatMovesPlaces` (место и тема `-100`→`-200`, номер места прежний, старая беседа `migrated`; повторный
  вызов — без ошибок и без дублей); `TestUpsertChatKeepsAdder` (повторный `UpsertChat` с `AddedBy:0` не стирает
  добавившего); `TestTopicRoundTrip`; `TestTwoMigratorsAtOnce` проходит с двумя миграциями.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS (полный набор с базой и без неё — без базы SKIP).
- [ ] **Step 5: Commit** — «Telegram: учёт людей, бесед, мест и тем (миграция 0002)».

### Task 2: Набор эмодзи Cord и команда `/cord` в оформлении

**Files:**
- Create: `services/telegram/internal/emoji/emoji.go`, `emoji_test.go`, `services/telegram/internal/emoji/assets/*.png`
  (8 файлов из `/opt/assets/emoji/`: `cord`, `live`, `new`, `game`, `cinema`, `guest`, `music`, `topic`; 100×100)
- Modify: `services/telegram/internal/config/config.go` (+`OwnerID int64` из `TELEGRAM_OWNER_ID`, пусто → 0; не число →
  ошибка с именем переменной), `services/telegram/internal/profile/profile.go` (`Desired`), `services/telegram/main.go`
  (`getMe` при запуске — имя бота; `emoji.Ensure` в своей горутине с повтором через час, как `decorate`; без
  `OwnerID` — запись в журнал «набор эмодзи не настроен» и выход из горутины)

**Interfaces:**
- Produces: `emoji.Names = []string{"cord","live","new","game","cinema","guest","music","topic"}`;
  `emoji.Ensure(ctx, api *botapi.Client, st *store.Store, ownerID int64, botUsername string) (map[string]string, error)`
  — набор `cord_by_<имя бота>`: `getStickerSet` → есть: номера `custom_emoji_id` по порядку `Names` (недостающие —
  `addStickerToSet`); нет (отказ 400) → `createNewStickerSet` multipart: `user_id`, `name`, `title`=`Cord`,
  `sticker_type`=`custom_emoji`, `needs_repainting`=`false`, `stickers` — JSON `[{sticker:"attach://<имя>",
  format:"static", emoji_list:[…]}]`, файлы `<имя>`; затем `getStickerSet`. Итог — в `bot_state['emoji']`.
  `emoji_list`: cord `🎥`, live `🔴`, new `➕`, game `🎲`, cinema `🎬`, guest `🎫`, music `🎵`, topic `#️⃣`.
  `emoji.IDs(ctx, st *store.Store) (map[string]string, error)` — из `bot_state['emoji']` (нет — пустой словарь).
- `profile.Desired(miniAppURL string)` — вместо двух `deleteMyCommands`: `setMyCommands {commands:[{command:"cord",
  description:"Open Cord for this chat", is_ephemeral:true}]}` и `setMyCommands {commands:[{command:"cord",
  description:"Открыть Cord этой беседы", is_ephemeral:true}], language_code:"ru"}`; ключи отметок — `setMyCommands`,
  `setMyCommands:ru` (отметки снятых `deleteMyCommands` забываются — это уже умеет `Apply`).

- [ ] **Step 1: Тесты** (фальшивый Bot API + база): `TestEnsureCreatesSet` (нет набора → один `createNewStickerSet` с 8
  файлами, `sticker_type=custom_emoji`, `needs_repainting=false`, затем словарь 8 номеров в `bot_state`);
  `TestEnsureReadsExistingSet` (набор есть → ни одного `create`, номера по порядку); `TestEnsureAddsMissing` (в наборе 6
  → `addStickerToSet` для двух недостающих); `TestAssetsAre100px` (все 8 PNG 100×100); `TestCommandsAreEphemeral`
  (`Desired` содержит оба `setMyCommands` с `is_ephemeral:true` и точными описаниями, `deleteMyCommands` нет);
  `TestOwnerIDParsing` в config.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Telegram: набор эмодзи Cord и
  эфемерная команда /cord».

### Task 3: Служба мест и двери

**Files:**
- Create: `services/telegram/internal/places/places.go` (служба), `services/telegram/internal/places/doors.go`, `doors_test.go`

**Interfaces:**
- Consumes: store из задачи 1, `emoji.IDs` из задачи 2.
- Produces: `places.New(api *botapi.Client, st *store.Store, botUsername string, log *slog.Logger) *places.Service`;
  `places.StartURL(botUsername, placeID string) string`; `places.DoorText(lang, topicName string, canPin bool)
  string`; `places.DoorButton(lang, startURL, iconID string) botapi.InlineKeyboardButton`;
  `(*Service).postDoor(ctx, chat store.Chat, place store.Place, lang string) error` (тема ≠ 0 → `message_thread_id`;
  `CanPin` → `pinChatMessage {disable_notification:true}`; `SetDoor`); `(*Service).pinDoor(ctx, chat, place) error`.
  `(*Service).BotUsername() string` (Ruling 2: роутер берёт имя бота отсюда).
- Язык: `ru`, `uk`, `be`, `kk` по основному подтегу → русский, иначе английский (как роутер); неизвестно → русский.
- Тексты (точно):
  - RU беседа: «Cord — встречи, игры и кино этой беседы прямо в Telegram. Кнопка ниже открывает Cord на весь экран.»
  - RU тема: «Cord — встречи, игры и кино темы «{name}» прямо в Telegram. Кнопка ниже открывает Cord на весь экран.»
  - EN беседа: “Cord — meetings, games and movies for this chat right in Telegram. The button below opens Cord full
    screen.”
  - EN тема: “Cord — meetings, games and movies for the “{name}” topic right in Telegram. The button below opens Cord
    full screen.”
  - Без права закрепа — добавить RU «\n\nЧтобы кнопка всегда была под рукой, сделайте бота администратором с правом
    закреплять сообщения.» / EN “\n\nTo keep the button at hand, make the bot an admin allowed to pin messages.”
  - Кнопка: «Открыть Cord» / “Open Cord”, `style: primary`, `icon_custom_emoji_id` = `emoji.IDs()["cord"]`, если есть.
- Закреп пытаемся, только если бот — администратор с `can_pin_messages`; отказ закрепа — дверь остаётся без закрепа.

- [ ] **Step 1: Тесты**: `TestDoorTextsExact` (4 текста и подсказки посимвольно); `TestDoorButtonExactJSON`
  (`{"text":"Открыть Cord","url":"https://t.me/cord_online_bot?startapp=pX…&mode=fullscreen","style":"primary",
  "icon_custom_emoji_id":"123"}`; без номера эмодзи — без поля); `TestDoorPinnedWhenAllowed`;
  `TestDoorHintWithoutPinRight`; `TestPinRefusedKeepsDoor`;
  `TestForumDoorInGeneral` (у форума дверь `(чат,0)` без `message_thread_id`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Telegram: двери бесед».

### Task 4: Учёт бесед из обновлений

**Files:**
- Create: `services/telegram/internal/places/chats.go` (события бесед), `services/telegram/internal/places/chats_test.go`
- Modify: `services/telegram/internal/botapi/types.go` — поля: `Message{MigrateToChatID, MigrateFromChatID int64;
  NewChatTitle string; NewChatPhoto []PhotoSize; ForumTopicCreated *ForumTopicCreated; ForumTopicEdited
  *ForumTopicEdited; ForumTopicClosed, ForumTopicReopened *struct{}; IsTopicMessage bool; ReplyToMessage *Message;
  EphemeralMessageID int64; SenderChat *Chat}`, `ChatMember{CanPinMessages, CanManageTopics bool}`,
  `PhotoSize{FileUniqueID string}`, `ForumTopicCreated{Name string; IconColor int; IconCustomEmojiID string}`,
  `ForumTopicEdited{Name string; IconCustomEmojiID *string}` (JSON — имена Bot API)
- Modify: `services/telegram/internal/router/router.go` (+параметр `places *places.Service` в `New`, вызовы ниже),
  `services/telegram/main.go`

**Interfaces:**
- Consumes: служба и двери из задачи 3 (`postDoor`, `pinDoor`), store из задачи 1.
- Produces: `(*Service).Joined(ctx, m *botapi.ChatMemberUpdated) error` (беседа `active`, добавивший — в `people`, место
  `(чат,0)`, `postDoor` на языке добавившего); `(*Service).Left(ctx, chatID int64) error`; `(*Service).Rights(ctx, m
  *botapi.ChatMemberUpdated) error` (права бота; появилось право закрепа и дверь не закреплена → `pinDoor`); `(*Service).Observe(ctx, m *botapi.Message) error` (переезд, название, фото —
  только `file_unique_id`, флаг форума — форум выключили → места тем (`thread_id ≠ 0`) `gone`; темы — задача 6; неизвестная беседа — `getChat`, учёт без добавившего, место
  `(чат,0)` и дверь, если двери ещё нет).
- Роутер: `membership` — после проверки проверяющих: вход разрешён → `Joined`; бот вышел/исключён → `Left`; прочие
  смены положения бота в группе → `Rights`. `message` в группе/супергруппе → `Observe`, затем `/cord` (задача 5).
  Канал: `Joined` учитывает беседу без двери.

- [ ] **Step 1: Тесты** (фальшивый Bot API + база): `TestJoinRegistersChatAndAdder`; `TestJoinTwiceOneDoor` (два
  `Joined` подряд и `Observe` с `/start cord` → одно место, один `sendMessage` двери); `TestLeftMarksPlacesGone`;
  `TestRejoinRevivesPlace` (номер места прежний, дверь отправлена заново); `TestMigrationMovesEverything`
  (`migrate_to_chat_id` в старой группе и `migrate_from_chat_id` в новой, в любом порядке → одна беседа `active` с новым
  id, место с прежним номером); `TestTitleAndForumUpdated`; `TestForumTurnedOffHidesTopicPlaces`; `TestPinWhenPromoted` (дверь без закрепа →
  `Rights` с `can_pin_messages:true` → один `pinChatMessage`, `door_pinned`; второе повышение — без вызовов); `TestUnknownChatRegisteredLazily` (`getChat` + дверь);
  `TestChannelWithoutDoor`; `TestNoMessageContentStored` (после обработки сообщений с текстом в базе нет их текста —
  проверка по всем текстовым колонкам схемы `telegram`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Telegram: учёт
  бесед — добавление, выход, права, переезд, название».

### Task 5: Невидимая `/cord`

**Files:**
- Create: `services/telegram/internal/places/cord.go`, `cord_test.go`
- Modify: `services/telegram/internal/router/router.go` (распознать `/cord`, `/cord@<имя бота>` в группе/супергруппе →
  `places.Cord`; в личке `/cord` — как `/start`)

**Interfaces:**
- Produces: `(*Service).Cord(ctx, m *botapi.Message) error` — место `(чат, тема)`: тема = `m.MessageThreadID`, если
  `m.IsTopicMessage`, иначе 0; `EnsurePlace`; ответ — дверь этого места (текст двери без подсказки, имя темы из учёта
  тем) **эфемерно**: `sendMessage {chat_id, message_thread_id?, text, reply_markup, ephemeral_message_parameters:
  {receiver_user_id: m.From.ID}, reply_parameters: {ephemeral_message_id: m.EphemeralMessageID}?}` (без
  `ephemeral_message_id` — поле `reply_parameters` не ставить); отказ Telegram 400 или отправитель не человек
  (`From == nil`, `From.IsBot` — анонимный админ) → обычный ответ в ту же тему с той же кнопкой.
- Ограничение: ответ на эфемерную команду — в пределах 15 с (Bot API); обработчику опроса дано 10 с.

- [ ] **Step 1: Тесты**: `TestCordEphemeralInTopic` (поля запроса точно, тема — из `message_thread_id`);
  `TestCordInGeneralUsesPlaceZero`; `TestCordFallsBackToPlainReply` (400 на эфемерный → обычный `sendMessage` в ту же
  тему); `TestCordFromAnonymousAdmin` (сразу обычный); `TestCordCreatesUnknownTopicPlace`; `TestCordInPrivateIsStart`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Telegram: невидимая /cord
  отвечает дверью своего места».

### Task 6: Темы форума и приветствие с «Добавить в беседу»

**Files:**
- Create: `services/telegram/internal/places/topics.go`, `topics_test.go`
- Modify: `services/telegram/internal/router/router.go` (приветствие в личке — вторая кнопка), `router_test.go`

**Interfaces:**
- `Observe` учитывает темы: `forum_topic_created` (номер темы — `m.MessageThreadID`; имя, цвет, эмодзи),
  `forum_topic_edited` (имя, если не пусто; эмодзи, если поле есть, — пустая строка = снят), `forum_topic_closed` /
  `forum_topic_reopened`; обычное сообщение в теме (`IsTopicMessage`) с `ReplyToMessage.ForumTopicCreated` — имя темы
  из него. Содержимое сообщений не хранится.
- Приветствие в личке (разрешённым): вторая строка кнопок `{text:"Добавить Cord в беседу" / "Add Cord to a group",
  url:"https://t.me/<имя бота>?startgroup=cord&admin=pin_messages+manage_topics+manage_chat"}`; `/start cord` в группе
  (пришёл из этой ссылки) — без ответа (дверь ставит `Joined`).

- [ ] **Step 1: Тесты**: `TestTopicCreated`, `TestTopicEditedNameAndIcon`, `TestTopicIconRemoved`,
  `TestTopicClosedReopened`, `TestTopicLearnedFromReply`, `TestTopicMessageTextNotStored`; в роутере
  `TestStartForTesterHasAddToGroupButton` (вторая строка точно), `TestStartCordInGroupIsSilent`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Telegram: темы форума и кнопка
  «Добавить Cord в беседу»».

### Task 7: Выкатка и живая проверка (контроллер)

- [ ] `.local/telegram-online.env` — `TELEGRAM_OWNER_ID=<Telegram id владельца>` (вне репозитория).
- [ ] `README` службы и `backlog/journal/2026-12-08-telegram-step2.md` (без SHA и номеров людей); `OWNER-ACTIONS.md`
  — ничего нового, если не всплывёт.
- [ ] Финальная проверка ветки → слияние перемоткой → `backlog/active-meetings.sh` → `backlog/bin/deploy.sh telegram`.
- [ ] Живьём: журнал «набор эмодзи готов», `bot_state['emoji']` — 8 номеров; `getMyCommands` — `cord` с
  `is_ephemeral`; владелец: приветствие с «Добавить Cord в беседу» → добавляет бота в тестовую группу → дверь с иконкой
  Cord, закреплена (или подсказка, если без прав); включает темы (переезд в супергруппу) → беседа переехала, место
  прежнее; создаёт тему «ДОТА», пишет в ней `/cord` → видит только он дверь темы; удаляет бота и добавляет снова → новая
  дверь.
