import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  hideLoginHint,
  importAsked,
  loginResultText,
  rememberImport,
  type LoginResult,
} from '../../core/telegram-account';
import { useToast } from '../kit';
import { useFavorites } from '../useFavorites';
import { useTelegramAccount } from '../useTelegramAccount';
import { ImportShelf } from './ImportShelf';

/**
 * Итог возврата от Telegram на главной (решение 10) и вопрос о переносе полки — один раз за возврат.
 *
 * - `ok` — «Вы вошли как {{name}}», когда служба назвала вошедшего: тостом, а если следом вопрос о переносе (на
 *   устройстве ещё не спрашивали, полка устройства не пуста) — заголовком этого вопроса. Одно сообщение за раз: на
 *   телефоне вопрос — лист снизу, и тост лёг бы на его кнопки. Пустая полка — не спрашивать никогда (ответ «нечего»
 *   помнится). Пока открыты настройки (вход начинали оттуда, `open=accounts`), вопрос ждёт: два окна разом не
 *   ставятся — и тогда приветствие идёт тостом сразу.
 * - прочие итоги — фраза задачи 7 тостом, но только если каталог говорит, что вход на сайте есть (M8 итоговой
 *   проверки А): на сайте без входа подсунутая ссылка `?tg=failed` не показывает ничего.
 *
 * Итог живёт у `App` (не стирается «Подключиться» — правило 20, п. 5), `onShown` — сказано всё, итог можно забыть.
 */
export function AccountGreeting({
  result,
  quiet = false,
  paused,
  onShown,
}: {
  result: LoginResult | null;
  /** Приветствие уже сказано (окно входа по коду, шаг 6.1): без тоста и без заголовка-приветствия у вопроса. */
  quiet?: boolean;
  /** Открыто окно настроек: вопрос о переносе подождёт его закрытия. */
  paused: boolean;
  onShown: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const account = useTelegramAccount();
  const favorites = useFavorites();
  const handled = useRef<LoginResult | null>(null);
  const greeted = useRef(quiet);
  const [asking, setAsking] = useState<{ count: number; name: string } | null>(null);
  const { status, me, ready, available } = account;
  const count = favorites.data?.length;
  const settled = favorites.isError || count !== undefined;
  useEffect(() => {
    if (!result || handled.current === result) return;
    const done = () => {
      handled.current = result;
      onShown();
    };
    if (result !== 'ok') {
      if (!ready) return;
      if (available)
        toast.add({
          title: loginResultText(t, result),
          type: result === 'failed' || result === 'expired' ? 'danger' : undefined,
        });
      done();
      return;
    }
    if (status === 'checking') return;
    if (status !== 'in' || !me) return done();
    hideLoginHint('signed');
    const greet = () => {
      if (greeted.current) return;
      greeted.current = true;
      toast.add({ title: t(($) => $.account.signedAs, { name: me.name }), type: 'success' });
    };
    if (paused) greet();
    if (importAsked()) {
      greet();
      return done();
    }
    if (!settled) return;
    if (!count) {
      // Избранное не прочиталось — спросить в следующий раз; пустое — не спрашивать никогда.
      if (count === 0) rememberImport('empty');
      greet();
      return done();
    }
    handled.current = result;
    setAsking({ count, name: me.name });
  }, [result, status, me, ready, available, paused, settled, count, toast, t, onShown]);
  if (asking === null) return null;
  return (
    <ImportShelf
      count={asking.count}
      title={greeted.current ? undefined : t(($) => $.account.signedAs, { name: asking.name })}
      open={!paused}
      onDone={() => {
        setAsking(null);
        onShown();
      }}
    />
  );
}
