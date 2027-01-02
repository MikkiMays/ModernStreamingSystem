import type { Admission } from '../api/types';
import { t } from '../i18n';
import { typedName } from './meeting-mode';

/** Предел имени у ядра и у поля входа — в единицах UTF-16. В карточку (120 байт UTF-8) такое имя помещается всегда. */
const NAME_MAX = 40;
/**
 * Чего в имени не бывает: управляющее, невидимое, меняющее направление соседнего текста и половины знаков. Правило ядра
 * (`Names.clean`) и правило карточки (`e2ee/csk1/card.ts`) вместе: что прошло здесь, оба берут без изменений. Согласие с
 * карточкой держит тест — продукт из `e2ee/` не импортирует.
 */
const HIDDEN = new RegExp(
  '[\\0-\\x1f\\x7f-\\x9f\\xad\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb\\ud800-\\udfff]',
  'gu',
);

/** Имя, каким его увидят другие: вычищено, как чистит ядро, и не длиннее его предела; ничего не осталось — запасное. */
export function cleanName(typed: string): string {
  let name = '';
  for (const sign of typed.replace(HIDDEN, '').normalize('NFC').replace(/ +/g, ' ').trim()) {
    if (name.length + sign.length > NAME_MAX) break;
    name += sign;
  }
  return name.trimEnd() || t(($) => $.prejoin.defaultName);
}

/**
 * Своё имя в этой встрече — для карточки, которую устройство подпишет, и для возврата новой строкой: то, которое набрал
 * человек, а не то, которым его назвал сервер. Сервера спрашивают, только когда имя законно даёт он (вход из Telegram) или
 * запомнить набранное не вышло.
 */
export function nameFor({ roomId, participantId, snapshot }: Admission): string {
  const told = snapshot.participants.find(({ id }) => id === participantId)?.name;
  return cleanName(typedName(roomId) ?? told ?? '');
}

// Пробелы, управляющие и метки направления, заполнители хангыля, пустая клетка Брайля, знаки над отсутствующей буквой.
const BLANK = /[\s\p{C}\p{Z}\p{M}\u115f\u1160\u2800\u3164\uffa0]/gu;

// Знаки направления: U+2069 вывел бы имя из `<bdi>` и переставил слова рядом. В карточке их не бывает, у сервера — могут.
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Имя, каким его можно показать; пустое на вид — `null`: вместо него пишется «Участник». */
export function shownName(name: string | null): string | null {
  const shown = (name ?? '').replace(DIRECTION, '');
  return shown.replace(BLANK, '') ? shown : null;
}
