import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { paint } from './brands';
import { Soon } from './kit';
import { SHELF, shelfHint, shelfName, type ShelfId, type ShelfItem } from './integration-shelf';

export interface ShelfView {
  /** Подсказка вместо обычной (`shelfHint`; у музыки — включённые источники). */
  hints?: Partial<Record<ShelfId, string>>;
  /** Что идёт сейчас — строкой под подсказкой («Играет», «Покер: игра идёт»). */
  live?: Partial<Record<ShelfId, string>>;
  /** Какая соседняя группа мешает открыть эту — её имя. */
  blockedBy?: Partial<Record<ShelfId, string>>;
  /** Чего в этой встрече нет вовсе — причина целиком («В зашифрованной встрече пока недоступна»). */
  off?: Partial<Record<ShelfId, string>>;
  /** Кому карточка за чертой открывается — тому она кнопка, как готовые группы (Telegram — `telegramOpens`). */
  opens?: Partial<Record<ShelfId, boolean>>;
  /** Строка карточки за чертой, когда она не кнопка (`telegramFact`); без неё — обычная подсказка. */
  facts?: Partial<Record<ShelfId, string>>;
  onOpen: (id: ShelfId) => void;
}

/**
 * Витрина интеграций: готовые группы — кнопками, «Скоро» — строками без действия (E06-B).
 *
 * Готовая карточка ведёт внутрь группы, поэтому справа у неё стрелка; занятая соседом — серая и
 * говорит, кем занята. «Скоро» не притворяется кнопкой: ни фокуса, ни нажатия, только что это будет.
 */
export function IntegrationShelf({
  hints = {},
  live = {},
  blockedBy = {},
  off = {},
  opens = {},
  facts = {},
  onOpen,
}: ShelfView) {
  const { t } = useTranslation();
  const ready = SHELF.filter((item) => !item.apart && !item.soon);
  const soon = SHELF.filter((item) => !item.apart && item.soon);
  const apart = SHELF.filter((item) => item.apart);

  const readyCard = (item: ShelfItem) => {
    const blocked = blockedBy[item.id];
    const now = live[item.id];
    return (
      <button
        key={item.id}
        type="button"
        className="service-group"
        data-active={now ? 'true' : undefined}
        disabled={!!blocked || !!off[item.id]}
        style={item.brand ? paint(item.brand) : undefined}
        onClick={() => onOpen(item.id)}
      >
        <span className="service-group__icon" aria-hidden="true">
          <item.icon size={20} />
        </span>
        <span className="service-group__text">
          <b>{shelfName(t, item.id)}</b>
          <small>
            {off[item.id] ??
              (blocked
                ? t(($) => $.integrations.blocked, { name: blocked })
                : (hints[item.id] ?? shelfHint(t, item.id)))}
          </small>
          {now && <span className="service-group__live">{now}</span>}
        </span>
        <ChevronRight size={16} className="service-group__chevron" aria-hidden="true" />
      </button>
    );
  };

  /** Готовая интеграция, которую подключает не этот человек: строка о том, что есть, — ни кнопки, ни «Скоро». */
  const factCard = (item: ShelfItem) => (
    <li
      key={item.id}
      className="service-group service-group--soon service-group--fact"
      style={item.brand ? paint(item.brand) : undefined}
    >
      <span className="service-group__icon" aria-hidden="true">
        <item.icon size={20} />
      </span>
      <span className="service-group__text">
        <b>{shelfName(t, item.id)}</b>
        <small>{facts[item.id] ?? shelfHint(t, item.id)}</small>
      </span>
    </li>
  );

  const soonCard = (item: ShelfItem) => {
    return (
      <li key={item.id} className="service-group service-group--soon">
        <span className="service-group__icon" aria-hidden="true">
          <item.icon size={20} />
        </span>
        <span className="service-group__text">
          <span className="service-group__name">
            <b>{shelfName(t, item.id)}</b>
            <Soon />
          </span>
          <small>{shelfHint(t, item.id)}</small>
        </span>
      </li>
    );
  };

  return (
    <div className="integration-shelf">
      <h3 className="integration-shelf__title">{t(($) => $.integrations.title)}</h3>
      <div className="integration-shelf__ready">{ready.map(readyCard)}</div>
      <ul className="integration-shelf__soon" aria-label={t(($) => $.integrations.soon)}>
        {soon.map(soonCard)}
      </ul>
      <ul
        className="integration-shelf__soon integration-shelf__apart"
        aria-label={t(($) => $.integrations.apart)}
      >
        {apart.map((item) => (opens[item.id] ? <li key={item.id}>{readyCard(item)}</li> : factCard(item)))}
      </ul>
    </div>
  );
}
