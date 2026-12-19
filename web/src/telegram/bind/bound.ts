import type { TelegramBinder, TelegramBindMethod } from '../../core/telegram-link';
import { locale, type Translate } from '../../i18n';

/** «13 декабря» — и год, если не нынешний; пробелы внутри даты неразрывные: «13» не остаётся на строке без месяца. */
export function boundDate(t: Translate, at: string, now: number): string {
  const date = new Date(at);
  const year = date.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' as const };
  return new Intl.DateTimeFormat(locale(t), { day: 'numeric', month: 'long', ...year })
    .format(date)
    .replace(/ /g, ' ');
}

/** «Иван (@ivan)» — как человек подписан в Telegram. */
export const who = (binder: TelegramBinder) =>
  binder.username ? `${binder.name} (@${binder.username})` : binder.name;

/**
 * Кто и когда отдал встречу беседе — одной строкой, без рода (решение контролёра 13): «Привязано: Иван (@ivan),
 * 13 декабря»; привязавший удалил данные — «Привязано 13 декабря». Встреча, созданная местом, — «Создана…». Панель
 * Cord и лист «Встреча беседы» говорят одно и то же.
 */
export function boundLine(
  t: Translate,
  bound: { by: TelegramBinder | null; at: string; method: TelegramBindMethod },
  now: number,
): string {
  const date = boundDate(t, bound.at, now);
  const created = bound.method === 'created';
  if (bound.by) {
    const name = who(bound.by);
    return created
      ? t(($) => $.telegram.sheet.createdBy, { name, date })
      : t(($) => $.telegram.connect.boundBy, { name, date });
  }
  return created
    ? t(($) => $.telegram.sheet.createdAt, { date })
    : t(($) => $.telegram.connect.boundAt, { date });
}
