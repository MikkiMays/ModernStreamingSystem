import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CordMark } from '../../ui/brand/Logo';
import { ToastProvider } from '../../ui/kit';
import { bootPending, FullscreenLoader } from '../../ui/loader';
import { BootGate } from '../../ui/loader/BootGate';
import type { HubPlace, TelegramApi } from '../api';
import type { TelegramShell } from '../sdk';
import { TAB_ICONS, TabBar, type HubTab } from './TabBar';
import { useHub } from './useHub';

/**
 * Хаб Mini App (шаг 5): Cord, открытый из лички бота, отвечает на вопрос «где сейчас мои люди и куда зайти». Каркас —
 * колонка под плавающими кнопками Telegram, знак Cord в их ряду (только в полном экране) и плавающая панель вкладок
 * над жестовой полосой (`hub.css`). Вкладки — в состоянии хаба, первая — «Главная»; смена вкладки — щелчок выбора.
 *
 * Первый ответ хаба идёт под той же загрузкой, что открытие Mini App (статичная `tg.html`, потом сцена загрузки), и
 * снимается, когда он пришёл (`BootGate`). Отказ самого хаба — первый запрос или конец сессии — уходит в `onFailed`:
 * экран отказа всего Mini App, как у двери. Тосты хаба — свои, над панелью вкладок.
 *
 * Содержимое вкладок — заглушки до задач 8–9: «Главная» пока просто перечисляет места, чтобы из хаба можно было войти.
 */
export function Hub({
  api,
  shell,
  onOpenPlace,
  onFailed,
}: {
  api: TelegramApi;
  shell: TelegramShell;
  /** Открыть место (`p…`): `TelegramApp` ведёт его той же развилкой, что дверь беседы. */
  onOpenPlace: (place: string) => void;
  onFailed: (error: unknown, retry: () => void) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<HubTab>('home');
  const hub = useHub(api, onFailed);
  if (!hub)
    return bootPending() ? null : <FullscreenLoader ready={false} label={t(($) => $.telegram.hub.loading)} />;

  const choose = (next: HubTab) => {
    if (next === tab) return;
    shell.haptic('select');
    setTab(next);
    // Вкладки делят прокрутку страницы: новая открывается с начала, а не там, где кончилась прежняя.
    (document.scrollingElement ?? document.documentElement).scrollTop = 0;
  };
  const open = (place: string) => {
    shell.haptic('tap');
    onOpenPlace(place);
  };
  return (
    <ToastProvider place="hub">
      <div className="tg-hub">
        <div className="tg-hub__veil" aria-hidden="true" />
        <span className="tg-hub__mark" aria-hidden="true">
          <CordMark size={24} />
        </span>
        <main className="tg-hub__page">
          <div key={tab} className="tg-hub__view">
            {tab === 'home' && hub.places.length > 0 ? (
              <DraftPlaces places={hub.places} onOpen={open} />
            ) : (
              <DraftScene tab={tab} />
            )}
          </div>
        </main>
        <TabBar tab={tab} onTab={choose} />
        <BootGate />
      </div>
    </ToastProvider>
  );
}

/** Заглушка «Главной» до задачи 8: места списком — имя места и беседа темы; нажатие открывает место. */
function DraftPlaces({ places, onOpen }: { places: HubPlace[]; onOpen: (place: string) => void }) {
  return (
    <ul className="tg-hub__group">
      {places.map((place) => (
        <li key={place.id}>
          <button type="button" className="tg-hub__row" onClick={() => onOpen(place.id)}>
            <span className="tg-hub__row-name">{place.topicName ?? place.chatTitle}</span>
            {place.topicName && <span className="tg-hub__row-chat">{place.chatTitle}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Заглушка раздела до задач 8–9: значок раздела в тихом круге и его имя. */
function DraftScene({ tab }: { tab: HubTab }) {
  const { t } = useTranslation();
  const Icon = TAB_ICONS[tab];
  return (
    <div className="tg-hub__draft">
      <span className="tg-hub__draft-icon" aria-hidden="true">
        <Icon size={24} />
      </span>
      <p>{t(($) => $.telegram.hub.tabs[tab])}</p>
    </div>
  );
}
