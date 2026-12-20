import { Send } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../../core/failure';
import { deviceLoginHere } from '../../core/telegram-device';
import { paint } from '../brands';
import { Button } from '../kit';
import { useTelegramAccount } from '../useTelegramAccount';
import { DeviceLoginDialog } from './DeviceLogin';
import './account.css';

/**
 * Начать вход через Telegram (шаг 6): страница уходит к Telegram сама (`accountApi.login`, решение 6). Пока она
 * уходит, кнопка занята («Открываем Telegram…»); отказ службы (вход выключен, предел) — фразой, без ухода. Вернулись
 * назад из Telegram и браузер поднял страницу из памяти (`pageshow` с `persisted`) — кнопка снова свободна, а не
 * «открывает» вечно.
 *
 * В приложении Windows или Android (шаг 6.1) страница никуда не уходит: `start` открывает окно входа по коду, а
 * вызывающий рисует его — `dialog` (на сайте — `null`).
 */
export function useSignIn(
  returnTo: 'home' | 'settings',
  onError?: (text: string) => void,
): { busy: boolean; error: string; start: () => Promise<void>; dialog: ReactNode } {
  const { signIn } = useTelegramAccount();
  const here = deviceLoginHere();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setBusy(false);
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);
  return {
    busy,
    error,
    dialog: here ? <DeviceLoginDialog open={open} onOpenChange={setOpen} /> : null,
    async start() {
      setError('');
      if (here) {
        setOpen(true);
        return;
      }
      setBusy(true);
      try {
        await signIn(returnTo);
      } catch (problem) {
        setBusy(false);
        const text = failureText(problem, 'telegram');
        setError(text);
        onError?.(text);
      }
    },
  };
}

/**
 * Залитая кнопка входа цвета Telegram (`brands.ts`, `paint('telegram')`), самолётик и «Войти через Telegram» — в
 * «Аккаунтах», «Профиле» и подсказке под «Недавними». В панели главной вход — тихая строка (`AccountRow`), а не она.
 */
export function TelegramButton({
  busy,
  onClick,
  size = 'md',
  className,
}: {
  busy: boolean;
  onClick: () => void;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <Button
      variant="primary"
      size={size}
      className={className ? `account-telegram ${className}` : 'account-telegram'}
      style={paint('telegram')}
      // Не `loading` набора: тот прячет подпись, а здесь она и есть ответ — «Открываем Telegram…».
      icon={busy ? <span className="ui-spinner account-telegram__spin" /> : <Send />}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={onClick}
    >
      {busy ? t(($) => $.account.opening) : t(($) => $.account.signIn)}
    </Button>
  );
}
