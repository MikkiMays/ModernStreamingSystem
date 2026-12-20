import { useState } from 'react';
import { CircleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../core/failure';
import { Button, Logo } from '../ui/kit';
import { DeviceApprove, type DeviceDoorApi, type DeviceWho } from '../ui/account/DeviceApprove';
import { BootGate } from '../ui/loader/BootGate';
import { TelegramApi } from './api';
import { Screen, ScreenIcon } from './Screen';
import type { TelegramShell } from './sdk';
import '../ui/account/device-approve.css';

/** Ссылочный код входа приложения в `start_param`: `d` и 22 знака base64url (`services/telegram/internal/devicecode`). */
const DEVICE_CODE = /^d[A-Za-z0-9_-]{22}$/;

/** Код входа приложения, с которым Telegram открыл Mini App; `null` — Mini App открыт не им. */
export function deviceCodeOf(initData: string): string | null {
  const param = new URLSearchParams(initData).get('start_param');
  return param && DEVICE_CODE.test(param) ? param : null;
}

/** Кто подтверждает — имя из `initData` (то, что Telegram назвал, без проверки: подпись проверяет служба). */
function whoOf(initData: string): DeviceWho | null {
  try {
    const user = JSON.parse(new URLSearchParams(initData).get('user') ?? '') as {
      first_name?: string;
      last_name?: string;
    };
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
    return name ? { name, avatar: null } : null;
  } catch {
    return null;
  }
}

/**
 * Дверь Mini App для входа приложения Cord по коду (шаг 6.1): ссылка `t.me/<бот>?startapp=d…` из QR приложения
 * Windows или кнопки «Открыть Telegram» на Android. Человека Telegram уже знает — входить на сайте не нужно: вопрос «Войти
 * в Cord для …?» с тем же предупреждением о чужом коде, что на странице `/device`, и решение по `initData`. Сессии
 * службы эта дверь не заводит, места беседы у неё нет. После решения и после отказа — «Закрыть» закрывает Mini App:
 * человек возвращается в приложение Cord, а оно входит само.
 */
export function DeviceDoor({ shell, code }: { shell: TelegramShell; code: string }) {
  const { t } = useTranslation();
  const [door] = useState<DeviceDoorApi>(() => {
    const api = new TelegramApi(shell.initData);
    return {
      look: (value) => api.deviceLook(value),
      confirm: (value, approve, pick) => api.deviceConfirm(value, approve, pick),
    };
  });
  const [who] = useState(() => whoOf(shell.initData));
  const [refused, setRefused] = useState('');
  const close = (
    <Button variant="primary" size="lg" full onClick={() => shell.close()}>
      {t(($) => $.account.approve.close)}
    </Button>
  );
  if (refused)
    return (
      <Screen
        mark={
          <ScreenIcon>
            <CircleAlert size={24} />
          </ScreenIcon>
        }
        title={refused}
      >
        {close}
      </Screen>
    );
  return (
    <main className="tg-screen">
      <Logo className="tg-screen__logo" />
      <section className="tg-screen__card device-door">
        <DeviceApprove
          door={door}
          code={code}
          who={who}
          onRefused={(problem) => {
            shell.haptic('error');
            setRefused(failureText(problem, 'telegram'));
          }}
          onDecided={(approved) => shell.haptic(approved ? 'success' : 'tap')}
          after={close}
        />
      </section>
      <BootGate />
    </main>
  );
}
