import type { Ms } from './types';

/**
 * Сроки и пределы CSK1 (`csk1-wire.md`, §15 и названные параграфы). Время — миллисекунды.
 *
 * Границы, которых в спецификации нет, — внизу, отдельной группой: они держат память и число действий при любом потоке
 * входов.
 */

/** Получателей у отправителя и записей в списке (§6, §15). */
export const RCP_MAX = 64;
export const LIST_MAX = 64;

/** Закреплённых карточек одновременно; карточка строки, которой нет в снимках столько, открепляется (§3.1). */
export const PINNED_MAX = 512;
export const UNPIN_MS: Ms = 60_000;
/** Строк в памяти о виденных внутри (§3.1). */
export const MEMORY_MAX = 4096;
/** Чтение нужной карточки: сразу, потом через столько; последнее — и дальше (§9.3). */
export const CARD_READ_RETRY_MS: readonly Ms[] = [1500, 4000, 10_000];
/** Сообщение без карточки ждёт её не дольше; больше стольких на отправителя не держим (§8.2). */
export const HELD_MS: Ms = 5000;
export const HELD_MAX = 32;

/** Приём нового получателя: через 100 мс, а если поколение менялось за последние 2 с — через 500 мс (§7.2). */
export const ACCEPT_MS: Ms = 100;
export const ACCEPT_BUSY_MS: Ms = 500;
export const ACCEPT_BUSY_WINDOW_MS: Ms = 2000;
/** Уход: секунда не внутри; свежее поколение через 100 мс после последнего ухода пачки, не позже 300 после первого (§7.3). */
export const LEAVE_MS: Ms = 1000;
export const LEAVE_BUILD_MS: Ms = 100;
export const LEAVE_BATCH_MS: Ms = 300;
/** Переход шифратора: после подтверждения; предел свежего поколения (§7.4). */
export const SWITCH_MS: Ms = 150;
export const SWITCH_LIMIT_MS: Ms = 3000;
/**
 * Чат ждёт своих читателей (§7.4, «Чат»; Р-212): получателя, которого действующее поколение ещё не называет, — не дольше
 * стольких от его приёма; поручительства за того, кто был здесь раньше, — не дольше стольких от старта.
 */
export const CHAT_JOIN_HOLD_MS: Ms = 3000;
export const CHAT_SETTLE_MS: Ms = 3000;
/** Повтор неподтверждённой команды: `max(300, 1,5 × круг)`, затем по списку; последнее — и дальше (§7.4). */
export const RETRY_FIRST_MIN_MS: Ms = 300;
export const RETRY_RTT_FACTOR = 1.5;
export const RETRY_NEXT_MS: readonly Ms[] = [1000, 2000, 2000];
export const RTT_INITIAL_MS: Ms = 300;
/** Свежее поколение после отказа ядра: через 2 с и не чаще раза в минуту (§7.4). */
export const REJECT_FRESH_MS: Ms = 2000;
export const REJECT_FRESH_EVERY_MS: Ms = 60_000;
/** Ключевой кадр при новых получателях — не чаще (§7.4). */
export const KEY_FRAME_MS: Ms = 1000;

/** Прежние ключи приёма: после первого кадра нового ключа и предел после его установки (§8.3). */
export const OLD_CONTINUED_MS: Ms = 10_000;
export const OLD_CONTINUED_MAX_MS: Ms = 12_000;
export const OLD_FRESH_MS: Ms = 2000;
export const OLD_FRESH_MAX_MS: Ms = 6000;
/** Меня нет в списке отправителя: все его ключи умирают не позже (§8.3). */
export const UNLISTED_MS: Ms = 6000;
/** Живых секретов одного отправителя (§8.3). */
export const SECRETS_MAX = 16;
/** Нечистая запись: столько ключи отрезка ещё открывают кадры (§8.3). */
export const UNCLEAN_MS: Ms = 5000;
/** Сроков нечистых записей: на отправителя и на устройство (§8.3). */
export const TERMS_MAX = 1024;
export const TERMS_TOTAL_MAX = 16_384;
/** Незнакомая запись: снимок перечитывается раз в секунду, но не дольше 30 с подряд (§8.3). */
export const REREAD_MS: Ms = 1000;
export const REREAD_FOR_MS: Ms = 30_000;
/** Вывод вперёд по подписанному телу — не больше стольких поколений (§8.2). */
export const DERIVE_MAX = 64;

/** Запрос `need`: нет опоры; кадры под номером без ключа; повторы по отправителю; не чаще одного на отправителя (§9.3). */
export const NEED_ENTRY_MS: Ms = 1500;
export const NEED_KID_MS: Ms = 300;
export const NEED_RETRY_MS: readonly Ms[] = [1500, 4000, 10_000];
export const NEED_SENDER_MS: Ms = 1000;
/** Назревшие за это время уходят одним сообщением; сообщений подряд и пополнение запаса (§9.3). */
export const NEED_BATCH_MS: Ms = 250;
export const NEED_BURST = 8;
export const NEED_REFILL_MS: Ms = 1500;
/** Запросов после переподключения или пропуска событий (§9.3). */
export const NEED_RECONNECT_TRIES = 3;
/** Подсказок `vias` в запросе (§9.1). */
export const VIAS_MAX = 4;
/** `haveKey` со смыслом «начните свежее поколение» (§9.1). */
export const FRESH_REQUEST = 0xffff_ffff;

/** Ответ на `need`: одному просящему — не чаще; одно поколение — не больше трёх раз в минуту (§9.2). */
export const REISSUE_MS: Ms = 1000;
export const REISSUE_PER_MINUTE = 3;
export const REISSUE_WINDOW_MS: Ms = 60_000;
/** Свежее поколение по просьбе и запрос по подсказке — не чаще (§9.2). */
export const FRESH_ON_REQUEST_MS: Ms = 60_000;
export const VIA_ASK_MS: Ms = 2000;

/** Лестница (§9.4): плитка; возврат новой строкой, его частота и предел за посещение; общее состояние. */
export const TILE_MS: Ms = 8000;
export const REJOIN_MS: Ms = 6000;
export const REJOIN_EVERY_MS: Ms = 30_000;
export const REJOIN_MAX = 3;
export const OVERALL_MS: Ms = 8000;

// --- Границы сверх спецификации --------------------------------------------------------------------------------------

/** Строк в одном чтении карточек и время между чтениями. */
export const READ_CARDS_MAX = 128;
export const READ_CARDS_GAP_MS: Ms = 1000;
/** Придержанных сообщений у всех отправителей вместе: число строк, от чьего имени их пришлёт сервер, не ограничено. */
export const HELD_TOTAL_MAX = 1024;
/** Одобрений человека; сверх — забывается самое давнее. */
export const APPROVED_MAX = 1024;
/** Назначенных переходов шифратора, ещё не исполненных; сверх — самый ранний уступает: следующий придёт тем же мигом. */
export const SWITCH_QUEUE_MAX = 16;
/** Предупреждений в `View`; об остальных — только число. На молчание ключей предел не влияет. */
export const WARNINGS_MAX = 64;
/** Метрика исчерпанного запаса запросов — не чаще. */
export const NEED_BUDGET_METRIC_MS: Ms = 10_000;
/** Одинаковых метрик (имя и причина) за один `feed`; лишние не считаются: один снимок бывает поводом тысячам. */
export const METRIC_REPEAT_MAX = 16;
/** Действий на один `feed`, не считая уборки ключей и карточек; больше — ошибка модуля и закрытая остановка. */
export const EFFECTS_MAX = 200;
