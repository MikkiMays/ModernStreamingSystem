import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CordMark } from '../../ui/brand/Logo';
import { ToastProvider } from '../../ui/kit';
import { bootPending, FullscreenLoader } from '../../ui/loader';
import { BootGate } from '../../ui/loader/BootGate';
import type { TelegramApi } from '../api';
import type { TelegramShell } from '../sdk';
import { Friends } from './Friends';
import { Home } from './Home';
import { Profile } from './Profile';
import { Shop } from './Shop';
import { TabBar, TABS, type HubTab } from './TabBar';
import { useHub } from './useHub';

/** Права, о которых Telegram спросит при добавлении бота: закреплять кнопку входа, заводить темы, видеть участников. */
const BOT_RIGHTS = 'pin_messages+manage_topics+manage_chat';
/** Ссылка «Добавить Cord в беседу»: бот со `startgroup` и правами админа, о которых спросит Telegram. */
export const startGroup = (username: string) =>
  `https://t.me/${encodeURIComponent(username)}?startgroup=cord&admin=${BOT_RIGHTS}`;

/**
 * Хаб Mini App (шаг 5): Cord, открытый из лички бота, отвечает на вопрос «где сейчас мои люди и куда зайти». Каркас —
 * колонка под плавающими кнопками Telegram, знак Cord в их ряду (только в полном экране) и плавающая панель вкладок
 * над жестовой полосой (`hub.css`). Вкладки — в состоянии хаба, первая — «Главная»; смена вкладки — щелчок выбора, и
 * новая вкладка въезжает со стороны, в которую ушли по панели (`data-from`, `motion.css`).
 *
 * Первый ответ хаба идёт под той же загрузкой, что открытие Mini App (статичная `tg.html`, потом сцена загрузки), и
 * снимается, когда он пришёл (`BootGate`). Отказ самого хаба — первый запрос или конец сессии — уходит в `onFailed`:
 * экран отказа всего Mini App, как у двери. Тосты хаба — свои, над панелью вкладок.
 *
 * «Главная» и «Друзья» — виды без запросов над ответом хаба (`Home`, `Friends`); «Магазин» — сцена «Скоро» (`Shop`);
 * «Профиль» — свой запрос `app/me` (`Profile`): «Невидимка», своё фото, поддержка и «Удалить мои данные».
 *
 * Шаг 4б: пустая «Главная» зовёт «Добавить Cord в беседу» — ссылка на бота со `startgroup` внутри Telegram (Ruling 16).
 * Имя бота — из каталога службы (П-Ruling 28: по `username`, а не по `ready`: выключенная привязка кодом добавлению
 * бота не мешает); каталог не ответил — кнопки нет.
 */
export function Hub({
  api,
  shell,
  onOpenPlace,
  onFailed,
  onErased,
}: {
  api: TelegramApi;
  shell: TelegramShell;
  /** Открыть место (`p…`): `TelegramApp` ведёт его той же развилкой, что дверь беседы. */
  onOpenPlace: (place: string) => void;
  onFailed: (error: unknown, retry: () => void) => void;
  /** «Удалить мои данные» удалось: служба забыла человека и отозвала сессии — `TelegramApp` показывает итог. */
  onErased: () => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<HubTab>('home');
  // С какой стороны въезжает вкладка; до первого выбора — `undefined`: хаб открывается одним движением снизу.
  const [from, setFrom] = useState<'left' | 'right'>();
  const hub = useHub(api, onFailed);
  // Служба кэширует каталог минуту — и здесь он свежий минуту; отказ — без кнопки, без повторов.
  const catalog = useQuery({
    queryKey: ['telegram', 'catalog'],
    queryFn: () => api.catalog(),
    staleTime: 60_000,
    retry: false,
  });
  const bot = catalog.data?.username;
  if (!hub)
    return bootPending() ? null : <FullscreenLoader ready={false} label={t(($) => $.telegram.hub.loading)} />;

  const choose = (next: HubTab) => {
    if (next === tab) return;
    shell.haptic('select');
    setFrom(TABS.indexOf(next) > TABS.indexOf(tab) ? 'right' : 'left');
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
          <div key={tab} className="tg-hub__view" data-from={from}>
            {tab === 'home' && (
              <Home
                hub={hub}
                onOpenPlace={open}
                onAddCord={
                  bot
                    ? () => {
                        shell.haptic('tap');
                        shell.openTelegram(startGroup(bot));
                      }
                    : undefined
                }
              />
            )}
            {tab === 'friends' && <Friends hub={hub} onOpenPlace={open} onHome={() => choose('home')} />}
            {tab === 'shop' && <Shop />}
            {tab === 'profile' && <Profile api={api} shell={shell} onErased={onErased} />}
          </div>
        </main>
        <TabBar tab={tab} onTab={choose} />
        <BootGate />
      </div>
    </ToastProvider>
  );
}
