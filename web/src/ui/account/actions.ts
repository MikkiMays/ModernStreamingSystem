import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../../core/failure';
import { useToast } from '../kit';
import { useTelegramAccount } from '../useTelegramAccount';

/**
 * «Выйти» — без вопроса (решение плана): данные никуда не деваются, полка устройства остаётся здесь — это и говорит
 * тост. Служба выход не подтвердила (сеть) — человек остаётся вошедшим, тост говорит почему, нажать можно снова.
 * `settle` — куда отдать фокус: нажатая кнопка исчезает вместе с меню или строкой «вошёл». `everywhere` — «Выйти
 * везде» (шаг 6.1): все сессии человека на всех устройствах, тоже без вопроса — данные целы, войти можно снова.
 */
export function useSignOut(settle?: () => void, everywhere = false) {
  const { t } = useTranslation();
  const toast = useToast();
  const { signOut, signOutAll } = useTelegramAccount();
  const [busy, setBusy] = useState(false);
  return {
    busy,
    async run() {
      setBusy(true);
      try {
        await (everywhere ? signOutAll() : signOut());
        toast.add({
          title: everywhere ? t(($) => $.account.signedOutAll) : t(($) => $.account.signedOut),
        });
        settle?.();
      } catch (problem) {
        toast.add({ title: failureText(problem, 'telegram'), type: 'danger' });
      } finally {
        setBusy(false);
      }
    },
  };
}
