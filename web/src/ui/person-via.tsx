import { Send, Ticket } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import './person-via.css';

/**
 * Откуда человек во встрече (шаг 4а) — значок источника, как у самих мессенджеров, а не плашка у имени.
 *
 * Пометка — о происхождении, а не о состоянии, и во встрече беседы она почти у каждого: плашка «Telegram» отняла бы
 * ширину у имени и превратила список в столбец одинаковых ярлыков. Поэтому `face` — кружок цвета Telegram на
 * «4 часа» лица в списке (соседом `.avatar` внутри `.voice-avatar`: у лица обрезка по кругу), а `caption` — тот же
 * знак после имени на плитке, цветом подписи: на видео цвет бренда спорил бы с красным «микрофон выключен».
 *
 * Гость по пропуску (шаг 4б, волна 2) — тем же компонентом, но без цвета бренда: он не из Telegram, его привёл
 * участник беседы. На лице — нейтральный кружок (`--surface-3`, знак цветом текста) с маленьким билетом, в подписи
 * плитки — тот же билет. Кто привёл — вторая строка в списке людей (`Sidebar`). Неизвестное — ничего.
 */
export function PersonVia({ via, at }: { via?: string; at: 'face' | 'caption' }) {
  const { t } = useTranslation();
  if (via !== 'telegram' && via !== 'guest') return null;
  const label = via === 'guest' ? t(($) => $.meeting.via.guest) : t(($) => $.meeting.via.telegram);
  const Sign = via === 'guest' ? Ticket : Send;
  return (
    <span className="person-via" data-at={at} data-via={via} role="img" aria-label={label} title={label}>
      {/* Размеры — шкалой значков (R28, `styles/sizes.test.ts`): 12 вместо 10 и 13 из брифа шага 4а. На лице знак —
          рисунок в кружке со своей линией (2,5 в рамке 24 растёт вместе с ним), в подписи — линия интерфейса. */}
      {at === 'face' ? <Sign size={12} strokeWidth={2.5} data-own-stroke /> : <Sign size={12} />}
    </span>
  );
}
