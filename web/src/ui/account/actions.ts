import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../../core/failure';
import { useToast } from '../kit';
import { useTelegramAccount } from '../useTelegramAccount';

/**
 * «Выйти» — без вопроса (решение плана): данные никуда не деваются, полка устройства остаётся здесь — это и говорит
 * тост. Служба выход не подтвердила (сеть) — человек остаётся вошедшим, тост говорит почему, нажать можно снова.
 * `settle` — куда отдать фокус: нажатая кнопка исчезает вместе с меню или строкой «вошёл».
 */
export function useSignOut(settle?: () => void) {
  const { t } = useTranslation();
  const toast = useToast();
  const { signOut } = useTelegramAccount();
  const [busy, setBusy] = useState(false);
  return {
    busy,
    async run() {
      setBusy(true);
      try {
        await signOut();
        toast.add({ title: t(($) => $.account.signedOut) });
        settle?.();
      } catch (problem) {
        toast.add({ title: failureText(problem, 'telegram'), type: 'danger' });
      } finally {
        setBusy(false);
      }
    },
  };
}
